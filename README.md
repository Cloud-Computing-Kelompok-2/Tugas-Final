# CBT Portal v2.1 — Arsitektur High-Availability, Sharding CRC32 & Dual-Node Standby

Repositori **CBT-Baru** adalah implementasi penuh arsitektur **CBT Portal v2.1** (Kelompok 2: Aprilia, Shofie, Ananda, Falissa) sesuai rancangan PDF:
- **Gateway + Load Balancer Nginx (`gateway`)**: TLS `:443` + HTTP `:3000`, rate limiting (`50 r/s` API, `5 r/s` login, mode stress `100000 r/s`), `resolver 127.0.0.11`, keepalive `64/64/128`, `proxy_next_upstream retries 3`.
- **Stateless Login (`cbt.sid` HMAC-SHA256)**: cookie bertanda tangan + mirror tabel `sessions` di Shard 1 (tanpa Redis), sehingga siswa **tidak logout** walau worker dimatikan/diganti atau failover ke PC 2.
- **Microservices (`auth-service`, `exam-service`, `session-service`)**: `auth 1–2`, `exam 1–4`, `session 1–4` dengan autoscaling otomatis (`autoscale-docker.js`).
- **Sharding CRC32 + 64 Virtual Bucket (`crc32(nim) % 64 → shard-map.json`)**:
  - 3 shard MySQL 8.4 aktif (`mysql-s1`, `mysql-s2`, `mysql-s3`, `GTID ON`, `binlog=ROW`, `max_connections=400`, `auto_increment_offset` terpisah).
  - Transaksi peserta ACID di satu shard (`poolOf(req)`), tabel referensi (`exams`, `questions`) disalin di semua shard, Pengawas menggunakan scatter-gather (`GET /api/admin/rekap`).
  - Mendukung **auto-scale sharding** (`shard-autoscaler.js`: tambah ke `mysql-s4` & kurangi shard tanpa kehilangan data).
- **CDN Edge (`cdn-edge`) + MinIO S3 (`minio`)**: disk cache 512 MB (7 hari), header `X-Cache-Status` (`HIT`/`MISS`), presigned PUT upload, dan `mc mirror` tiap 30 detik ke PC 2.
- **Hot Standby Server / PC 2 (`docker-compose.standby.yml`) + Watchdog (`watchdog-failover.js`)**:
  - 3 replika GTID real-time (`read_only=ON`), **Failover Watchdog 2 jalur anti split-brain** (per shard maupun per host), `binlog-backup` real-time + `mysqldump` 15 menit + `offsite-sync` 10 detik + `restore-pitr.sh`.
- **Observability (`docker-compose.observability.yml`)**: Prometheus + Grafana + Alertmanager.

## Uji Cepat 5 Skenario Praktikum
Jalankan dari folder `CBT-Baru` (pastikan Docker Desktop aktif):
1. **Manual Scale 2 -> Kill Server 1 & 2 -> Worker 4 & 5 (Stateless Login):** `powershell -ExecutionPolicy Bypass -File .\scripts\uji-1-stateless-scale.ps1`
2. **Uji CDN (MISS/HIT & Benchmark):** `powershell -ExecutionPolicy Bypass -File .\scripts\uji-2-cdn.ps1`
3. **Uji Autoscaling (Auto Nambah & Mengurangi + Grafik Stress):** `powershell -ExecutionPolicy Bypass -File .\scripts\uji-3-autoscaling.ps1`
4. **Uji Sharding (Auto Tambah & Kurangi Shard + Rekap Pengawas):** `powershell -ExecutionPolicy Bypass -File .\scripts\uji-4-sharding.ps1`
5. **Uji Disaster Recovery (PC 1 -> Tunggu 1 Menit -> Matikan PC 1 -> Verifikasi PC 2):** `powershell -ExecutionPolicy Bypass -File .\scripts\uji-5-dr-pc1-pc2.ps1`

Lihat panduan lengkap Pertemuan 1–5 di [docs/panduan-praktikum-1-5.md](docs/panduan-praktikum-1-5.md).
