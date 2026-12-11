#!/usr/bin/env bash
# Omarchy side of the device backups (docs/device-backups.md). Runs as user1 from device-backups.timer, before
# the nightly restic upload to Google Drive (homecloud-gdrive-backup.timer), which already includes ~/gx-backups.
#  1. Archives the camera-ai config (the app runs here) into ~/gx-backups/devices/camera.
#  2. Verifies each device archive against its .sha256 and moves bad ones to bad/.
#  3. Keeps the newest KEEP archives per device folder.
set -euo pipefail

ROOT=${DEVICE_BACKUP_ROOT:-$HOME/gx-backups/devices}
KEEP=${DEVICE_BACKUP_KEEP:-7}
CAMERA=${CAMERA_DIR:-$HOME/camera-ai}
log() { echo "$(date '+%F %T') $*"; }

mkdir -p "$ROOT"
chmod 700 "$ROOT"

if [ -d "$CAMERA" ]; then
  mkdir -p "$ROOT/camera"
  name="camera-$(date -u +%Y%m%dT%H%MZ).tar.gz"
  # events/ (hundreds of MB of clips) stays out; config holds the camera and mail settings.
  tar -czf "$ROOT/camera/$name" -C "$CAMERA" --ignore-failed-read \
    $(cd "$CAMERA" && ls -d config snapshots DEPLOYED 2>/dev/null)
  (cd "$ROOT/camera" && sha256sum "$name" > "$name.sha256")
  log "camera: $name"
fi

# The GX key is jailed to ~/gx-backups itself (rrsync -wo times out on a subfolder there), so its archives land
# at the top; move each one whose checksum file has arrived into devices/gx.
rc=0
mkdir -p "$ROOT/gx"
for sum in "$ROOT"/../gx-2*.tar.gz.sha256; do
  [ -e "$sum" ] || continue
  archive=${sum%.sha256}
  # Devices with BACKUP_PART_KB send <archive>.part-000, -001, ...; join them in numeric order (sort -V keeps
  # part-1000 after part-999).
  if [ ! -e "$archive" ] && compgen -G "$archive.part-*" >/dev/null; then
    mapfile -t parts < <(ls -1 "$archive".part-* | sort -V)
    cat "${parts[@]}" > "$archive" && rm -f "${parts[@]}"
  fi
  mv "$archive" "$sum" "$ROOT/gx/" 2>/dev/null || { log "gx: missing $(basename "$archive")"; rc=1; }
done
# Parts of a night whose .sha256 never arrived would stay forever: drop those older than two days.
find "$ROOT/.." -maxdepth 1 -name 'gx-2*.tar.gz.part-*' -mtime +1 -print -delete | while read -r f; do
  log "gx: dropped stale part $(basename "$f")"
done

for dir in "$ROOT"/*/; do
  dir=${dir%/}
  [ "$(basename "$dir")" = bad ] && continue
  for sum in "$dir"/*.sha256; do
    [ -e "$sum" ] || continue
    if ! (cd "$dir" && sha256sum -c --status "$(basename "$sum")"); then
      mkdir -p "$ROOT/bad"
      mv "$sum" "${sum%.sha256}" "$ROOT/bad/" 2>/dev/null || true
      log "BAD checksum: $sum"; rc=1
    fi
  done
  # Newest first by name (names carry a UTC stamp); drop everything after KEEP.
  mapfile -t archives < <(find "$dir" -maxdepth 1 -name '*.tar.gz' -printf '%f\n' | sort -r)
  for old in "${archives[@]:KEEP}"; do
    rm -f "$dir/$old" "$dir/$old.sha256"; log "pruned $old"
  done
  log "$(basename "$dir"): newest ${archives[0]:-NONE}"
done
exit $rc
