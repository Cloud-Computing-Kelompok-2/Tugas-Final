# Naskah Presentasi UAS: Backend Cloud Computing pada Portal Ujian CBT

**Kelompok:** Kelompok 2 — Aprilia, Shofie, Ananda, Falissa
## Deskripsi video

Video ini merupakan presentasi UAS Praktikum Cloud Computing dari **Kelompok 2**, yang terdiri atas **Aprilia, Shofie, Ananda, dan Falissa**. Kami mempresentasikan proyek **Portal Ujian Online CBT (E-Learning)**, sebuah aplikasi ujian yang dirancang agar siswa tetap dapat melanjutkan ujian dan jawaban yang sudah tersimpan tetap terlindungi saat terjadi gangguan.

Dalam video ini, kami mendemonstrasikan lima skenario: manual scaling worker sekaligus membuktikan stateless login, pengujian CDN dengan cache `MISS` dan `HIT`, autoscaling yang menambah dan mengurangi replika, sharding yang menambah dan mengurangi shard sambil menjaga data, serta disaster recovery dari PC 1 ke PC 2. Pada uji pemulihan, kami juga menunjukkan bahwa sesi dan jawaban dapat dipulihkan setelah gangguan pada backend/server.

Proyek ini menggunakan Docker Compose, layanan backend, MySQL sharding dan replikasi GTID, MinIO, CDN Edge, autoscaler, serta watchdog failover. Presentasi berfokus pada proses pengujian dan bukti hasil yang ditampilkan dari aplikasi maupun log.

**Anggota Kelompok 2:** Aprilia · Shofie · Ananda · Falissa  
**Perkiraan durasi:** 8–12 menit, tergantung waktu tunggu demo  
**Persiapan:** jalankan PowerShell dari folder proyek `CBT-Baru`; pastikan Docker Desktop hidup dan `.env` sudah tersedia. Untuk demo k6, pastikan executable k6 sudah ada di PATH sesi PowerShell.

## Pembagian peran

| Presenter | Tanggung jawab |
|---|---|
| **Aprilia** | Pembukaan, gambaran arsitektur, demo 1: manual scaling dan stateless login |
| **Shofie** | Demo 2: CDN |
| **Ananda** | Demo 3: autoscaling dan demo 4: sharding |
| **Falissa** | Demo 5: disaster recovery, rangkuman, penutup |

> **Catatan demo:** Uji 3 menjalankan beban sampai 1.000 VU dan Uji 5 mematikan seluruh stack PC 1 sebagai simulasi bencana. Jalankan saat aman untuk demo. Siapkan terminal/rekaman output dan jangan menjalankan dua skrip yang mengubah stack secara bersamaan. Untuk Uji 5, mulai dari PC 1 aktif dan jangan hentikan uji sebelum verifikasi PC 2 selesai.

---

## Gambaran proyek dan latar belakang

**Studi kasus:** Portal Ujian Online CBT (E-Learning).  
**Tantangan:** menjaga koneksi siswa tetap stabil dan mencegah jawaban ujian yang sudah diisi sebagian hilang ketika worker atau server mengalami gangguan.  
**Rencana DR (DRP):** sesi dibuat stateless menggunakan cookie `cbt.sid` yang ditandatangani, sedangkan jawaban disimpan ke MySQL shard melalui autosave/UPSERT. Replikasi GTID, backup binlog, serta standby PC 2 melindungi data dan mendukung pemulihan. Targetnya adalah RPO serendah mungkin; klaim RPO=0 hanya untuk data yang sudah berhasil tersimpan dan terverifikasi.

**Dua tingkat uji pemulihan yang tersedia di proyek:**

1. `scripts/test-recovery.ps1` mematikan container `session-service` saat ujian berjalan, menyalakannya kembali, lalu memeriksa jawaban yang sudah tersimpan serta mengukur RTO. Ini sesuai skenario pemulihan App Server/backend.
2. `scripts/uji-5-dr-pc1-pc2.ps1` menguji skenario UAS lintas host: memasukkan jawaban pada PC 1, menunggu 60 detik, mematikan stack PC 1, kemudian memeriksa data dan menulis jawaban baru pada PC 2.

Keduanya menunjukkan lapisan pemulihan yang berbeda: restart satu service backend dan failover seluruh host ke standby.
---

## Simulasi aplikasi sebelum pengujian

Sebelum lima uji dimulai, lakukan demo singkat sebagai siswa. Karena akun demo mungkin sudah memiliki sesi/jawaban dari run sebelumnya, jalankan reset terarah berikut **setelah stack utama hidup**. Perintah ini hanya menghapus sesi dan jawaban Ujian Dasar Cloud Computing milik NIM demo `2024001`; akun, soal, dan data peserta lain tidak dihapus.

```powershell
docker compose up -d --build
node scripts/reset-demo-exam.js 2024001
```

Lalu buka **http://localhost:3000**, login dengan:

- **NIM:** `2024001`
- **Password:** `password123` (akun demo bawaan proyek)

Aplikasi otomatis membuka Ujian Dasar Cloud Computing. Untuk contoh demo, pilih jawaban soal 1–5 berikut. Tunggu indikator simpan bila tampil sebelum berpindah soal atau menutup browser.

| No. | Pertanyaan (ringkas) | Pilihan demo |
|---|---|---|
| 1 | Model layanan cloud untuk mesin virtual dan jaringan | C — IaaS |
| 2 | Fungsi Docker Volume | B — Menyimpan data agar persisten |
| 3 | Arti RPO | B — Jumlah maksimal data yang boleh hilang |
| 4 | Arti RTO | A — Waktu maksimal pemulihan sistem |
| 5 | Arti backend stateless | A — Tidak menyimpan state di memori proses |

**Narasi siswa:** “Saya login ke portal sebagai peserta. Saya mulai ujian, menjawab beberapa soal, dan menunggu autosave. Jawaban ini menjadi data awal yang akan kami buktikan tetap tersedia saat worker/server mengalami gangguan.”

Setelah demo awal, jalankan lima skrip UAS. Skrip Uji 1 memakai akun `2024001`; jalankan reset demo lagi sebelum Uji 1 agar uji stateless dimulai dari sesi kosong. Skrip Uji 3–5 memakai akun uji `LT*` dan pembersihan sesi/jawabannya sendiri. Jangan gunakan reset ini untuk menghapus data peserta asli.

---
## Pembukaan — Aprilia

**[Slide judul: “Implementasi Backend Cloud Computing pada Portal Ujian CBT”]**

**Aprilia:**  
“Selamat pagi/siang. Kami dari kelompok CBT Portal. Saya Aprilia, bersama Shofie, Ananda, dan Falissa. Pada presentasi ini kami akan mendemonstrasikan lima skenario UAS: manual scaling dan stateless login, CDN, autoscaling, sharding, serta disaster recovery.”

**Aprilia:**  
“Aplikasi kami menggunakan beberapa layanan backend dalam container Docker, database MySQL yang dibagi menjadi shard, penyimpanan objek MinIO, gateway, serta layanan pendukung untuk scaling dan pemulihan. Kami akan menunjukkan bukan hanya konfigurasi, tetapi juga bukti hasil dari setiap pengujian.”

---

## 1. Manual scale dan Stateless Login — Aprilia

**[Jalankan:]**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-1-stateless-scale.ps1
```

**Aprilia:**  
“Pada tahap pertama, skrip menjalankan masing-masing layanan backend dengan dua worker. Kami login dan memulai sesi ujian, lalu menyimpan jawaban. Setelah itu worker 1, 2, dan 3 dihentikan; worker 4 dan 5 tetap berjalan.”

**[Tunjukkan output jumlah worker/container dan hasil verifikasi endpoint.]**

**Aprilia:**  
“Bukti bahwa login tetap aktif adalah endpoint `/api/me` masih berhasil, sesi ujian dapat dibuka kembali, jawaban pertama tetap terbaca, dan jawaban berikutnya berhasil disimpan setelah perpindahan worker. Ini menunjukkan sesi login tidak bergantung pada memori satu worker, melainkan menggunakan cookie stateless yang ditandatangani.”

**Shofie (transisi):**  
“Selanjutnya, saya akan menunjukkan bagaimana file statis dilayani melalui CDN dan disimpan di cache.”

---

## 2. Uji CDN — Shofie

**[Jalankan:]**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-2-cdn.ps1
```

**Shofie:**  
“Stack menyalakan MinIO sebagai origin penyimpanan objek dan Nginx CDN Edge sebagai cache. Skrip meminta banner dua kali melalui endpoint CDN.”

**[Tunjukkan nilai `X-Cache-Status` pada output.]**

**Shofie:**  
“Pada request pertama, hasil yang diharapkan adalah `MISS`, karena objek belum berada di cache edge. Request kedua diharapkan `HIT`, karena objek yang sama sudah tersimpan di cache. Header `X-CDN-Node` menunjukkan node CDN yang melayani request. Kami juga memeriksa jalur `/static/` melalui gateway.”

**Shofie (opsional, jika k6 tersedia):**  
“Jika k6 tersedia, skrip melanjutkan stress test perbandingan request langsung ke origin dengan request melalui CDN, lalu membuat grafik hasil.”

**Ananda (transisi):**  
“Setelah melihat cache file, berikutnya kami uji scaling otomatis layanan aplikasi saat beban berubah.”

---

## 3. Autoscaling — Ananda

**[Pastikan `k6 version` berhasil, lalu jalankan:]**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-3-autoscaling.ps1
```

**Ananda:**  
“Pada awal uji, tiap layanan backend dimulai dengan satu replika. Autoscaler memantau beban, sedangkan k6 mengirim beban bertahap dari 10, 100, 500, sampai 1.000 virtual users.”

**[Tunjukkan log autoscaler dan perubahan jumlah replika.]**

**Ananda:**  
“Saat beban melewati ambang scale-out, jumlah container bertambah. Setelah beban berhenti dan sistem idle, autoscaler menunggu beberapa sampel idle lalu melakukan scale-in. Jadi yang kami buktikan adalah dua arah: otomatis menambah replika ketika beban tinggi dan mengurangi replika ketika beban turun.”

**Ananda:**  
“Log keputusan scaling tersimpan di `loadtest/results/autoscale.log`. Hasil uji k6 dan grafik tersimpan di `loadtest/results`.”

**Ananda (transisi):**  
“Autoscaling mengatur jumlah worker aplikasi. Berikutnya saya lanjutkan dengan sharding, yaitu pengaturan distribusi data database.”

---

## 4. Sharding — Ananda

**[Jalankan:]**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-4-sharding.ps1
```

**Ananda:**  
“Data peserta dibagi ke shard menggunakan pemetaan bucket berdasarkan NIM. Uji dimulai dengan tiga shard. Skrip lalu menambahkan shard keempat dan memigrasikan bucket beserta datanya.”

**[Tunjukkan distribusi sebelum dan sesudah penambahan shard, serta verifikasi jawaban.]**

**Ananda:**  
“Setelah shard keempat ditambahkan, sesi dan jawaban yang sudah dibuat tetap dapat dibaca. Kemudian skrip menguras shard keempat, memindahkan data yang perlu dipindahkan, dan mengembalikan cluster ke tiga shard. Rekap pengawas memeriksa bahwa data peserta tetap ditemukan setelah perubahan.”

**Falissa (transisi):**  
“Bagian terakhir adalah skenario ketika server utama mengalami bencana. Saya akan menunjukkan pemulihan ke PC 2.”

---

## 5. Disaster Recovery PC 1 ke PC 2 — Falissa

**[Pastikan PC 1 dapat diakses, lalu jalankan:]**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\uji-5-dr-pc1-pc2.ps1
```

**Falissa:**  
“Uji ini menyalakan PC 1 sebagai server utama dan PC 2 sebagai hot standby. Skrip memasukkan lima jawaban untuk sesi ujian di PC 1, kemudian menunggu 60 detik agar replikasi GTID dan mirror berjalan.”

**[Saat skrip menampilkan langkah 5/6, jelaskan simulasi; jangan menghentikan proses.]**

**Falissa:**  
“Berikutnya seluruh stack PC 1 dihentikan sebagai simulasi bencana. Watchdog di PC 2 mendeteksi kegagalan dan mempromosikan replika menjadi dapat ditulis. Kami lalu membuka sesi yang sama di PC 2 dengan cookie yang sama dan memeriksa kelima jawaban.”

**[Tunjukkan verifikasi jawaban dan status sukses.]**

**Falissa:**  
“Terakhir, skrip mencoba menyimpan jawaban keenam di PC 2. Jika data lama lengkap dan penulisan baru berhasil, berarti PC 2 telah mengambil alih layanan, bukan hanya menampilkan salinan data.”

---

## Kesimpulan dan penutup — Falissa

**Falissa:**  
“Dari lima pengujian, kami menunjukkan bahwa aplikasi tetap dapat diakses saat worker berubah, CDN menyajikan aset menggunakan cache, autoscaler menambah dan mengurangi worker, sharding menambah dan mengurangi shard tanpa kehilangan data uji, serta disaster recovery memindahkan layanan dari PC 1 ke PC 2 dengan data sesi tetap tersedia.”

**Aprilia:**  
“Demikian presentasi kelompok kami. Terima kasih. Kami siap menerima pertanyaan.”

---

## Checklist bukti yang ditampilkan

- **Uji 1:** dua replika awal, worker 1–3 berhenti, worker 4–5 aktif, `/api/me` dan sesi tetap berhasil.
- **Uji 2:** `X-Cache-Status` `MISS` lalu `HIT`; jalur gateway `/static/` mendapat HTTP 200.
- **Uji 3:** log `SCALE OUT` saat beban tinggi dan `SCALE IN` setelah idle; grafik jika tersedia.
- **Uji 4:** distribusi bucket sebelum/sesudah shard 4, data jawaban masih ada, rekap pengawas menemukan peserta setelah shard dikurangi.
- **Uji 5:** lima jawaban tersedia di PC 2 sesudah PC 1 dihentikan dan penulisan jawaban keenam berhasil.









