# End-to-End 10,000-User Test + Automatic Docker Compose Auto-Scaler
# Jalankan dari dalam folder cbt-portal:
#   powershell -ExecutionPolicy Bypass -File .\scripts\run-10000-e2e.ps1
param(
  [ValidateRange(1, 50000)][int]$Users = 10000,
  [ValidateRange(1, 2000)][int]$Concurrency = 250,
  [string]$BaseUrl = 'http://127.0.0.1:3000',
  [switch]$UseK6,
  [switch]$WithObservability,
  [switch]$WithCdn,
  [switch]$NoAutoscale
)

$ErrorActionPreference = 'Stop'

if (!(Test-Path 'docker-compose.yml') -or !(Test-Path 'loadtest/e2e-10000.js')) {
  throw 'Jalankan script ini dari dalam folder cbt-portal.'
}
if (!(Test-Path '.env')) {
  throw 'File .env belum ada. Salin .env.example ke .env terlebih dahulu.'
}
if (!(Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Docker CLI tidak ditemukan.' }
if (!(Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js tidak ditemukan.' }
if ($UseK6 -and !(Get-Command k6 -ErrorAction SilentlyContinue)) {
  throw 'Grafana k6 belum terpasang. Hapus -UseK6 untuk memakai runner Node.js.'
}

$null = & docker info --format '{{.ServerVersion}}' 2>$null
if ($LASTEXITCODE -ne 0) {
  throw 'Docker daemon belum menyala. Nyalakan Docker Desktop terlebih dahulu.'
}

# Pastikan LOADTEST_STUDENTS >= $Users di .env
$envLines = Get-Content '.env'
$seedLine = $envLines | Where-Object { $_ -match '^\s*LOADTEST_STUDENTS\s*=' } | Select-Object -Last 1
$currentSeed = 0
if ($seedLine) {
  $currentSeed = [int](($seedLine -split '=', 2)[1].Split('#')[0].Trim())
}
if ($currentSeed -lt $Users) {
  Write-Host "[setup] Mengupdate LOADTEST_STUDENTS=$Users di .env..." -ForegroundColor Cyan
  if ($seedLine) {
    $envLines = $envLines -replace '^\s*LOADTEST_STUDENTS\s*=.*$', "LOADTEST_STUDENTS=$Users"
    Set-Content -Path '.env' -Value $envLines -Encoding UTF8
  } else {
    Add-Content -Path '.env' -Value "`nLOADTEST_STUDENTS=$Users" -Encoding UTF8
  }
}

$composeFiles = @('docker-compose.yml', 'docker-compose.stress.yml')
if ($WithObservability) { $composeFiles += 'docker-compose.observability.yml' }
if ($WithCdn) { $composeFiles += 'docker-compose.cdn.yml' }

$cfgArgs = @()
foreach ($f in $composeFiles) { $cfgArgs += @('-f', $f) }

Write-Host "[1/5] Menyalakan stack Docker ($($composeFiles -join ', '))..." -ForegroundColor Cyan
& docker compose @cfgArgs up -d --build
if ($LASTEXITCODE -ne 0) { throw 'Gagal menyalakan Docker Compose.' }

# Restart gateway agar Nginx membuang cache IP & keepalive lama jika container backend baru saja di-recreate
& docker compose @cfgArgs restart gateway | Out-Null

Write-Host "[2/5] Menunggu gateway & backend service (auth, exam, session) siap..." -ForegroundColor Cyan
function Get-HttpStatus([string]$Url) {
  try {
    $r = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
    return [int]$r.StatusCode
  } catch {
    if ($_.Exception.Response) {
      return [int]$_.Exception.Response.StatusCode
    }
    return 0
  }
}

$ready = $false
for ($i = 0; $i -lt 60; $i++) {
  $h = Get-HttpStatus "$BaseUrl/healthz"
  $a = Get-HttpStatus "$BaseUrl/api/me"
  $e = Get-HttpStatus "$BaseUrl/api/exams"
  $s = Get-HttpStatus "$BaseUrl/api/sessions/1"
  if ($h -eq 200 -and $a -eq 401 -and $e -eq 401 -and $s -eq 401) {
    $ready = $true
    break
  }
  Start-Sleep -Seconds 2
}
if (!$ready) { throw "Gateway atau backend service belum siap di $BaseUrl." }
if ($WithCdn) {
  $cdnStatus = Get-HttpStatus "$BaseUrl/static/images/banner.svg"
  if ($cdnStatus -ne 200) { throw "CDN /static/images/banner.svg belum siap (HTTP $cdnStatus) di $BaseUrl." }
}

Write-Host "[3/5] Seed $Users akun dummy (LT0001..LT$($Users.ToString('0000'))) & reset sesi uji lama..." -ForegroundColor Cyan
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -match 'autoscale-docker|e2e-10000' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
& docker compose @cfgArgs run --rm db-init
if ($LASTEXITCODE -ne 0) { throw 'db-init gagal.' }
& node scripts/reset-loadtest.js
if ($LASTEXITCODE -ne 0) { throw 'reset-loadtest.js gagal.' }

New-Item -ItemType Directory -Force -Path 'loadtest/results' | Out-Null

$scalerProc = $null
try {
  if (!$NoAutoscale) {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -match 'autoscale-docker' } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Host "[4/5] Menjalankan auto-scaler Docker otomatis di background..." -ForegroundColor Cyan
    $scalerArgs = @(
      'scripts/autoscale-docker.js',
      '--files', ($composeFiles -join ','),
      '--max-conn', '500'
    )
    $scalerProc = Start-Process -FilePath 'node' -ArgumentList $scalerArgs `
      -RedirectStandardOutput 'loadtest/results/autoscale.log' `
      -RedirectStandardError 'loadtest/results/autoscale.err.log' `
      -PassThru -WindowStyle Hidden
    Start-Sleep -Seconds 2
  } else {
    Write-Host "[4/5] Auto-scaler dilewati (-NoAutoscale)." -ForegroundColor Yellow
  }

  $usersLabel = [regex]::Replace("$Users", '\B(?=(\d{3})+(?!\d))', '.')
  $scenarioLabel = if ($Users -eq 1000) {
    "1.000 alur login -> soal -> autosave -> finish (concurrency=$Concurrency)"
  } else {
    "$usersLabel iterasi E2E (concurrency=$Concurrency)"
  }
  $outFile = "loadtest/results/e2e-$Users-summary.json"
  $k6OutFile = "loadtest/results/k6-$Users-summary.json"

  Write-Host "[5/5] Menjalankan skenario: $scenarioLabel..." -ForegroundColor Cyan
  if ($UseK6) {
    $k6Args = @('run', '-e', "USERS=$Users", '-e', "VUS=$Concurrency", '-e', "BASE_URL=$BaseUrl")
    if ($WithObservability) {
      $env:K6_PROMETHEUS_RW_SERVER_URL = 'http://localhost:9090/api/v1/write'
      $env:K6_PROMETHEUS_RW_TREND_STATS = 'p(95),p(99),avg,max'
      $k6Args += @('-o', 'experimental-prometheus-rw')
    }
    $k6Args += @("--summary-export=$k6OutFile", 'loadtest/k6-10000-e2e.js')
    & k6 @k6Args
  } else {
    $env:USERS = "$Users"
    $env:CONCURRENCY = "$Concurrency"
    $env:BASE_URL = "$BaseUrl"
    $env:WITH_CDN = if ($WithCdn) { '1' } else { '0' }
    $env:OUT_FILE = $outFile
    $env:SCENARIO_LABEL = $scenarioLabel
    & node loadtest/e2e-10000.js
  }
  $testExit = $LASTEXITCODE
} finally {
  if ($scalerProc -and !$scalerProc.HasExited) {
    Stop-Process -Id $scalerProc.Id -Force -ErrorAction SilentlyContinue
    Write-Host "[autoscale] Auto-scaler dihentikan. Log: loadtest/results/autoscale.log" -ForegroundColor Cyan
  }
}

$summaryTarget = if ($UseK6) { $k6OutFile } else { $outFile }
if ((Test-Path $summaryTarget) -and (Get-Command python -ErrorAction SilentlyContinue)) {
  Write-Host "`n[plot] Membuat grafik & tabel endpoint dari $summaryTarget..." -ForegroundColor Cyan
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & python loadtest/plot_e2e_10000.py $summaryTarget --archive
  } catch {
    Write-Warning "Gagal membuat grafik otomatis: $($_.Exception.Message)"
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

Write-Host "`nStatus container akhir (hasil scaling):" -ForegroundColor Cyan
& docker compose @cfgArgs ps

if ($testExit -ne 0) {
  throw "Test E2E ($scenarioLabel) selesai dengan kegagalan (exit code $testExit). Cek $summaryTarget dan loadtest/results/autoscale.log."
}
Write-Host "`nSUKSES: Skenario '$scenarioLabel' lulus seluruhnya ($Users/$Users)!" -ForegroundColor Green
