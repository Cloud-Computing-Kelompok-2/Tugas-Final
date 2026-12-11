#!/bin/sh
# Menginisialisasi GTID Replication di 3 Standby Shard (PC 2) dari 3 Primary Shard (PC 1)
set -eu

DB="${MYSQL_DATABASE:-cbt_portal}"
REPL_USER="${REPLICATION_USER:-cbt_repl}"
REPL_PASS="${REPLICATION_PASSWORD:?REPLICATION_PASSWORD harus diset untuk replikasi standby}"
# Escape SQL string literal characters before embedding values in the SQL below.
REPL_USER_SQL=$(printf '%s' "$REPL_USER" | sed "s/'/''/g")
REPL_PASS_SQL=$(printf '%s' "$REPL_PASS" | sed "s/'/''/g")

init_one() {
  SID="$1"
  PRI="$2"
  REP="$3"
  echo "[standby-init] Cek $SID: $PRI -> $REP"
  until MYSQL_PWD="$REPL_PASS" mysqladmin ping -h "$PRI" -u "$REPL_USER" --silent 2>/dev/null; do sleep 2; done
  until MYSQL_PWD="$REPL_PASS" mysqladmin ping -h "$REP" -u "$REPL_USER" --silent 2>/dev/null; do sleep 2; done

  # Selalu seed ulang standby dari primary sebelum memasang kredensial run baru;
  # ini juga mencegah password akun replika lama tertinggal pada run sebelumnya.
  MYSQL_PWD="$REPL_PASS" mysql -h "$REP" -u "$REPL_USER" -e "STOP REPLICA" >/dev/null 2>&1 || true
  MYSQL_PWD="$REPL_PASS" mysql -h "$REP" -u "$REPL_USER" -e "RESET REPLICA ALL" >/dev/null 2>&1 || true
  MYSQL_PWD="$REPL_PASS" mysql -h "$REP" -u "$REPL_USER" -e \
    "SET GLOBAL super_read_only = OFF; SET GLOBAL read_only = OFF; RESET BINARY LOGS AND GTIDS"

  # Tunggu sampai schema primary ter-seed oleh db-init
  until [ "$(MYSQL_PWD="$REPL_PASS" mysql -h "$PRI" -u "$REPL_USER" -N -B -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$DB';" 2>/dev/null || echo 0)" -ge 6 ]; do
    sleep 2
  done

  DUMP_FILE="/tmp/standby-${SID}.sql"
  MYSQL_PWD="$REPL_PASS" mysqldump -h "$PRI" -u "$REPL_USER" \
    --single-transaction --routines --triggers --no-tablespaces --no-create-db --databases "$DB" \
    --set-gtid-purged=ON --source-data=0 > "$DUMP_FILE"
  MYSQL_PWD="$REPL_PASS" mysql -h "$REP" -u "$REPL_USER" < "$DUMP_FILE"
  rm -f "$DUMP_FILE"

  MYSQL_PWD="$REPL_PASS" mysql -h "$REP" -u "$REPL_USER" <<SQL
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='${PRI}',
  SOURCE_PORT=3306,
  SOURCE_USER='${REPL_USER_SQL}',
  SOURCE_PASSWORD='${REPL_PASS_SQL}',
  SOURCE_AUTO_POSITION=1,
  GET_SOURCE_PUBLIC_KEY=1;
START REPLICA;
SET GLOBAL read_only = ON;
SET GLOBAL super_read_only = ON;
SQL
  echo "[standby-init] $SID replikasi GTID aktif (read_only=ON)."
}

init_one "shard-1" "${PRIMARY_S1_HOST:-mysql-s1}" "mysql-s1-standby"
init_one "shard-2" "${PRIMARY_S2_HOST:-mysql-s2}" "mysql-s2-standby"
init_one "shard-3" "${PRIMARY_S3_HOST:-mysql-s3}" "mysql-s3-standby"

# Tulis peta shard awal untuk stack Standby PC 2
mkdir -p "$(dirname "$SHARD_MAP_PATH")"
cat > "$SHARD_MAP_PATH" <<JSON
{
  "version": 1,
  "bucketCount": 64,
  "updatedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "shards": {
    "shard-1": { "host": "mysql-s1-standby", "port": 3306, "database": "${DB}", "status": "active", "autoIncOffset": 1 },
    "shard-2": { "host": "mysql-s2-standby", "port": 3306, "database": "${DB}", "status": "active", "autoIncOffset": 2 },
    "shard-3": { "host": "mysql-s3-standby", "port": 3306, "database": "${DB}", "status": "active", "autoIncOffset": 3 }
  },
  "buckets": [
    "shard-1","shard-2","shard-3","shard-1","shard-2","shard-3","shard-1","shard-2",
    "shard-3","shard-1","shard-2","shard-3","shard-1","shard-2","shard-3","shard-1",
    "shard-2","shard-3","shard-1","shard-2","shard-3","shard-1","shard-2","shard-3",
    "shard-1","shard-2","shard-3","shard-1","shard-2","shard-3","shard-1","shard-2",
    "shard-3","shard-1","shard-2","shard-3","shard-1","shard-2","shard-3","shard-1",
    "shard-2","shard-3","shard-1","shard-2","shard-3","shard-1","shard-2","shard-3",
    "shard-1","shard-2","shard-3","shard-1","shard-2","shard-3","shard-1","shard-2",
    "shard-3","shard-1","shard-2","shard-3","shard-1","shard-2","shard-3","shard-1"
  ]
}
JSON
echo "[standby-init] Seluruh replika PC 2 siap."
