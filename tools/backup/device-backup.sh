#!/bin/sh
# Nightly device archive -> Omarchy (docs/device-backups.md).
# Usage: device-backup.sh <gx|venus-pi|zero2> [--dry-run]
# Runs on the device as root (BusyBox-compatible). Packs the profile's paths into one tar.gz and pushes it with
# rsync over SSH to Omarchy. The key there is jailed with `rrsync -wo`: it can write into its folder and nothing else.
# Omarchy's nightly restic job encrypts the folder and uploads it to Google Drive.
# Host, user, key and remote folder come from a private env file on the device, never from the repo:
#   /data/conf/device-backup.env (Venus OS) or /etc/device-backup.env (Raspberry Pi OS)
#   BACKUP_HOST=<omarchy address>  BACKUP_USER=user1  BACKUP_KEY=<private key path>  BACKUP_DIR=<remote subfolder or .>
set -eu

PROFILE=${1:-}
DRY=${2:-}

case "$PROFILE" in
  gx)
    PATHS="/data/home/nodered/.node-red /data/home/nodered/grid-control-config /data/home/nodered/tools
           /data/conf /data/rc.local /data/rcS.local /data/home/root/.ssh /data/home/nodered/.ssh"
    # node_modules is reinstallable; backup-* are local pre-deploy copies; grid-control-backups go out by F7
    EXCLUDES="node_modules backup-* grid-control-backups"
    ;;
  venus-pi)
    PATHS="/data/conf /data/rc.local /data/rcS.local /data/home /data/tailscale/tailscaled.state
           /data/tailscale/start.sh"
    EXCLUDES="node_modules backup-*"
    ;;
  zero2)
    PATHS="/etc /home/pi /var/spool/cron"
    EXCLUDES=".cache __pycache__ .venv"
    ;;
  *)
    echo "usage: $0 <gx|venus-pi|zero2> [--dry-run]" >&2
    exit 2
    ;;
esac

ENV_FILE=${DEVICE_BACKUP_ENV:-}
if [ -z "$ENV_FILE" ]; then
  for f in /data/conf/device-backup.env /etc/device-backup.env; do
    if [ -f "$f" ]; then ENV_FILE=$f; break; fi
  done
fi
if [ -z "$ENV_FILE" ] || [ ! -f "$ENV_FILE" ]; then echo "device-backup: no env file" >&2; exit 3; fi
# shellcheck disable=SC1090
. "$ENV_FILE"
: "${BACKUP_HOST:?}" "${BACKUP_USER:?}" "${BACKUP_KEY:?}"
BACKUP_DIR=${BACKUP_DIR:-.}

# Keep only paths that exist: BusyBox tar stops on a missing one.
LIST=""
for p in $PATHS; do
  if [ -e "$p" ]; then LIST="$LIST $p"; fi
done
if [ -z "$LIST" ]; then echo "device-backup: nothing to pack" >&2; exit 4; fi

# No pathname expansion from here on: exclude patterns such as backup-* must reach tar as written, not be
# expanded against the cron job's working directory. LIST holds only paths checked above.
set -f
EXARGS=""
for e in $EXCLUDES; do
  EXARGS="$EXARGS --exclude=$e"
done

STAMP=$(date -u +%Y%m%dT%H%MZ)
WORK=${TMPDIR:-/tmp}/device-backup.$$
mkdir -p "$WORK"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT INT TERM
NAME="$PROFILE-$STAMP.tar.gz"

set +e
# shellcheck disable=SC2086
tar -czf "$WORK/$NAME" $EXARGS $LIST 2>"$WORK/tar.err"
rc=$?
set -e
# GNU tar exits 1 when a file changed while it was read; the archive is still usable.
if [ $rc -gt 1 ]; then cat "$WORK/tar.err" >&2; exit 5; fi
(cd "$WORK" && sha256sum "$NAME" > "$NAME.sha256")
SIZE=$(wc -c < "$WORK/$NAME")
echo "device-backup: $NAME $SIZE bytes"

if [ "$DRY" = "--dry-run" ]; then echo "device-backup: dry run, not uploaded"; exit 0; fi

SSH="ssh -i $BACKUP_KEY -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10"
send() {
  # Three attempts; a short --timeout so a stalled link fails fast instead of hanging the night.
  n=1
  while :; do
    rsync -a --timeout=30 -e "$SSH" "$1" "$BACKUP_USER@$BACKUP_HOST:$BACKUP_DIR/" && return 0
    [ $n -ge 3 ] && { echo "device-backup: upload failed: $(basename "$1")" >&2; return 1; }
    n=$((n + 1)); sleep 5
  done
}

# BACKUP_PART_KB > 0 splits the archive (the GX link stalls on larger transfers); Omarchy joins the parts
# (tools/omarchy/device-backups.sh) once the checksum file has arrived.
if [ "${BACKUP_PART_KB:-0}" -gt 0 ]; then
  # dd, not split: Venus OS's BusyBox has no split.
  i=0
  while :; do
    part=$(printf '%s/%s.part-%03d' "$WORK" "$NAME" "$i")
    dd if="$WORK/$NAME" of="$part" bs=1024 count="$BACKUP_PART_KB" skip=$((i * BACKUP_PART_KB)) 2>/dev/null
    if [ ! -s "$part" ]; then rm -f "$part"; break; fi
    send "$part"
    rm -f "$part"
    i=$((i + 1))
  done
else
  send "$WORK/$NAME"
fi
# Checksum last: a .sha256 on Omarchy means everything before it arrived.
send "$WORK/$NAME.sha256"
echo "device-backup: uploaded to $BACKUP_DIR"
