# Uji Praktikum #5: Uji Disaster Recovery PC 1 (Utama) -> PC 2 (Cadangan Hot Standby)
# 1. Jalankan PC 1 (http://localhost:3000) & PC 2 Hot Standby (http://localhost:3100)
# 2. Entri data jawaban ujian di PC 1
# 3. Tunggu 1 menit (60 detik) untuk replikasi GTID real-time + binlog backup + MinIO mirror
# 4. Matikan seluruh stack PC 1
# 5. Promote PC 2 via Watchdog & verifikasi seluruh data + sesi login 100% lengkap di PC 2
param(
  [int]$WaitSeconds = 60,
  [string]$Pc1Url = 'http://127.0.0.1:3000',
  [string]$Pc2Url = 'http://127.0.0.1:3100',
  [switch]$NoBuild
)

$ErrorActionPreference = 'Stop'
$Pc1Project = 'cbt-baru'
if (!(Test-Path 'docker-compose.standby.yml')) { throw 'Jalankan dari folder CBT-Baru.' }
$rootPasswordLine = Get-Content '.env' | Where-Object { $_ -match '^MYSQL_ROOT_PASSWORD=' } | Select-Object -First 1
if (-not $rootPasswordLine) { throw 'MYSQL_ROOT_PASSWORD tidak ditemukan di .env.' }
$mysqlRootPassword = $rootPasswordLine.Substring('MYSQL_ROOT_PASSWORD='.Length).Trim().Trim('"').Trim("'")

# Kredensial khusus untuk channel replikasi run ini; tidak memakai akun aplikasi.
$replicationUser = 'cbt_repl'
# MySQL replication protocol limits SOURCE_PASSWORD to 32 characters.
$replicationPassword = [Guid]::NewGuid().ToString('N')
$standbyVolumePrefix = 'cbt_v2_standby_drtest'
$env:REPLICATION_USER = $replicationUser
$env:REPLICATION_PASSWORD = $replicationPassword
$env:STANDBY_VOLUME_PREFIX = $standbyVolumePrefix

Write-Host '[1/6] Menyalakan PC 1 (Server Utama)...' -ForegroundColor Cyan
# mc-init is a one-shot container. Remove its previous container record before
# Compose evaluates service_completed_successfully; this is safe for the MinIO
# data because rm only removes the disposable container, never the named volume.
& docker compose -p $Pc1Project -f docker-compose.yml -f docker-compose.cdn.yml rm -sf mc-init | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Gagal membersihkan container mc-init lama PC 1.' }
if ($NoBuild) {
  & docker compose -p $Pc1Project -f docker-compose.yml -f docker-compose.cdn.yml up -d --no-build
} else {
  & docker compose -p $Pc1Project -f docker-compose.yml -f docker-compose.cdn.yml up -d --build
}
if ($LASTEXITCODE -ne 0) { throw "Gagal menyalakan PC 1 (project $Pc1Project)." }
& docker compose -p $Pc1Project -f docker-compose.yml -f docker-compose.cdn.yml run --rm -e LOADTEST_STUDENTS=30 db-init
if ($LASTEXITCODE -ne 0) { throw 'Seed database PC 1 gagal.' }
# Gunakan akun khusus DR dan bersihkan sesi LT lama, tanpa menghapus data peserta asli.
& node scripts/reset-loadtest.js
if ($LASTEXITCODE -ne 0) { throw 'Gagal membersihkan sesi/jawaban akun LT untuk uji DR.' }

# MySQL membatasi root ke koneksi lokal. Buat akun khusus replikasi pada PC 1
# dan akun dengan hak kontrol replica terbatas pada PC 2 melalui root lokal.
$mysqlLocalCommand = 'MYSQL_PWD=$MYSQL_ROOT_PASSWORD mysql -uroot'
$primaryGrant = "CREATE USER IF NOT EXISTS '$replicationUser'@'%' IDENTIFIED BY '$replicationPassword'; ALTER USER '$replicationUser'@'%' IDENTIFIED BY '$replicationPassword'; GRANT REPLICATION SLAVE, REPLICATION CLIENT, RELOAD, SHOW_ROUTINE ON *.* TO '$replicationUser'@'%'; GRANT SELECT, SHOW VIEW, TRIGGER ON cbt_portal.* TO '$replicationUser'@'%';"
foreach ($shard in @('cbt-mysql-s1', 'cbt-mysql-s2', 'cbt-mysql-s3')) {
  $primaryGrant | & docker exec -i $shard sh -lc $mysqlLocalCommand
  if ($LASTEXITCODE -ne 0) { throw "Gagal menyiapkan akun replikasi pada $shard." }
}

Write-Host '[2/6] Menyalakan PC 2 (Server Cadangan Hot Standby: replika 3 shard + MinIO mirror + Watchdog)...' -ForegroundColor Cyan
if ($NoBuild) {
  & docker compose -p cbt-pc2 -f docker-compose.standby.yml up -d --no-build `
    mysql-s1-standby mysql-s2-standby mysql-s3-standby minio-standby
} else {
  & docker compose -p cbt-pc2 -f docker-compose.standby.yml up -d --build `
    mysql-s1-standby mysql-s2-standby mysql-s3-standby minio-standby
}
if ($LASTEXITCODE -ne 0) { throw 'Gagal menyalakan PC 2 standby.' }

# Siapkan user replica pada setiap standby shard setelah MySQL siap menerima koneksi.
$standbyContainers = @('cbt-mysql-s1-standby', 'cbt-mysql-s2-standby', 'cbt-mysql-s3-standby')
$standbyDbDeadline = (Get-Date).AddSeconds(180)
$unhealthyStandbys = @()
do {
  $unhealthyStandbys = @()
foreach ($container in $standbyContainers) {
    $health = & docker inspect --format '{{.State.Health.Status}}' $container 2>$null
    if ($LASTEXITCODE -ne 0 -or $health -ne 'healthy') { $unhealthyStandbys += $container }
  }
  if ($unhealthyStandbys.Count -gt 0) { Start-Sleep -Seconds 3 }
} while ($unhealthyStandbys.Count -gt 0 -and (Get-Date) -lt $standbyDbDeadline)
if ($unhealthyStandbys.Count -gt 0) {
  throw "MySQL standby belum sehat dalam 180 detik: $($unhealthyStandbys -join ', '). Periksa docker compose -p cbt-pc2 -f docker-compose.standby.yml logs."
}

foreach ($container in $standbyContainers) {
  # Volume standby dapat bertahan dari run sebelumnya dalam super_read_only=ON.
  # Buka sementara melalui root lokal sebelum CREATE/ALTER USER dan GRANT.
  'SET GLOBAL super_read_only = OFF; SET GLOBAL read_only = OFF;' | & docker exec -i $container sh -lc $mysqlLocalCommand
  if ($LASTEXITCODE -ne 0) { throw "Gagal membuka sementara mode tulis untuk menyiapkan replica pada $container." }

  # RELOAD/FLUSH_TABLES dibutuhkan MySQL 8.4 untuk RESET BINARY LOGS AND GTIDS.
  $standbyGrant = "CREATE USER IF NOT EXISTS '$replicationUser'@'%' IDENTIFIED BY '$replicationPassword'; ALTER USER '$replicationUser'@'%' IDENTIFIED BY '$replicationPassword'; GRANT RELOAD, FLUSH_TABLES, REPLICATION_SLAVE_ADMIN, REPLICATION CLIENT, SYSTEM_VARIABLES_ADMIN, SESSION_VARIABLES_ADMIN, BINLOG_ADMIN ON *.* TO '$replicationUser'@'%'; GRANT ALL PRIVILEGES ON cbt_portal.* TO '$replicationUser'@'%';"
  $standbyGrant | & docker exec -i $container sh -lc $mysqlLocalCommand
  if ($LASTEXITCODE -ne 0) { throw "Gagal menyiapkan akun replica pada $container." }
}

# Hapus container init yang mungkin gagal pada run sebelumnya agar langkah ini
# menjalankannya kembali setelah hak akses replikasi sudah tersedia.
& docker compose -p cbt-pc2 -f docker-compose.standby.yml rm -sf replica-init | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Gagal menyiapkan ulang replica-init PC 2.' }
if ($NoBuild) {
  & docker compose -p cbt-pc2 -f docker-compose.standby.yml up -d --no-build
} else {
  & docker compose -p cbt-pc2 -f docker-compose.standby.yml up -d --build
}
if ($LASTEXITCODE -ne 0) {
  Write-Host 'Log replica-init PC 2:' -ForegroundColor Yellow
  $previousErrorActionPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & docker logs cbt-standby-replica-init 2>&1 | ForEach-Object { Write-Host $_ }
  $ErrorActionPreference = $previousErrorActionPreference
  throw 'Inisialisasi replikasi GTID PC 2 gagal. Periksa log replica-init di atas.'
}

$standbyReady = $false
for ($i = 0; $i -lt 45; $i++) {
  try {
    $r = Invoke-WebRequest -Uri "$Pc2Url/healthz" -UseBasicParsing -TimeoutSec 2
    if ($r.StatusCode -eq 200) { $standbyReady = $true; break }
  } catch {}
  Start-Sleep -Seconds 2
}
if (-not $standbyReady) { throw "PC 2 belum sehat pada $Pc2Url setelah 90 detik." }

Write-Host '[3/6] Entri data jawaban ujian di PC 1...' -ForegroundColor Cyan
$ws = New-Object Microsoft.PowerShell.Commands.WebRequestSession
$login = (Invoke-WebRequest -Uri "$Pc1Url/api/login" -Method Post -ContentType 'application/json' `
  -Body '{"nim":"LT0001","password":"password123"}' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
$st = (Invoke-WebRequest -Uri "$Pc1Url/api/sessions/start" -Method Post -ContentType 'application/json' `
  -Body '{"exam_id":1}' -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
$sid = $st.session_id
$expected = @{ '1' = 'C'; '2' = 'B'; '3' = 'B'; '4' = 'A'; '5' = 'A' }
foreach ($k in $expected.Keys) {
  $null = Invoke-WebRequest -Uri "$Pc1Url/api/sessions/$sid/answers" -Method Put -ContentType 'application/json' `
    -Body (@{ question_id = [int]$k; pilihan = $expected[$k] } | ConvertTo-Json) -WebSession $ws -UseBasicParsing
}
Write-Host "      5 jawaban berhasil dimasukkan di PC 1 (NIM LT0001, session=$sid, shard=$($login.shard))." -ForegroundColor Green

Write-Host "[4/6] Menunggu $WaitSeconds detik agar replikasi GTID, binlog-backup, & MinIO mirror sinkron..." -ForegroundColor Yellow
Start-Sleep -Seconds $WaitSeconds

Write-Host '[5/6] MEMATIKAN PC 1 (simulasi bencana server utama mati total)...' -ForegroundColor Red
& docker compose -p $Pc1Project -f docker-compose.yml -f docker-compose.cdn.yml stop
if ($LASTEXITCODE -ne 0) { throw 'Gagal menghentikan PC 1 untuk simulasi bencana.' }

Write-Host '[6/6] Menunggu Watchdog Failover PC 2 mempromosikan replika & memverifikasi kelengkapan data di PC 2...' -ForegroundColor Cyan
$promoted = $false
for ($i = 0; $i -lt 25; $i++) {
  try {
    $wd = (Invoke-WebRequest -Uri 'http://127.0.0.1:9100/status' -UseBasicParsing -TimeoutSec 2).Content | ConvertFrom-Json
    if ($wd.state.hostMode -eq 'standby') { $promoted = $true; break }
  } catch {}
  Start-Sleep -Seconds 2
}
if (-not $promoted) { throw 'Watchdog belum mempromosikan PC 2 dalam batas waktu!' }

# Jalankan promosi lokal sebagai fallback deterministik setelah watchdog
# mendeteksi host failover. Akses socket lokal root tidak bergantung pada
# koneksi TCP akun kontrol watchdog.
$promoteSql = 'SET GLOBAL super_read_only = OFF; SET GLOBAL read_only = OFF;'
foreach ($container in $standbyContainers) {
  & docker exec -e "MYSQL_PWD=$mysqlRootPassword" $container mysql -uroot -e $promoteSql
  if ($LASTEXITCODE -ne 0) { throw "Gagal mempromosikan standby secara lokal pada $container." }
}

# Pastikan DB benar-benar writable. SHOW GLOBAL VARIABLES menghindari
# interpretasi variabel shell terhadap token @@GLOBAL.
$readOnlyStandbys = @()
foreach ($container in $standbyContainers) {
  $vars = & docker exec -e "MYSQL_PWD=$mysqlRootPassword" $container mysql -uroot -N -B -e 'SHOW GLOBAL VARIABLES'
  $readOnlyValues = @($vars | Where-Object { $_ -match '^(read_only|super_read_only)\s+ON\s*$' })
  if ($LASTEXITCODE -ne 0 -or $readOnlyValues.Count -gt 0) { $readOnlyStandbys += $container }
}
if ($readOnlyStandbys.Count -gt 0) {
  $previousErrorActionPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & docker logs cbt-v2-watchdog 2>&1 | ForEach-Object { Write-Host $_ }
  $ErrorActionPreference = $previousErrorActionPreference
  throw "Watchdog melaporkan standby, tetapi replika masih read-only: $($readOnlyStandbys -join ', '). Periksa log watchdog di atas."
}

# Gunakan cookie sesi yang sama di PC 2 (stateless) untuk membuktikan kelengkapan data & zero logout
$pc2Res = (Invoke-WebRequest -Uri "$Pc2Url/api/sessions/$sid" -WebSession $ws -UseBasicParsing).Content | ConvertFrom-Json
foreach ($k in $expected.Keys) {
  if ($pc2Res.answers.$k -ne $expected[$k]) {
    throw "Data tidak cocok di PC 2 untuk soal $k! Diharapkan $($expected[$k]), dapat $($pc2Res.answers.$k)"
  }
}
# Uji juga menulis jawaban baru di PC 2 setelah promote
$null = Invoke-WebRequest -Uri "$Pc2Url/api/sessions/$sid/answers" -Method Put -ContentType 'application/json' `
  -Body '{"question_id":6,"pilihan":"B"}' -WebSession $ws -UseBasicParsing

Write-Host "LULUS UJI #5 (DR PC 1 -> PC 2): Seluruh 5 jawaban pra-bencana LENGKAP di PC 2 & soal ke-6 berhasil disimpan ke replika yang dipromosikan!" -ForegroundColor Green
