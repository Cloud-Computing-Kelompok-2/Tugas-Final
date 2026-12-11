# Panduan Lengkap Praktikum (Pertemuan 1–5 & Uji Skenario 1–5)

Jalankan seluruh perintah dari dalam folder `CBT-Baru` (`cd CBT-Baru`).

---

## Pemetaan Pertemuan 1–5
- **Pertemuan 1 (Planning & Setup):** [docs/arsitektur-v2.1.md](arsitektur-v2.1.md), [docs/drp.md](drp.md), backend microservices di `src/`, SPA di `public/index.html`.
- **Pertemuan 2 (Containerization):** [Dockerfile](../Dockerfile), [docker-compose.yml](../docker-compose.yml) (multi-container + named volumes `cbt_v2_mysqldata_s1..s3`).
- **Pertemuan 3 (Stress Testing & Autoscaling):** [docker-compose.stress.yml](../docker-compose.stress.yml), [loadtest/k6-stress.js](../loadtest/k6-stress.js), [scripts/autoscale-docker.js](../scripts/autoscale-docker.js), [loadtest/plot_results.py](../loadtest/plot_results.py).
- **Pertemuan 4 (DR Execution & Backup):** [scripts/binlog-backup.sh](../scripts/binlog-backup.sh), [scripts/offsite-sync.sh](../scripts/offsite-sync.sh), [scripts/restore-pitr.sh](../scripts/restore-pitr.sh), [scripts/test-recovery.ps1](../scripts/test-recovery.ps1), [docker-compose.standby.yml](../docker-compose.standby.yml).
- **Pertemuan 5 (MinIO File Management & CDN):** [docker-compose.cdn.yml](../docker-compose.cdn.yml), [cdn/nginx-cdn.conf](../cdn/nginx-cdn.conf), [src/services/exam/assets.js](../src/services/exam/assets.js), [loadtest/k6-cdn-stress.js](../loadtest/k6-cdn-stress.js), [loadtest/plot_cdn_comparison.py](../loadtest/plot_cdn_comparison.py).

---

## Panduan Eksekusi 5 Uji Wajib Praktikum

### Uji 1: Manual Scale ke 2 -> Matikan 2 Server -> Nyalakan Worker 4 & 5 (Stateless Login)
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-1-stateless-scale.ps1
```
**Output yang diverifikasi:**
- User `2024001` login saat hanya 2 worker berjalan dan menyimpan jawaban soal 1.
- Container worker `1, 2, 3` dimatikan, hanya worker `4` dan `5` yang aktif.
- `/api/me`, `/api/sessions/:id`, dan autosave soal 2 di worker `4`/`5` tetap **HTTP 200** (user **tidak logout** karena memakai cookie stateless `cbt.sid`).

### Uji 2: Uji CDN
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-2-cdn.ps1
```
**Output yang diverifikasi:**
- Request ke-1 ke CDN menghasilkan `X-Cache-Status: MISS`, request ke-2 menghasilkan `X-Cache-Status: HIT` dari `X-CDN-Node: edge-01`.
- Menjalankan stress test perbandingan dan menghasilkan grafik `loadtest/results/cdn_performance_comparison.png`.

### Uji 3: Uji Autoscaling (Auto Nambah & Auto Mengurangi)
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-3-autoscaling.ps1
```
**Output yang diverifikasi:**
- Saat k6 mengirim beban `10 -> 100 -> 500 -> 1000 VU`, `autoscale-docker.js` otomatis melakukan **scale-out** (`SCALE OUT`).
- Setelah beban selesai (idle), `autoscale-docker.js` otomatis melakukan **scale-in** (`SCALE IN`) mengurangi jumlah container.
- Menghasilkan grafik `stress_graph.png`, `stress_stages_graph.png`, `stress_per_stage_detail.png`, dan `stage_summary.csv`.

### Uji 4: Uji Sharding (Otomatis Menambah & Mengurangi Shard)
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-4-sharding.ps1
```
**Output yang diverifikasi:**
- Bucket 64 terdistribusi ke `shard-1..3` (`crc32(nim) % 64`).
- `shard-autoscaler.js` menambah `shard-4` (`mysql-s4`), memigrasikan sebagian bucket & data peserta tanpa kehilangan jawaban, lalu menguranginya kembali ke 3 shard (`shard-1..3`) dan diverifikasi oleh endpoint Pengawas `/api/admin/rekap`.

### Uji 5: Uji Disaster Recovery (Entri di PC 1 -> Tunggu 1 Menit -> Matikan PC 1 -> Cek Kelengkapan di PC 2)
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-5-dr-pc1-pc2.ps1
```
**Output yang diverifikasi:**
- Siswa `2024002` memasukkan 5 jawaban di PC 1 (`http://localhost:3000`).
- Menunggu 60 detik agar replikasi GTID ke `mysql-s1..s3-standby`, `binlog-backup`, dan `mc mirror` tersinkronisasi.
- Stack PC 1 dimatikan total; Watchdog Failover mempromosikan seluruh 3 shard standby menjadi Primary Read-Write.
- Cookie sesi tetap berlaku di PC 2 (`http://localhost:3100`), seluruh 5 jawaban lengkap (`RPO = 0`), dan penulisan soal ke-6 berhasil ke database PC 2.
