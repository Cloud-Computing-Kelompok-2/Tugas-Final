# Disaster Recovery Plan (DRP) — CBT Portal v2.1 (Kelompok 2)

## 1. Tujuan & Sasaran Pemulihan (RTO & RPO)
| Skenario Bencana | Mekanisme Perlindungan | Target RPO | Target RTO |
| :--- | :--- | :--- | :--- |
| Container App Server (`session/auth/exam`) mati di tengah ujian | `restart: always`, `proxy_next_upstream`, `cbt.sid` stateless cookie, `localStorage` autosave queue + `UPSERT` ke MySQL shard | **0 (Nol data hilang)** | **≤ 15 detik** (terukur ~6–12 dtk) |
| 1 Shard MySQL Primary mati | Watchdog 2 jalur -> fencing + *promote* replika GTID shard terkait + update `shard-map.json` | **≈ 0 detik (binlog GTID)** | **≤ 20 detik** (3× cek tiap 5 dtk + promote) |
| Server Utama (PC 1) mati total | Server Cadangan PC 2 (`docker-compose.standby.yml`): 3 replika MySQL GTID + `mc mirror` 30s + Watchdog *host failover* | **DB ≈ 0 dtk · Aset ≤ 30 dtk** | **≤ 30 detik** |
| Korupsi data / kehilangan volume host | `binlog-backup` (stream real-time 3 shard + `mysqldump` 15 menit) + `offsite-sync` tiap 10 detik + `restore-pitr.sh` | **≤ 10 detik (offsite sync)** | **≤ 5 menit** |

## 2. Prosedur Backup Otomatis
- **Real-time Binlog + Dump Berkala (`scripts/binlog-backup.sh`):**
  - 3 proses `mysqlbinlog --read-from-remote-server --raw --stop-never` menyimpan event transaksi dari `mysql-s1`, `mysql-s2`, dan `mysql-s3` ke `./backups/binlog/shard-1..3/`.
  - `mysqldump --single-transaction --set-gtid-purged=ON` berjalan setiap 900 detik (15 menit) ke `./backups/dumps/` dengan retensi 7 hari.
- **Off-Site Sync (`scripts/offsite-sync.sh`):**
  - Menyalin `./backups` ke lokasi di luar volume utama setiap 10 detik.

## 3. Prosedur Pemulihan (Restore & PITR)
1. **Failover ke PC 2 Standby:** jalankan `uji-5-dr-pc1-pc2.ps1` atau `curl -X POST http://127.0.0.1:9100/promote-all` bila PC 1 mati permanen.
2. **Point-In-Time Recovery (PITR) ke Timestamp Sama:**
   ```sh
   docker compose exec -T binlog-backup sh /usr/local/bin/restore-pitr.sh "2026-12-09 17:00:00"
   ```
3. **Failback:** setelah PC 1 pulih, sinkronkan kembali PC 1 sebagai replika GTID dari PC 2 lalu lakukan *switchover* terjadwal di luar jam ujian.
