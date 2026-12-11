'use strict';
// Inisialisasi skema, tabel referensi (exams & questions), akun pengawas/siswa,
// dan penempatan akun uji ke 3 shard (crc32(nim) % 64 -> shard-map). Aman dijalankan ulang.
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const {
  createDefaultShardMap,
  loadShardMap,
  saveShardMapAtomic,
  activeShardIds,
  shardOf,
} = require('../src/shared/crc32-shard');

const QUESTIONS = [
  ['Model layanan cloud yang menyediakan mesin virtual dan jaringan adalah...', 'SaaS', 'PaaS', 'IaaS', 'FaaS', 'C'],
  ['Docker Volume digunakan untuk...', 'Mempercepat build image', 'Menyimpan data agar persisten', 'Mengenkripsi container', 'Menambah RAM', 'B'],
  ['RPO adalah...', 'Waktu maksimal sistem boleh mati', 'Jumlah maksimal data yang boleh hilang', 'Kecepatan jaringan', 'Jumlah server', 'B'],
  ['RTO adalah...', 'Waktu maksimal pemulihan sistem', 'Jumlah user maksimal', 'Ukuran backup', 'Frekuensi backup', 'A'],
  ['Backend stateless berarti...', 'Tidak menyimpan state di memori proses', 'Tidak memakai database', 'Tidak bisa di-restart', 'Hanya satu user', 'A'],
  ['Perintah untuk menjalankan semua service di docker-compose secara background:', 'docker compose build', 'docker compose up -d', 'docker compose down', 'docker compose logs', 'B'],
  ['Alat load testing berikut yang benar adalah...', 'k6', 'Nginx', 'MySQL', 'Redis', 'A'],
  ['Mekanisme menyimpan jawaban baru atau memperbarui yang lama tanpa duplikat disebut...', 'Join', 'Upsert', 'Truncate', 'Index', 'B'],
  ['Utilitas backup logis untuk MySQL adalah...', 'mysqldump', 'pg_dump', 'rsync', 'tar', 'A'],
  ['Health check endpoint dipakai untuk...', 'Mengecek apakah layanan sehat', 'Menghapus data', 'Mengganti password', 'Menambah soal', 'A'],
];

(async () => {
  const mapPath = process.env.SHARD_MAP_PATH || '/shared-state/shard-map.json';
  const map = fs.existsSync(mapPath) ? loadShardMap(mapPath) : createDefaultShardMap();
  saveShardMapAtomic(mapPath, map);

  const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  const hash = await bcrypt.hash('password123', 6);
  const shardIds = activeShardIds(map);

  const conns = new Map();
  try {
    for (const shardId of shardIds) {
      const cfg = map.shards[shardId];
      const db = cfg.database || process.env.DB_NAME || 'cbt_portal';
      const c = await mysql.createConnection({
        host: cfg.host,
        port: Number(cfg.port || 3306),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        multipleStatements: true,
      });
      try {
        await c.query(`USE \`${db}\``);
      } catch (_) {
        await c.query(`CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4`);
        await c.query(`USE \`${db}\``);
      }
      await c.query(schemaSql);

      // Pastikan tabel referensi exams & questions identik di seluruh shard
      await c.query(
        'INSERT IGNORE INTO exams (id, judul, durasi_menit) VALUES (1, ?, ?)',
        ['Ujian Dasar Cloud Computing', 30],
      );
      for (let qi = 0; qi < QUESTIONS.length; qi++) {
        await c.query(
          'INSERT IGNORE INTO questions (id, exam_id, teks, opsi_a, opsi_b, opsi_c, opsi_d, kunci) VALUES (?, 1, ?, ?, ?, ?, ?, ?)',
          [qi + 1, ...QUESTIONS[qi]],
        );
      }
      conns.set(shardId, c);
      console.log(`[db-init] ${shardId} (${cfg.host}/${db}) siap dengan skema & soal referensi.`);
    }

    // Seed 5 siswa utama + 1 pengawas ke shard masing-masing berdasarkan CRC32(nim) % 64
    const baseUsers = [
      ...Array.from({ length: 5 }, (_, i) => ({ nim: `202400${i + 1}`, nama: `Siswa Dummy ${i + 1}`, role: 'student' })),
      { nim: 'pengawas', nama: 'Pengawas Ujian', role: 'pengawas' },
    ];
    const counts = {};
    for (const u of baseUsers) {
      const { shardId } = shardOf(u.nim, map);
      const c = conns.get(shardId);
      await c.query(
        'INSERT IGNORE INTO students (nim, nama, role, password_hash) VALUES (?, ?, ?, ?)',
        [u.nim, u.nama, u.role, hash],
      );
      counts[shardId] = (counts[shardId] || 0) + 1;
    }
    console.log('[db-init] Siswa utama & pengawas didistribusikan ke shard:', counts);

    const extra = +(process.env.LOADTEST_STUDENTS || 0);
    if (extra > 0) {
      const perShardRows = new Map(shardIds.map((id) => [id, []]));
      for (let i = 1; i <= extra; i++) {
        const nim = `LT${String(i).padStart(4, '0')}`;
        const { shardId } = shardOf(nim, map);
        perShardRows.get(shardId).push([nim, `Siswa Uji Beban ${i}`, 'student', hash]);
      }
      for (const [shardId, rows] of perShardRows.entries()) {
        const c = conns.get(shardId);
        for (let i = 0; i < rows.length; i += 500) {
          await c.query(
            'INSERT IGNORE INTO students (nim, nama, role, password_hash) VALUES ?',
            [rows.slice(i, i + 500)],
          );
        }
        console.log(`[db-init] ${shardId}: seeded ${rows.length} akun LT*.`);
      }
    }
    console.log('Setup selesai (3 shard + shard-map 64 bucket).');
  } finally {
    for (const c of conns.values()) await c.end().catch(() => {});
  }
})().catch((e) => { console.error('Setup gagal:', e.message); process.exit(1); });
