#!/bin/sh
# Real-time binlog backup (3 shard: shard 1..3) + mysqldump berkala setiap 15 menit (retensi 7 hari)
set -u

BACKUP_DIR="/backups"
KEEP_DAYS="${KEEP_DAYS:-7}"
INTERVAL="${BACKUP_INTERVAL_SECONDS:-900}"
PASS="$MYSQL_ROOT_PASSWORD"
DB="${MYSQL_DATABASE:-cbt_portal}"

mkdir -p "$BACKUP_DIR/binlog/shard-1" "$BACKUP_DIR/binlog/shard-2" "$BACKUP_DIR/binlog/shard-3" "$BACKUP_DIR/dumps"

stream_shard_binlog() {
  SHARD_ID="$1"
  HOST="$2"
  SRC_DIR="$3"
  OUT_DIR="$BACKUP_DIR/binlog/$SHARD_ID"

  if command -v mysqlbinlog >/dev/null 2>&1; then
    while true; do
      FIRST_BIN=$(MYSQL_PWD="$PASS" mysql -h "$HOST" -u root -N -B -e "SHOW BINARY LOGS;" 2>/dev/null | head -n 1 | awk '{print $1}' || true)
      if [ -n "$FIRST_BIN" ]; then
        echo "[binlog-backup] Streaming real-time $SHARD_ID ($HOST) via mysqlbinlog dari $FIRST_BIN"
        MYSQL_PWD="$PASS" mysqlbinlog --read-from-remote-server --host="$HOST" --user=root \
          --raw --stop-never --result-file="${OUT_DIR}/" "$FIRST_BIN" 2>/dev/null || true
      fi
      sleep 5
    done
  else
    echo "[binlog-backup] Sinkronisasi binlog real-time $SHARD_ID ($SRC_DIR -> $OUT_DIR) tiap 5 detik"
    while true; do
      if [ -d "$SRC_DIR" ]; then
        cp -f "$SRC_DIR"/mysql-bin.* "$OUT_DIR"/ 2>/dev/null || true
      fi
      sleep 5
    done
  fi
}

stream_shard_binlog "shard-1" "mysql-s1" "/var/lib/mysql-s1" &
stream_shard_binlog "shard-2" "mysql-s2" "/var/lib/mysql-s2" &
stream_shard_binlog "shard-3" "mysql-s3" "/var/lib/mysql-s3" &

sleep 10
while true; do
  TS=$(date +%Y%m%d_%H%M%S)
  for pair in "shard-1:mysql-s1" "shard-2:mysql-s2" "shard-3:mysql-s3"; do
    SID="${pair%%:*}"
    HOST="${pair##*:}"
    OUT="$BACKUP_DIR/dumps/${SID}_${TS}.sql"
    TMP="${OUT}.tmp"
    if MYSQL_PWD="$PASS" mysqldump -h "$HOST" -u root \
        --single-transaction --routines --triggers --source-data=0 \
        --set-gtid-purged=ON "$DB" > "$TMP" 2>/dev/null; then
      if tail -n 10 "$TMP" | grep -q "Dump completed"; then
        mv "$TMP" "$OUT"
        echo "[binlog-backup] Dump $SID OK: $OUT"
      else
        rm -f "$TMP"
      fi
    else
      rm -f "$TMP"
    fi
  done
  find "$BACKUP_DIR/dumps" -name "*.sql" -mtime +"$KEEP_DAYS" -delete 2>/dev/null || true
  sleep "$INTERVAL"
done
