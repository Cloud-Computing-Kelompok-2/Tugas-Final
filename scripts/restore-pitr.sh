#!/bin/sh
# Point-In-Time Recovery (PITR) ke timestamp yang sama untuk 3 shard
# Pemakaian: sh scripts/restore-pitr.sh "2026-12-09 17:00:00"
set -eu

STOP_DATETIME="${1:?Berikan STOP_DATETIME format 'YYYY-MM-DD HH:MM:SS'}"
PASS="$MYSQL_ROOT_PASSWORD"
DB="${MYSQL_DATABASE:-cbt_portal}"

for pair in "shard-1:mysql-s1" "shard-2:mysql-s2" "shard-3:mysql-s3"; do
  SID="${pair%%:*}"
  HOST="${pair##*:}"
  LATEST_DUMP=$(ls -1t "/backups/dumps/${SID}_"*.sql 2>/dev/null | head -n 1 || true)
  if [ -z "$LATEST_DUMP" ]; then
    echo "[PITR] Dump $SID tidak ditemukan, dilewati."
    continue
  fi
  echo "[PITR] Memulihkan $SID dari $LATEST_DUMP lalu replay binlog hingga '$STOP_DATETIME'..."
  MYSQL_PWD="$PASS" mysql -h "$HOST" -u root < "$LATEST_DUMP"
  BINLOGS=$(ls -1 "/backups/binlog/${SID}/"mysql-bin.* 2>/dev/null || true)
  if [ -n "$BINLOGS" ]; then
    mysqlbinlog --stop-datetime="$STOP_DATETIME" --database="$DB" $BINLOGS \
      | MYSQL_PWD="$PASS" mysql -h "$HOST" -u root || true
  fi
  echo "[PITR] $SID selesai dipulihkan."
done
