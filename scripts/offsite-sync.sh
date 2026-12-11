#!/bin/sh
# Sinkronisasi salinan backup ke luar host (off-site) setiap 10 detik
set -u

mkdir -p /offsite
echo "[offsite-sync] Aktif: menyalin ./backups -> ./backups-offsite tiap 10 detik..."

while true; do
  if [ -d /backups ]; then
    cp -fR /backups/. /offsite/ 2>/dev/null || true
  fi
  sleep 10
done
