#!/usr/bin/env node
'use strict';
// Reset sesi & jawaban uji beban LT* di seluruh shard aktif (mempertahankan data peserta asli).
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const js = `
const { createShardRouter } = require('./src/shared/shard-router');
const r = createShardRouter({ user: process.env.DB_USER, password: process.env.DB_PASSWORD });
(async () => {
  for (const s of r.getActiveShards()) {
    await s.pool.query("DELETE a FROM answers a INNER JOIN exam_sessions es ON es.id = a.session_id INNER JOIN students st ON st.id = es.student_id WHERE st.nim REGEXP '^LT[0-9]{4,}$'");
    await s.pool.query("DELETE es FROM exam_sessions es INNER JOIN students st ON st.id = es.student_id WHERE st.nim REGEXP '^LT[0-9]{4,}$'");
    if (s.shardId === 'shard-1') {
      await s.pool.query('DELETE FROM sessions WHERE expires < UNIX_TIMESTAMP()');
    }
    console.log('[reset]', s.shardId, 'cleaned LT0001+ sessions/answers');
  }
  await r.end();
})().catch((e) => { console.error(e); process.exit(1); });
`;

const res = spawnSync('docker', ['compose', 'exec', '-T', 'auth-service', 'node', '-e', js], {
  cwd: root,
  stdio: 'inherit',
});
if (res.status !== 0) process.exit(res.status ?? 1);
