# Uji Praktikum #1:
# 1. Manual scale worker ke 2
# 2. Login ke aplikasi (cbt.sid stateless signed cookie) & mulai ujian + simpan jawaban
# 3. Matikan 2 worker awal tersebut (worker 1 & 2)
# 4. Nyalakan worker ke 4 dan 5 (scale 5 lalu hentikan 1, 2, 3 -> hanya worker 4 & 5 aktif)
# 5. Verifikasi user TIDAK logout & dapat melanjutkan ujian (stateless login)
param(
  [string]$BaseUrl = 'http://127.0.0.1:3000',
  [string]$Nim = '2024001',
  [string]$Password = 'password123'
)

$ErrorActionPreference = 'Stop'
if (!(Test-Path 'docker-compose.yml')) { throw 'Jalankan dari folder CBT-Baru.' }
if ($Nim -notmatch '^202400[1-5]$') { throw 'Uji ini hanya mereset akun demo seeded 2024001 sampai 2024005.' }

Write-Host '[1/5] Menyalakan stack utama & manual scale worker backend ke 2...' -ForegroundColor Cyan
& docker compose up -d --build --scale auth-service=2 --scale session-service=2 --scale exam-service=2
if ($LASTEXITCODE -ne 0) { throw 'Gagal menyalakan stack untuk uji stateless.' }
# Akun demo dapat memiliki sesi kedaluwarsa dari run sebelumnya. Hapus hanya
# sesi dan jawaban ujian akun ini agar tes dimulai dengan sesi baru.
& node scripts/reset-demo-exam.js $Nim
if ($LASTEXITCODE -ne 0) { throw "Gagal mereset sesi demo $Nim sebelum uji stateless." }
& docker compose restart gateway | Out-Null

for ($i = 0; $i -lt 45; $i++) {
  try {
    $hz = Invoke-WebRequest -Uri "$BaseUrl/healthz" -UseBasicParsing -TimeoutSec 3
    $meUnauth = try { Invoke-WebRequest -Uri "$BaseUrl/api/me" -UseBasicParsing -TimeoutSec 3 } catch { $_.Exception.Response }
    if ($hz.StatusCode -eq 200 -and [int]$meUnauth.StatusCode -eq 401) { break }
  } catch {}
  Start-Sleep -Seconds 2
}

Write-Host "[2/5] Login sebagai NIM $Nim pada saat hanya 2 worker berjalan..." -ForegroundColor Cyan
$ws = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$loginResp = Invoke-WebRequest -Uri "$BaseUrl/api/login" -Method Post -ContentType 'application/json' `
  -Body (@{ nim = $Nim; password = $Password } | ConvertTo-Json) -WebSession $ws -UseBasicParsing
$loginData = $loginResp.Content | ConvertFrom-Json
Write-Host "      Login OK di worker=$($loginData.worker) shard=$($loginData.shard) bucket=$($loginData.bucket)" -ForegroundColor Green

$startData = (Invoke-WebRequest -Uri "$BaseUrl/api/sessions/start" -Method Post -ContentType 'application/json' `
  -Body '{"exam_id":1}' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
$sid = $startData.session_id
$null = Invoke-WebRequest -Uri "$BaseUrl/api/sessions/$sid/answers" -Method Put -ContentType 'application/json' `
  -Body '{"question_id":1,"pilihan":"C"}' -WebSession $ws -UseBasicParsing
Write-Host "      Sesi $sid dimulai & jawaban Q1='C' tersimpan di worker=$($startData.worker)." -ForegroundColor Green

Write-Host '[3/5] Menyalakan worker sampai 5 lalu mematikan worker 1, 2, dan 3...' -ForegroundColor Cyan
& docker compose up -d --no-recreate --scale auth-service=5 --scale session-service=5 --scale exam-service=5

$oldContainers = & docker compose ps -q auth-service session-service exam-service
$toStop = & docker compose ps --format json auth-service session-service exam-service | ConvertFrom-Json |
  Where-Object { $_.Name -match '-(1|2|3)$' } | ForEach-Object { $_.Name }
if ($toStop) {
  Write-Host "      Mematikan container lama: $($toStop -join ', ')" -ForegroundColor Yellow
  & docker stop @toStop | Out-Null
}
& docker compose restart gateway | Out-Null
Start-Sleep -Seconds 4

Write-Host '[4/5] Worker aktif saat ini (hanya worker 4 dan 5):' -ForegroundColor Cyan
& docker compose ps auth-service session-service exam-service

Write-Host '[5/5] Verifikasi user tetap login (TIDAK logout) di worker 4 & 5...' -ForegroundColor Cyan
$meAfter = (Invoke-WebRequest -Uri "$BaseUrl/api/me" -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
$sessAfter = (Invoke-WebRequest -Uri "$BaseUrl/api/sessions/$sid" -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
$putAfter = (Invoke-WebRequest -Uri "$BaseUrl/api/sessions/$sid/answers" -Method Put -ContentType 'application/json' `
  -Body '{"question_id":2,"pilihan":"B"}' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json

Write-Host "      /api/me HTTP 200 di worker=$($meAfter.worker) | nim=$($meAfter.nim) | shard=$($meAfter.shard)" -ForegroundColor Green
Write-Host "      Resume session_id=$sid di worker=$($sessAfter.session.worker) | Q1=$($sessAfter.answers.'1') | PUT Q2=$($putAfter.status)" -ForegroundColor Green
Write-Host "`nLULUS UJI #1: Stateless login terbukti tetap aktif saat server 1 & 2 dimatikan dan dialihkan ke worker 4 & 5!" -ForegroundColor Green
