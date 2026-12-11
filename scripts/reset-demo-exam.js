'use strict';
// Reset hanya sesi dan jawaban ujian demo untuk satu akun seeded; tidak menghapus akun, soal, atau data peserta lain.
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const nim = process.argv[2] || '2024001';
if (!/^202400[1-5]$/.test(nim)) {
  console.error('NIM demo tidak valid. Gunakan akun demo 2024001-2024005.');
  process.exit(2);
}

const js = `
const { createShardRouter } = require('./src/shared/shard-router');
const nim = process.env.DEMO_NIM;
const router = createShardRouter({ user: process.env.DB_USER, password: process.env.DB_PASSWORD });
(async () => {
  let found = false;
  for (const shard of router.getActiveShards()) {
    const [students] = await shard.pool.query('SELECT id FROM students WHERE nim = ?', [nim]);
    if (!students.length) continue;
    found = true;
    await shard.pool.query(
      'DELETE a FROM answers a INNER JOIN exam_sessions es ON es.id = a.session_id WHERE es.student_id = ? AND es.exam_id = 1',
      [students[0].id],
    );
    await shard.pool.query('DELETE FROM exam_sessions WHERE student_id = ? AND exam_id = 1', [students[0].id]);
    console.log('[reset-demo] sesi dan jawaban Ujian Dasar Cloud Computing dibersihkan untuk', nim, 'di', shard.shardId);
    break;
  }
  if (!found) throw new Error('Akun demo tidak ditemukan: ' + nim);
})().catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => router.end());
`;

const root = path.resolve(__dirname, '..');
const result = spawnSync('docker', ['compose', 'exec', '-T', '-e', `DEMO_NIM=${nim}`, 'auth-service', 'node', '-e', js], {
  cwd: root,
  stdio: 'inherit',
});
if (result.status !== 0) process.exit(result.status ?? 1);
