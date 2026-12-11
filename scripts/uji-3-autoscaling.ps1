# Uji Praktikum #3 & Pertemuan 3: Uji Autoscaling (Auto Nambah & Auto Mengurangi) + Grafik Stress Test
param(
  [int]$IdleWaitSec = 35,
  [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'
if (!(Test-Path 'docker-compose.stress.yml')) { throw 'Jalankan dari folder CBT-Baru.' }
if (!(Get-Command k6 -ErrorAction SilentlyContinue)) { throw 'k6 belum terpasang.' }

New-Item -ItemType Directory -Force -Path 'loadtest/results' | Out-Null

# Hentikan scaler yatim dari run yang pernah terputus; scaler ganda bisa saling
# mengubah jumlah replika ketika k6 sedang berjalan.
try {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop |
    Where-Object { $_.CommandLine -match 'autoscale-docker\.js' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch {
  Write-Warning 'Tidak bisa memeriksa proses autoscaler lama; jumlah replika akan diverifikasi setelah stack dinyalakan.'
}

Write-Host '[1/5] Menyalakan stack mode stress (mulai 1 replika per service) & seed 1000 akun LT0001..LT1000...' -ForegroundColor Cyan
if ($NoBuild) {
  Write-Host '      Memakai image Docker lokal yang sudah ada (-NoBuild).' -ForegroundColor Yellow
  & docker compose -f docker-compose.yml -f docker-compose.stress.yml -f docker-compose.cdn.yml up -d --no-build `
    --scale auth-service=1 --scale session-service=1 --scale exam-service=1
} else {
  & docker compose -f docker-compose.yml -f docker-compose.stress.yml -f docker-compose.cdn.yml up -d --build `
    --scale auth-service=1 --scale session-service=1 --scale exam-service=1
}
if ($LASTEXITCODE -ne 0) {
  if ($NoBuild) { throw 'Gagal menyalakan stack dari image lokal. Pastikan image CBT sudah tersedia.' }
  throw 'Build Docker gagal. Periksa koneksi DNS/proxy ke registry-1.docker.io; jika image lokal sudah terbaru, jalankan ulang dengan -NoBuild.'
}
foreach ($service in @('auth-service', 'session-service', 'exam-service')) {
  $ids = @(& docker compose -f docker-compose.yml -f docker-compose.stress.yml -f docker-compose.cdn.yml ps -q $service | Where-Object { $_ -and $_.Trim() })
  if ($LASTEXITCODE -ne 0) { throw "Gagal memeriksa replika $service." }
  if ($ids.Count -ne 1) { throw "Stack belum bersih: $service memiliki $($ids.Count) replika; seharusnya 1. Hentikan autoscaler lain lalu jalankan ulang." }
}
& docker compose -f docker-compose.yml -f docker-compose.stress.yml -f docker-compose.cdn.yml run --rm -e LOADTEST_STUDENTS=1000 db-init
if ($LASTEXITCODE -ne 0) { throw 'db-init gagal.' }
& docker compose -f docker-compose.yml -f docker-compose.stress.yml -f docker-compose.cdn.yml restart auth-service exam-service session-service gateway | Out-Null
& node scripts/reset-loadtest.js
if ($LASTEXITCODE -ne 0) { throw 'reset-loadtest.js gagal.' }

# Jangan mulai k6 saat backend baru direstart tetapi belum selesai terhubung ke semua shard.
$readyServices = @('auth-service', 'exam-service', 'session-service')
$ready = $false
$readyDeadline = (Get-Date).AddSeconds(60)
while ((Get-Date) -lt $readyDeadline) {
  $ready = $true
  foreach ($service in $readyServices) {
    & docker compose -f docker-compose.yml -f docker-compose.stress.yml -f docker-compose.cdn.yml exec -T $service node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" *> $null
    if ($LASTEXITCODE -ne 0) { $ready = $false; break }
  }
  if ($ready) { break }
  Start-Sleep -Seconds 2
}
if (!$ready) { throw 'Backend belum sehat setelah 60 detik; stress test dibatalkan agar tidak menghasilkan timeout palsu.' }

Write-Host '[2/5] Menyalakan autoscale-docker.js di background (cepat untuk demo scale-out & scale-in)...' -ForegroundColor Cyan
$scaler = Start-Process -FilePath 'node' -ArgumentList @(
  'scripts/autoscale-docker.js',
  '--files', 'docker-compose.yml,docker-compose.stress.yml,docker-compose.cdn.yml',
  '--interval-ms', '5000',
  '--cpu-up', '45',
  '--cpu-down', '10',
  '--idle-samples', '3',
  '--scale-in-cooldown-ms', '15000'
) -RedirectStandardOutput 'loadtest/results/autoscale.log' -RedirectStandardError 'loadtest/results/autoscale.err.log' -PassThru -WindowStyle Hidden

try {
  Write-Host '[3/5] Menjalankan stress test bertahap (10 -> 100 -> 500 -> 1000 VU) untuk memicu auto scale-out...' -ForegroundColor Cyan
  $rawOut = 'loadtest/results/raw.json.gz'
  & k6 run --out "json=$rawOut" --summary-export=loadtest/results/summary.json loadtest/k6-stress.js

  Write-Host '[4/5] Beban selesai; memeriksa replika setelah scale-out dan menunggu auto scale-in (mengurangi)...' -ForegroundColor Cyan
  & docker compose -f docker-compose.yml -f docker-compose.stress.yml ps auth-service session-service exam-service
  Write-Host "      Menunggu $IdleWaitSec detik pada kondisi idle agar autoscaler menurunkan jumlah container..." -ForegroundColor Yellow
  Start-Sleep -Seconds $IdleWaitSec
  & docker compose -f docker-compose.yml -f docker-compose.stress.yml ps auth-service session-service exam-service
} finally {
  if ($scaler -and !$scaler.HasExited) { Stop-Process -Id $scaler.Id -Force -ErrorAction SilentlyContinue }
}

Write-Host '[5/5] Membuat grafik Stress Test lengkap (Throughput, Avg/p95/p99, Error Rate, per tahap 10/100/500/1000 VU)...' -ForegroundColor Cyan
if (Get-Command python -ErrorAction SilentlyContinue) {
  & python loadtest/plot_results.py loadtest/results/raw.json.gz
}
Write-Host 'Log autoscale tersimpan di loadtest/results/autoscale.log' -ForegroundColor Green
Get-Content 'loadtest/results/autoscale.log' | Select-String 'SCALE ' | ForEach-Object { Write-Host "  $_" -ForegroundColor Green }
