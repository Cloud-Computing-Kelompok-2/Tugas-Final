// Exam Service (CBT Portal v2.1):
// - Soal & ujian dibaca dari shard peserta (exams & questions disalin di semua shard)
// - Endpoint internal (/internal/*) untuk Session Service (validasi soal + penilaian)
// - Rekap Pengawas (scatter-gather baca-saja ke seluruh shard aktif)
// - Admin tulis soal (fan-out ke seluruh shard aktif + verifikasi jumlah baris konsisten)
// - Modul File/CDN Aset MinIO presigned PUT URL
const crypto = require('node:crypto');
const { createApp, wrap, auth, pengawasOnly, internalOnly, start } = require('../../shared/common');
const { buildAssetRouter } = require('./assets');

const { app, router } = createApp('exam', { mirrorSessionsToShard1: false });

const questionsCache = new Map();
const qIdsCache = new Map();
const keysCache = new Map();

function clearExamCaches(examId) {
  questionsCache.delete(String(examId));
  qIdsCache.delete(String(examId));
  keysCache.delete(String(examId));
}

app.use('/api/assets', buildAssetRouter(auth));

app.get('/api/exams', auth, wrap(async (req, res) => {
  const { pool } = router.poolOf(req);
  const [r] = await pool.query('SELECT id, judul, durasi_menit FROM exams ORDER BY id');
  res.json(r);
}));

app.get('/api/exams/:id/questions', auth, wrap(async (req, res) => {
  const examId = req.params.id;
  if (!questionsCache.has(examId)) {
    const { pool } = router.poolOf(req);
    const [r] = await pool.query(
      'SELECT id, teks, opsi_a, opsi_b, opsi_c, opsi_d FROM questions WHERE exam_id = ? ORDER BY id',
      [examId],
    );
    questionsCache.set(examId, r);
  }
  res.json(questionsCache.get(examId));
}));

// ---- Pengawas / Admin: Scatter-Gather Rekap Nilai (baca-saja lintas shard) ----
app.get('/api/admin/rekap', pengawasOnly, wrap(async (req, res) => {
  const sql = `
    SELECT st.nim, st.nama, ex.judul AS ujian, es.status, es.started_at, es.finished_at,
           es.score_benar, es.score_total,
           (SELECT COUNT(*) FROM answers a WHERE a.session_id = es.id) AS terjawab
      FROM exam_sessions es
      INNER JOIN students st ON st.id = es.student_id
      INNER JOIN exams ex ON ex.id = es.exam_id
     WHERE st.role = 'student'
     ORDER BY es.started_at DESC
     LIMIT 200
  `;
  const perShard = await router.scatterGather(sql);
  const records = [];
  const summaryByShard = {};
  for (const part of perShard) {
    summaryByShard[part.shardId] = {
      sessions: part.rows.length,
      finished: part.rows.filter((x) => x.status === 'finished').length,
      ongoing: part.rows.filter((x) => x.status === 'ongoing').length,
    };
    for (const r of part.rows) {
      records.push({ shard: part.shardId, ...r });
    }
  }
  const map = router.getMap();
  res.json({
    shardMapVersion: map.version,
    activeShards: router.getActiveShards().map((s) => s.shardId),
    summaryByShard,
    records,
  });
}));

// ---- Admin: Info Peta Shard & Bucket Distribution ----
app.get('/api/admin/shards', auth, wrap(async (req, res) => {
  const map = router.getMap();
  const bucketCounts = {};
  for (const sid of map.buckets) {
    bucketCounts[sid] = (bucketCounts[sid] || 0) + 1;
  }
  res.json({
    version: map.version,
    updatedAt: map.updatedAt,
    bucketCount: map.bucketCount,
    shards: map.shards,
    bucketCounts,
  });
}));

// ---- Admin: Fan-Out Write Soal/Ujian ke Semua Shard + Verifikasi Konsistensi ----
app.post('/api/admin/exams/:id/questions', pengawasOnly, wrap(async (req, res) => {
  const examId = Number(req.params.id);
  const { teks, opsi_a, opsi_b, opsi_c, opsi_d, kunci } = req.body || {};
  if (!Number.isInteger(examId) || examId <= 0 || !teks || !opsi_a || !opsi_b || !opsi_c || !opsi_d || !/^[A-D]$/.test(kunci)) {
    return res.status(400).json({ error: 'data soal tidak lengkap atau tidak valid' });
  }

  // Hitung id deterministik lintas shard agar question_id identik di semua shard
  const outcomes = await router.fanOutWrite(async (pool) => {
    const [[row]] = await pool.query('SELECT COALESCE(MAX(id), 0) + 1 AS nextId FROM questions');
    return row.nextId;
  });
  const sharedQid = Math.max(...outcomes.map((o) => Number(o.res)));

  const verify = await router.fanOutWrite(async (pool) => {
    await pool.query(
      'INSERT INTO questions (id, exam_id, teks, opsi_a, opsi_b, opsi_c, opsi_d, kunci) VALUES (?,?,?,?,?,?,?,?)',
      [sharedQid, examId, teks, opsi_a, opsi_b, opsi_c, opsi_d, kunci],
    );
    const [all] = await pool.query('SELECT id, kunci FROM questions WHERE exam_id = ? ORDER BY id', [examId]);
    const checksum = crypto.createHash('sha256').update(JSON.stringify(all)).digest('hex').slice(0, 12);
    return { count: all.length, checksum };
  });

  clearExamCaches(examId);
  res.json({ status: 'replicated', question_id: sharedQid, shards: verify });
}));

// ---- Internal (antar-service) ----
app.get('/internal/exams/:id/question-ids', internalOnly, wrap(async (req, res) => {
  const examId = req.params.id;
  if (!qIdsCache.has(examId)) {
    const { pool } = router.poolOf(req);
    const [r] = await pool.query('SELECT id FROM questions WHERE exam_id = ?', [examId]);
    qIdsCache.set(examId, r.map((x) => x.id));
  }
  res.json({ ids: qIdsCache.get(examId) });
}));

app.post('/internal/exams/:id/score', internalOnly, wrap(async (req, res) => {
  const examId = req.params.id;
  const answers = (req.body && req.body.answers) || {};
  const cached = keysCache.get(examId);
  let keys;
  if (cached && cached.exp > Date.now()) {
    keys = cached.keys;
  } else {
    const { pool } = router.poolOf(req);
    const [rows] = await pool.query('SELECT id, kunci FROM questions WHERE exam_id = ?', [examId]);
    keys = rows;
    keysCache.set(examId, { keys, exp: Date.now() + 60000 });
  }
  const benar = keys.filter((k) => answers[k.id] === k.kunci).length;
  res.json({ benar, total: keys.length });
}));

start(app, router, 'exam');
