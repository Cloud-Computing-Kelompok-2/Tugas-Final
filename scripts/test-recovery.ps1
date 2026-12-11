# DR Test Pertemuan 4 (Kill container session-service di tengah ujian -> hidupkan lagi -> cek RTO & 0 jawaban hilang)
param(
  [string]$BaseUrl = 'http://127.0.0.1:3000'
)

$ErrorActionPreference = 'Stop'
if (!(Test-Path 'docker-compose.yml')) { throw 'Jalankan dari folder CBT-Baru.' }

$ws = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$null = Invoke-WebRequest -Uri "$BaseUrl/api/login" -Method Post -ContentType 'application/json' `
  -Body '{"nim":"2024001","password":"password123"}' -WebSession $ws -UseBasicParsing
$st = (Invoke-WebRequest -Uri "$BaseUrl/api/sessions/start" -Method Post -ContentType 'application/json' `
  -Body '{"exam_id":1}' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
$sid = $st.session_id
$null = Invoke-WebRequest -Uri "$BaseUrl/api/sessions/$sid/answers" -Method Put -ContentType 'application/json' `
  -Body '{"question_id":1,"pilihan":"C"}' -WebSession $ws -UseBasicParsing

Write-Host '[DR Test] Mematikan session-service saat siswa sedang mengerjakan...' -ForegroundColor Red
$sw = [System.Diagnostics.Stopwatch]::StartNew()
& docker compose kill session-service | Out-Null
& docker compose up -d session-service | Out-Null

$rto = $null
for ($i = 0; $i -lt 40; $i++) {
  try {
    $res = Invoke-WebRequest -Uri "$BaseUrl/api/sessions/$sid" -WebSession $ws -UseBasicParsing -TimeoutSec 2
    if ($res.StatusCode -eq 200) {
      $rto = [math]::Round($sw.Elapsed.TotalSeconds, 2)
      $body = $res.Content | ConvertFrom-Json
      if ($body.answers.'1' -ne 'C') { throw 'Jawaban hilang setelah recovery!' }
      Write-Host "DR Test LULUS: RTO=$rto detik | RPO=0 (jawaban Q1='$($body.answers.'1')' utuh di $($body.session.shard))." -ForegroundColor Green
      exit 0
    }
  } catch {}
  Start-Sleep -Milliseconds 500
}
throw 'session-service tidak pulih dalam batas waktu.'
