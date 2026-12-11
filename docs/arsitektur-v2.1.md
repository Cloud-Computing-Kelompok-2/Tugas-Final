# Spesifikasi Arsitektur CBT Portal v2.1

## 1. Alur Request & Load Balancing
1. **Titik Masuk Tunggal:** Browser mengakses `http://localhost:3000` (atau HTTPS TLS `:3443`) pada `gateway` (`nginx:1.27-alpine`).
2. **Layer 1 (API Gateway & Rate Limit):** `limit_req` API `50 r/s`, login `5 r/s` per IP (`429` saat melewati batas; `100000 r/s` pada `docker-compose.stress.yml`), menolak `/internal/*` (`404`).
3. **Layer 2 (Load Balancer):** `resolver 127.0.0.11 valid=5s`, `keepalive` (`auth=64`, `exam=64`, `session=128`), retry otomatis ke replika sehat via `proxy_next_upstream error timeout http_502 http_503 http_504` (`tries 3`).
4. **CDN & Storage (`/static/*`):** `gateway` meneruskan `/static/*` ke `cdn-edge` (`X-Cache-Status: HIT/MISS`, `X-CDN-Node: edge-01`, cache disk 512 MB / 7 hari). Saat `MISS`, edge menarik objek dari `minio:9000` (`bucket cbt-assets`).

## 2. Sesi Login Stateless & Shard Router (`crc32(nim) % 64`)
- **Auth (`POST /api/login`):** menghitung `bucket = crc32(nim) % 64` lalu memetakan bucket ke `shardId` melalui `/shared-state/shard-map.json` (`src/shared/crc32-shard.js`).
- **Stateless Cookie (`cbt.sid`):** token ditandatangani HMAC-SHA256 (`SESSION_SECRET`) berisi `{ studentId, nim, nama, role, shard, bucket, exp }`. Tabel `sessions` di Shard 1 tetap diisi secara sinkron/best-effort untuk audit pengawas.
- **Kelebihan:** mematikan worker 1 & 2 lalu menyalakan worker 4 & 5 **tidak menyebabkan logout** dan tidak menimbulkan hotspot pada database sesi.

## 3. Database Sharding MySQL 8.4 (3 Shard + Dynamic Auto-Shard)
- **Shard 1 (`mysql-s1`), Shard 2 (`mysql-s2`), Shard 3 (`mysql-s3`):** `GTID ON`, `binlog_format=ROW`, `max_connections=400`, `auto_increment_increment=10`, `auto_increment_offset=1|2|3|4` agar ID antar shard tidak pernah bentrok.
- **ACID per Shard:** seluruh tabel peserta (`students`, `exam_sessions`, `answers`) berada di satu shard milik peserta (`poolOf(req)`).
- **Tabel Referensi:** `exams` dan `questions` disalin identik di semua shard; admin menulis via fan-out (`POST /api/admin/exams/:id/questions`) disertai verifikasi checksum.
- **Pengawas (`GET /api/admin/rekap`):** melakukan scatter-gather baca-saja ke seluruh shard aktif.
- **Auto-Sharding (`scripts/shard-autoscaler.js` + `src/shared/shard-migrator.js`):** memindahkan bucket pada `shard-map.json` serta memigrasikan baris siswa/sesi/jawaban secara aman ketika shard bertambah (`3 → 4`) atau berkurang (`4 → 3`).

## 4. Server Cadangan (PC 2 Hot Standby) & Failover Watchdog
- **Replikasi Real-Time:** `mysql-s1..s3-standby` menarik GTID binlog dari `mysql-s1..s3` dengan `read_only=ON`. `minio-mirror` menyinkronkan aset setiap 30 detik (`RPO aset ≤ 30 dtk`).
- **Watchdog 2 Jalur (`scripts/watchdog-failover.js`):** memeriksa `gateway` dan 3 shard tiap 5 detik:
  - **Failover Per Shard:** jika 1 shard primary gagal 3× → *fencing* (`super_read_only=ON`) → *promote* replika shard itu → perbarui `shard-map.json`.
  - **Failover Host (PC 1 Mati):** jika gateway DAN 3 shard gagal 3× → *promote* seluruh 3 replika standby + panggil `FAILOVER_HOOK`.
