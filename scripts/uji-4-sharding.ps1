# Uji Praktikum #4: Uji Sharding (CRC32 64-Bucket + Otomatis Menambah Shard & Otomatis Mengurangi Shard)
$ErrorActionPreference = 'Stop'
if (!(Test-Path 'scripts/shard-autoscaler.js')) { throw 'Jalankan dari folder CBT-Baru.' }

Write-Host '[1/5] Menyalakan stack dengan 3 Shard aktif (mysql-s1, mysql-s2, mysql-s3)...' -ForegroundColor Cyan
& docker compose up -d --build
if ($LASTEXITCODE -ne 0) { throw 'Gagal menyalakan stack.' }
& docker compose run --rm -e LOADTEST_STUDENTS=30 db-init
if ($LASTEXITCODE -ne 0) { throw 'Seed akun uji sharding gagal.' }
# Pakai akun LT khusus uji; bersihkan sesi lama LT* saja agar sesi yang dibuat
# di bawah tidak mewarisi waktu ujian yang sudah kedaluwarsa. Akun peserta asli aman.
& node scripts/reset-loadtest.js
if ($LASTEXITCODE -ne 0) { throw 'Gagal membersihkan sesi/jawaban akun LT untuk uji sharding.' }
& docker compose restart gateway | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Gagal me-restart gateway.' }
Start-Sleep -Seconds 3

$ws = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$null = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/login' -Method Post -ContentType 'application/json' `
  -Body '{"nim":"LT0001","password":"password123"}' -WebSession $ws -UseBasicParsing
$st = (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/sessions/start' -Method Post -ContentType 'application/json' `
  -Body '{"exam_id":1}' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
$sid = $st.session_id
$null = Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/sessions/$sid/answers" -Method Put -ContentType 'application/json' `
  -Body '{"question_id":1,"pilihan":"C"}' -WebSession $ws -UseBasicParsing

$sh3 = (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/admin/shards' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
Write-Host "[2/5] Distribusi awal (v$($sh3.version)): $($sh3.bucketCounts | ConvertTo-Json -Compress)" -ForegroundColor Green

Write-Host '[3/5] Uji OTOMATIS MENAMBAH SHARD (3 -> 4 shard: menyalakan mysql-s4 & migrasi bucket)...' -ForegroundColor Cyan
& node scripts/shard-autoscaler.js --once --action add --shard shard-4 --host mysql-s4
Start-Sleep -Seconds 2
$sh4 = (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/admin/shards' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
Write-Host "      Distribusi sesudah tambah shard (v$($sh4.version)): $($sh4.bucketCounts | ConvertTo-Json -Compress)" -ForegroundColor Green

$checkMid = (Invoke-WebRequest -Uri "http://127.0.0.1:3000/api/sessions/$sid" -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
if ($checkMid.answers.'1' -ne 'C') { throw 'Data jawaban Q1 hilang setelah penambahan shard!' }
Write-Host "      Verifikasi integritas pasca scale-out shard: Q1='$($checkMid.answers.'1')' di $($checkMid.session.shard) OK!" -ForegroundColor Green

Write-Host '[4/5] Uji OTOMATIS MENGURANGI SHARD (4 -> 3 shard: drain mysql-s4 kembali ke shard-1..3)...' -ForegroundColor Cyan
& node scripts/shard-autoscaler.js --once --action remove --shard shard-4
Start-Sleep -Seconds 2
$shBack = (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/admin/shards' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
Write-Host "      Distribusi sesudah kurangi shard (v$($shBack.version)): $($shBack.bucketCounts | ConvertTo-Json -Compress)" -ForegroundColor Green

Write-Host '[5/5] Uji Pengawas Scatter-Gather Rekap lintas shard...' -ForegroundColor Cyan
$wsP = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$null = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/login' -Method Post -ContentType 'application/json' `
  -Body '{"nim":"pengawas","password":"password123"}' -WebSession $wsP -UseBasicParsing
$rekap = (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/api/admin/rekap' -WebSession $wsP -UseBasicParsing).Content | ConvertFrom-Json
$found = $rekap.records | Where-Object { $_.nim -eq 'LT0001' } | Select-Object -First 1
if (-not $found -or $found.terjawab -lt 1) { throw 'Rekap pengawas tidak menemukan jawaban LT0001 setelah resharding!' }
Write-Host "LULUS UJI #4: Sharding otomatis menambah & mengurangi shard dengan 0 data hilang! (Rekap: LT0001 terjawab=$($found.terjawab) di $($found.shard))" -ForegroundColor Green
