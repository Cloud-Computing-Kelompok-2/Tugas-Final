// Session Service (CBT Portal v2.1):
// Semua transaksi sesi ujian & autosave jawaban (students, exam_sessions, answers)
// dijalankan di SATU shard sesuai kepemilikan NIM (`poolOf(req)`), sehingga tetap ACID
// tanpa transaksi lintas shard.
const os = require('node:os');
const { createApp, wrap, auth, callService, start } = require('../../shared/common');

const EXAM_URL = process.env.EXAM_SERVICE_URL || 'http://exam-service:3000';
const { app, router } = createApp('session', { mirrorSessionsToShard1: false });

async function ownSession(pool, id, studentId) {
  const [rows] = await pool.query(
    `SELECT id, exam_id, status, score_benar, score_total,
            GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, CURRENT_TIMESTAMP)) AS elapsed
       FROM exam_sessions
      WHERE id = ? AND student_id = ?`,
    [id, studentId],
  );
  const s = rows[0];
  if (!s) return null;
  const dur = await getExamDuration(pool, s.exam_id);
  if (dur === null) return null;
  s.sisa = Math.max(0, dur * 60 - s.elapsed);
  return s;
}

const qCache = new Map();
const qInFlight = new Map();
const examDurCache = new Map();

async function getExamDuration(pool, examId) {
  const c = examDurCache.get(examId);
  if (c && Date.now() - c.at < 60000) return c.dur;
  const [rows] = await pool.query('SELECT durasi_menit FROM exams WHERE id = ?', [examId]);
  if (!rows[0]) return null;
  const dur = rows[0].durasi_menit;
  examDurCache.set(examId, { dur, at: Date.now() });
  return dur;
}

async function questionIds(examId, shardId) {
  const c = qCache.get(examId);
  if (c && Date.now() - c.at < 60000) return c.ids;

  const pending = qInFlight.get(examId);
  if (pending) return pending;

  const refresh = (async () => {
    try {
      const response = await callService(EXAM_URL, `/internal/exams/${examId}/question-ids`, { shardId });
      if (response.status !== 200 || !Array.isArray(response.data?.ids)) {
        const err = new Error('question metadata not available from exam-service');
        err.code = 'UPSTREAM_UNAVAILABLE';
        throw err;
      }
      const ids = new Set(response.data.ids);
      qCache.set(examId, { ids, at: Date.now() });
      return ids;
    } catch (err) {
      if (c) return c.ids;
      throw err;
    }
  })().finally(() => qInFlight.delete(examId));
  qInFlight.set(examId, refresh);
  return refresh;
}

app.post('/api/sessions/start', auth, wrap(async (req, res) => {
  const examId = +(req.body || {}).exam_id;
  if (!Number.isSafeInteger(examId) || examId <= 0) return res.status(400).json({ error: 'exam_id tidak valid' });

  const { shardId, pool } = router.poolOf(req);
  const [r0] = await pool.query(
    'SELECT id, status, GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, CURRENT_TIMESTAMP)) AS elapsed FROM exam_sessions WHERE student_id = ? AND exam_id = ?',
    [req.session.studentId, examId],
  );
  let s = r0[0];
  if (!s) {
    await pool.query('INSERT IGNORE INTO exam_sessions (student_id, exam_id) VALUES (?, ?)', [req.session.studentId, examId]);
    const [r1] = await pool.query(
      'SELECT id, status, GREATEST(0, TIMESTAMPDIFF(SECOND, started_at, CURRENT_TIMESTAMP)) AS elapsed FROM exam_sessions WHERE student_id = ? AND exam_id = ?',
      [req.session.studentId, examId],
    );
    s = r1[0];
  }
  if (!s) return res.status(404).json({ error: 'ujian tidak ditemukan' });

  const dur = (await getExamDuration(pool, examId)) || 30;
  const sisa = Math.max(0, dur * 60 - s.elapsed);
  if (s.status === 'ongoing' && sisa > 0) {
    sessOwnerCache.set(`${shardId}:${s.id}`, {
      studentId: req.session.studentId,
      exp: Date.now() + Math.min(60000, sisa * 1000),
    });
  }
  questionIds(examId, shardId).catch(() => {});
  res.json({ session_id: s.id, shard: shardId, worker: process.env.HOSTNAME || os.hostname() });
}));

app.get('/api/sessions/:id', auth, wrap(async (req, res) => {
  const { shardId, pool } = router.poolOf(req);
  const s = await ownSession(pool, req.params.id, req.session.studentId);
  if (!s) return res.status(404).json({ error: 'sesi tidak ditemukan' });

  if (s.status === 'ongoing' && s.sisa > 0) {
    sessOwnerCache.set(`${shardId}:${s.id}`, {
      studentId: req.session.studentId,
      exp: Date.now() + Math.min(60000, s.sisa * 1000),
    });
  }
  const [a] = await pool.query('SELECT question_id, pilihan FROM answers WHERE session_id = ?', [s.id]);
  const answers = {};
  a.forEach((x) => {
    answers[x.question_id] = x.pilihan;
    lastChoiceCache.set(`${shardId}:${s.id}:${x.question_id}`, x.pilihan);
  });
  res.json({
    session: {
      id: s.id,
      exam_id: s.exam_id,
      status: s.status,
      sisa_detik: Math.max(0, s.sisa),
      benar: s.score_benar,
      total: s.score_total,
      shard: shardId,
      worker: process.env.HOSTNAME || os.hostname(),
    },
    answers,
  });
}));

const sessOwnerCache = new Map();
const lastChoiceCache = new Map();
const writeQueue = new Map();
const inFlightFlushes = new Set();
let batchTimer = null;

async function execBatchWithRetry(shardId, rows) {
  const { pool } = router.poolByShardId(shardId);
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await pool.query(
        'INSERT INTO answers (session_id, question_id, pilihan) VALUES ? ON DUPLICATE KEY UPDATE pilihan = VALUES(pilihan)',
        [rows],
      );
      return;
    } catch (err) {
      lastErr = err;
      if (err.code === 'ER_LOCK_DEADLOCK' || err.errno === 1213 || err.errno === 1205) {
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 25));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function flushWriteQueue() {
  if (batchTimer) {
    clearTimeout(batchTimer);
    batchTimer = null;
  }
  if (!writeQueue.size) return Promise.resolve();
  const entries = Array.from(writeQueue.entries()).sort((a, b) => (a[1].sid - b[1].sid) || (a[1].qid - b[1].qid));
  writeQueue.clear();

  const byShard = new Map();
  for (const [ansKey, v] of entries) {
    if (!byShard.has(v.shardId)) byShard.set(v.shardId, []);
    byShard.get(v.shardId).push([ansKey, v]);
  }

  const promises = [];
  for (const [shardId, group] of byShard.entries()) {
    const rows = group.map(([, v]) => [v.sid, v.qid, v.pilihan]);
    const p = execBatchWithRetry(shardId, rows).then(() => {
      for (const [ansKey, v] of group) {
        lastChoiceCache.set(ansKey, v.pilihan);
        for (const w of v.waiters) w.resolve({ ok: true });
      }
    }).catch((err) => {
      for (const [, v] of group) {
        for (const w of v.waiters) w.reject(err);
      }
    });
    inFlightFlushes.add(p);
    p.finally(() => inFlightFlushes.delete(p));
    promises.push(p);
  }
  return Promise.allSettled(promises);
}

async function drainWriteQueue() {
  await flushWriteQueue();
  if (inFlightFlushes.size) {
    await Promise.allSettled(Array.from(inFlightFlushes));
  }
}

function enqueueFastWrite(shardId, sid, qid, pilihan) {
  const ansKey = `${shardId}:${sid}:${qid}`;
  return new Promise((resolve, reject) => {
    const existing = writeQueue.get(ansKey);
    if (existing) {
      existing.pilihan = pilihan;
      existing.waiters.push({ resolve, reject });
    } else {
      writeQueue.set(ansKey, { shardId, sid, qid, pilihan, waiters: [{ resolve, reject }] });
    }
    if (writeQueue.size >= 48) {
      flushWriteQueue();
    } else if (!batchTimer) {
      batchTimer = setTimeout(flushWriteQueue, 8);
    }
  });
}

app.put('/api/sessions/:id/answers', auth, wrap(async (req, res) => {
  const sid = +req.params.id;
  if (!Number.isSafeInteger(sid) || sid <= 0) return res.status(404).json({ error: 'sesi tidak ditemukan' });
  const { question_id, pilihan } = req.body || {};
  if (!/^[A-D]$/.test(pilihan)) return res.status(400).json({ error: 'pilihan tidak valid' });
  const qid = +question_id;
  if (!Number.isSafeInteger(qid) || qid <= 0) return res.status(404).json({ error: 'soal tidak ditemukan' });

  const { shardId, pool } = router.poolOf(req);
  const dur = (await getExamDuration(pool, 1)) || 30;
  let validQuestion = false;
  for (const [, entry] of qCache) {
    if (Date.now() - entry.at < 60000 && entry.ids.has(qid)) { validQuestion = true; break; }
  }
  if (!validQuestion) {
    const ids = await questionIds(1, shardId);
    if (!ids.has(qid)) return res.status(404).json({ error: 'soal tidak ditemukan' });
  }

  const ownerKey = `${shardId}:${sid}`;
  const ansKey = `${shardId}:${sid}:${qid}`;
  const owner = sessOwnerCache.get(ownerKey);
  if (owner && owner.studentId === req.session.studentId && owner.exp > Date.now()) {
    if (lastChoiceCache.get(ansKey) === pilihan) {
      return res.json({ status: 'saved', question_id: qid, shard: shardId, saved_at: new Date().toISOString() });
    }
    await enqueueFastWrite(shardId, sid, qid, pilihan);
    return res.json({ status: 'saved', question_id: qid, shard: shardId, saved_at: new Date().toISOString() });
  }

  let write;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      [write] = await pool.query(
        `INSERT INTO answers (session_id, question_id, pilihan)
         SELECT es.id, ?, ?
           FROM exam_sessions AS es
          WHERE es.id = ? AND es.student_id = ? AND es.status = 'ongoing'
            AND TIMESTAMPADD(MINUTE, ?, es.started_at) > CURRENT_TIMESTAMP
         ON DUPLICATE KEY UPDATE pilihan = VALUES(pilihan)`,
        [qid, pilihan, sid, req.session.studentId, dur],
      );
      break;
    } catch (err) {
      if ((err.code === 'ER_LOCK_DEADLOCK' || err.errno === 1213 || err.errno === 1205) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 10 + Math.random() * 25));
        continue;
      }
      throw err;
    }
  }

  if (write.affectedRows > 0 || /Rows matched:\s*[1-9]/.test(String(write.info || ''))) {
    sessOwnerCache.set(ownerKey, { studentId: req.session.studentId, exp: Date.now() + 60000 });
    lastChoiceCache.set(ansKey, pilihan);
    return res.json({ status: 'saved', question_id: qid, shard: shardId, saved_at: new Date().toISOString() });
  }

  const s = await ownSession(pool, sid, req.session.studentId);
  if (!s) return res.status(404).json({ error: 'sesi tidak ditemukan' });
  if (s.status !== 'ongoing' || s.sisa <= 0) {
    sessOwnerCache.delete(ownerKey);
    return res.status(403).json({ error: 'ujian sudah berakhir' });
  }
  sessOwnerCache.set(ownerKey, { studentId: req.session.studentId, exp: Date.now() + Math.min(60000, s.sisa * 1000) });
  lastChoiceCache.set(ansKey, pilihan);
  res.json({ status: 'saved', question_id: qid, shard: shardId, saved_at: new Date().toISOString() });
}));

app.post('/api/sessions/:id/finish', auth, wrap(async (req, res) => {
  await drainWriteQueue();
  const { shardId, pool } = router.poolOf(req);
  const s = await ownSession(pool, req.params.id, req.session.studentId);
  if (!s) return res.status(404).json({ error: 'sesi tidak ditemukan' });
  sessOwnerCache.delete(`${shardId}:${s.id}`);

  const [a] = await pool.query('SELECT question_id, pilihan FROM answers WHERE session_id = ?', [s.id]);
  const answers = {};
  a.forEach((x) => { answers[x.question_id] = x.pilihan; });
  const r = await callService(EXAM_URL, `/internal/exams/${s.exam_id}/score`, {
    method: 'POST',
    body: { answers },
    shardId,
  });
  if (r.status !== 200) return res.status(502).json({ error: 'penilaian gagal' });

  await pool.query(
    "UPDATE exam_sessions SET status = 'finished', finished_at = NOW(), score_benar = ?, score_total = ? WHERE id = ? AND status = 'ongoing'",
    [r.data.benar, r.data.total, s.id],
  );
  res.json({
    status: 'finished',
    benar: r.data.benar,
    total: r.data.total,
    shard: shardId,
    worker: process.env.HOSTNAME || os.hostname(),
  });
}));

start(app, router, 'session');
