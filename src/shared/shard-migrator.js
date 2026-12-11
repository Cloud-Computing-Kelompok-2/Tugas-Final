'use strict';

// Live Shard Migrator (CBT Portal v2.1)
// Menjalankan pemindahan data per bucket (students, exam_sessions, answers) antar shard
// saat auto-scale sharding menambah (3 -> 4) atau mengurangi (4 -> 3 / 3 -> 2) shard
// tanpa kehilangan satu pun jawaban peserta.
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const {
  bucketOf,
  loadShardMap,
  saveShardMapAtomic,
  activeShardIds,
  planAddShard,
  planRemoveShard,
} = require('./crc32-shard');

async function copyReferenceTables(srcConn, dstConn, schemaPath) {
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  await dstConn.query(schemaSql);
  const [exams] = await srcConn.query('SELECT id, judul, durasi_menit FROM exams');
  for (const ex of exams) {
    await dstConn.query('INSERT IGNORE INTO exams (id, judul, durasi_menit) VALUES (?, ?, ?)', [ex.id, ex.judul, ex.durasi_menit]);
  }
  const [qs] = await srcConn.query('SELECT id, exam_id, teks, opsi_a, opsi_b, opsi_c, opsi_d, kunci FROM questions');
  for (const q of qs) {
    await dstConn.query(
      'INSERT IGNORE INTO questions (id, exam_id, teks, opsi_a, opsi_b, opsi_c, opsi_d, kunci) VALUES (?,?,?,?,?,?,?,?)',
      [q.id, q.exam_id, q.teks, q.opsi_a, q.opsi_b, q.opsi_c, q.opsi_d, q.kunci],
    );
  }
}

async function migrateMovedBuckets(conns, movedBuckets) {
  let migratedStudents = 0;
  let migratedSessions = 0;
  let migratedAnswers = 0;

  // Kelompokkan per pasangan (fromShard -> toShard)
  const pairs = new Map();
  for (const mb of movedBuckets) {
    const key = `${mb.fromShard}->${mb.toShard}`;
    if (!pairs.has(key)) pairs.set(key, { fromShard: mb.fromShard, toShard: mb.toShard, buckets: new Set() });
    pairs.get(key).buckets.add(mb.bucket);
  }

  for (const { fromShard, toShard, buckets } of pairs.values()) {
    const src = conns.get(fromShard);
    const dst = conns.get(toShard);
    if (!src || !dst) continue;

    const [students] = await src.query('SELECT id, nim, nama, role, password_hash FROM students');
    const targetStudents = students.filter((st) => buckets.has(bucketOf(st.nim)));
    if (!targetStudents.length) continue;

    const studentIdsToClean = [];
    for (const st of targetStudents) {
      await dst.query(
        'INSERT INTO students (id, nim, nama, role, password_hash) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE nama=VALUES(nama), role=VALUES(role)',
        [st.id, st.nim, st.nama, st.role, st.password_hash],
      );
      migratedStudents++;
      studentIdsToClean.push(st.id);

      const [sessions] = await src.query(
        'SELECT id, student_id, exam_id, started_at, finished_at, status, score_benar, score_total FROM exam_sessions WHERE student_id = ?',
        [st.id],
      );
      for (const ses of sessions) {
        await dst.query(
          `INSERT INTO exam_sessions (id, student_id, exam_id, started_at, finished_at, status, score_benar, score_total)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE finished_at=VALUES(finished_at), status=VALUES(status), score_benar=VALUES(score_benar), score_total=VALUES(score_total)`,
          [ses.id, ses.student_id, ses.exam_id, ses.started_at, ses.finished_at, ses.status, ses.score_benar, ses.score_total],
        );
        migratedSessions++;

        const [ans] = await src.query('SELECT id, session_id, question_id, pilihan, saved_at FROM answers WHERE session_id = ?', [ses.id]);
        for (const a of ans) {
          await dst.query(
            'INSERT INTO answers (session_id, question_id, pilihan, saved_at) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE pilihan=VALUES(pilihan)',
            [a.session_id, a.question_id, a.pilihan, a.saved_at],
          );
          migratedAnswers++;
        }
      }
    }

    // Setelah shard-map diperbarui atau setelah migrasi selesai, data di source siap dibersihkan oleh pemanggil
    pairs.get(`${fromShard}->${toShard}`).cleanIds = studentIdsToClean;
  }

  return { migratedStudents, migratedSessions, migratedAnswers, pairs };
}

async function cleanupMigratedSource(conns, pairs) {
  for (const { fromShard, cleanIds } of pairs.values()) {
    if (!cleanIds || !cleanIds.length) continue;
    const src = conns.get(fromShard);
    for (let i = 0; i < cleanIds.length; i += 200) {
      const ids = cleanIds.slice(i, i + 200);
      await src.query('DELETE a FROM answers a INNER JOIN exam_sessions es ON es.id = a.session_id WHERE es.student_id IN (?)', [ids]);
      await src.query('DELETE FROM exam_sessions WHERE student_id IN (?)', [ids]);
      await src.query('DELETE FROM students WHERE id IN (?)', [ids]);
    }
  }
}

async function runMigration({
  action,
  shardId,
  host,
  port = 3306,
  database = process.env.DB_NAME || 'cbt_portal',
  mapPath = process.env.SHARD_MAP_PATH || '/shared-state/shard-map.json',
  user = process.env.DB_USER,
  password = process.env.DB_PASSWORD,
  schemaPath = path.resolve(__dirname, '../../db/schema.sql'),
} = {}) {
  const map = loadShardMap(mapPath);
  let plan;
  if (action === 'add') {
    plan = planAddShard(map, shardId, {
      host,
      port: Number(port),
      database,
      replicaHost: `${host}-standby`,
      status: 'active',
      autoIncOffset: Object.keys(map.shards).length + 1,
    });
  } else if (action === 'remove') {
    plan = planRemoveShard(map, shardId);
  } else {
    throw new Error(`Aksi shard tidak dikenal: ${action}`);
  }

  const allNeededIds = new Set([...activeShardIds(map), ...activeShardIds(plan.nextMap)]);
  if (action === 'remove') allNeededIds.add(shardId);

  const conns = new Map();
  try {
    for (const id of allNeededIds) {
      const cfg = plan.nextMap.shards[id] || map.shards[id];
      const c = await mysql.createConnection({
        host: cfg.host,
        port: Number(cfg.port || 3306),
        user,
        password,
        multipleStatements: true,
      });
      try {
        await c.query(`USE \`${cfg.database || database}\``);
      } catch (_) {
        await c.query(`CREATE DATABASE IF NOT EXISTS \`${cfg.database || database}\` CHARACTER SET utf8mb4`);
        await c.query(`USE \`${cfg.database || database}\``);
      }
      conns.set(id, c);
    }

    if (action === 'add') {
      const refSrc = conns.get(activeShardIds(map)[0]);
      await copyReferenceTables(refSrc, conns.get(shardId), schemaPath);
    }

    const res = await migrateMovedBuckets(conns, plan.movedBuckets);
    saveShardMapAtomic(mapPath, plan.nextMap);
    await cleanupMigratedSource(conns, res.pairs);

    return {
      action,
      shardId,
      mapVersion: plan.nextMap.version,
      movedBucketCount: plan.movedBuckets.length,
      migratedStudents: res.migratedStudents,
      migratedSessions: res.migratedSessions,
      migratedAnswers: res.migratedAnswers,
      activeShards: activeShardIds(plan.nextMap),
    };
  } finally {
    for (const c of conns.values()) await c.end().catch(() => {});
  }
}

module.exports = { runMigration, migrateMovedBuckets, cleanupMigratedSource };
