# Uji Praktikum #2 & Pertemuan 5: Uji CDN (MISS -> HIT, Stress Test Origin vs CDN Edge, & Grafik)
param(
  [int]$VUs = 100,
  [string]$Duration = '20s'
)

$ErrorActionPreference = 'Stop'
if (!(Test-Path 'docker-compose.cdn.yml')) { throw 'Jalankan dari folder CBT-Baru.' }

Write-Host '[1/4] Menyalakan stack Utama + MinIO + CDN Edge...' -ForegroundColor Cyan
& docker compose -f docker-compose.yml -f docker-compose.cdn.yml up -d --build

# Compose dapat melaporkan container started sebelum Nginx menyelesaikan DNS
# upstream. Tunggu health endpoint kedua proxy sebelum uji cache.
$ready = @{ gateway = $false; cdn = $false }
for ($i = 0; $i -lt 45; $i++) {
  if (-not $ready.gateway) {
    try { $ready.gateway = (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/healthz' -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 } catch {}
  }
  if (-not $ready.cdn) {
    try { $ready.cdn = (Invoke-WebRequest -Uri 'http://127.0.0.1:8080/healthz' -UseBasicParsing -TimeoutSec 2).StatusCode -eq 200 } catch {}
  }
  if ($ready.gateway -and $ready.cdn) { break }
  Start-Sleep -Seconds 2
}
if (-not $ready.gateway -or -not $ready.cdn) {
  & docker compose -f docker-compose.yml -f docker-compose.cdn.yml ps -a
  throw 'Gateway atau CDN Edge belum sehat setelah 90 detik.'
}

Write-Host '[2/4] Verifikasi header CDN X-Cache-Status (MISS -> HIT)...' -ForegroundColor Cyan
$urlCdn = 'http://127.0.0.1:8080/cdn/cbt-assets/images/banner.svg'
$r1 = Invoke-WebRequest -Uri $urlCdn -UseBasicParsing
$r2 = Invoke-WebRequest -Uri $urlCdn -UseBasicParsing
$rGw = $null
for ($i = 0; $i -lt 15; $i++) {
  try {
    $rGw = Invoke-WebRequest -Uri 'http://127.0.0.1:3000/static/images/banner.svg' -UseBasicParsing -TimeoutSec 5
    if ($rGw.StatusCode -eq 200) { break }
  } catch {}
  Start-Sleep -Seconds 2
}
if (-not $rGw -or $rGw.StatusCode -ne 200) {
  throw 'Gateway belum dapat meneruskan /static/ ke CDN Edge setelah 30 detik. Periksa docker compose logs gateway cdn-edge.'
}
Write-Host "      Request #1 CDN Edge: HTTP $($r1.StatusCode) | X-Cache-Status=$($r1.Headers['X-Cache-Status']) | X-CDN-Node=$($r1.Headers['X-CDN-Node'])" -ForegroundColor Yellow
Write-Host "      Request #2 CDN Edge: HTTP $($r2.StatusCode) | X-Cache-Status=$($r2.Headers['X-Cache-Status']) | X-CDN-Node=$($r2.Headers['X-CDN-Node'])" -ForegroundColor Green
Write-Host "      Via Gateway /static/: HTTP $($rGw.StatusCode) | X-Served-By=$($rGw.Headers['X-Served-By'])" -ForegroundColor Green

if (Get-Command k6 -ErrorAction SilentlyContinue) {
  New-Item -ItemType Directory -Force -Path 'loadtest/results' | Out-Null
  Write-Host "[3/4] Menjalankan k6 Stress Test BEFORE CDN (Origin MinIO :9000) vs WITH CDN (Edge Cache :8080) ($VUs VUs, $Duration)..." -ForegroundColor Cyan
  $urlOrigin = 'http://127.0.0.1:9000/cbt-assets/images/banner.svg'
  & k6 run -e SCENARIO_NAME=before_cdn -e VUS=$VUs -e DURATION=$Duration -e "TARGET_URL=$urlOrigin" loadtest/k6-cdn-stress.js
  & k6 run -e SCENARIO_NAME=with_cdn -e VUS=$VUs -e DURATION=$Duration -e "TARGET_URL=$urlCdn" loadtest/k6-cdn-stress.js

  if (Get-Command python -ErrorAction SilentlyContinue) {
    Write-Host '[4/4] Membuat grafik perbandingan CDN...' -ForegroundColor Cyan
    & python loadtest/plot_cdn_comparison.py
  }
} else {
  Write-Warning 'k6 belum terpasang. Uji header CDN tetap berhasil; pasang k6 untuk benchmark perbandingan RPS.'
}
