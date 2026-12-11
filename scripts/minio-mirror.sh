#!/bin/sh
# Mirror MinIO PC 1 -> MinIO Standby PC 2 setiap 30 detik (RPO aset <= 30 dtk)
set -u

MC=/usr/bin/mc
SRC_URL="${PRIMARY_MINIO_URL:-http://minio:9000}"
DST_URL="http://minio-standby:9000"
USER="${MINIO_ROOT_USER:-minioadmin}"
PASS="${MINIO_ROOT_PASSWORD:-minioadmin123}"
BUCKET="${MINIO_BUCKET:-cbt-assets}"

echo "[minio-mirror] Menunggu MinIO Primary ($SRC_URL) & Standby ($DST_URL)..."
until $MC alias set src "$SRC_URL" "$USER" "$PASS" >/dev/null 2>&1; do sleep 3; done
until $MC alias set dst "$DST_URL" "$USER" "$PASS" >/dev/null 2>&1; do sleep 3; done

$MC mb --ignore-existing "dst/$BUCKET" >/dev/null 2>&1 || true
$MC anonymous set download "dst/$BUCKET" >/dev/null 2>&1 || true

while true; do
  $MC mirror --overwrite "src/$BUCKET" "dst/$BUCKET" >/dev/null 2>&1 || true
  sleep 30
done
