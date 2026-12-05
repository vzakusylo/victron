#!/bin/bash
# Build a Venus OS Raspberry Pi image that is already partitioned for a small microSD card.
#
# Why: on first boot Venus OS runs /etc/init.d/zzz-resize-sdcard. It resizes p2 (rootfs) to 33 % of
# the card, then creates p3 (second rootfs, 33-66 %) and p4 (/data, 66-100 %). On a 4 GB card 33 % is
# smaller than the Large rootfs (1.31 GB), parted refuses to shrink p2, p3/p4 are never created,
# /data is missing and every Venus service fails (ping works, every TCP port is refused).
# The script exits early when the card already has more than two partitions, so this build adds
# p3 and p4 itself. See docs/rpi-venus-pi4.md.
#
# Usage (WSL, as root):
#   build-prepartitioned-image.sh <venus-image.wic.gz> <card-bytes> <output.img[.gz]>
# <card-bytes>: exact size of the target card, e.g. from PowerShell: (Get-Disk -Number 1).Size
# Output ending in .gz is gzip-compressed (Etcher reads it directly).
set -euo pipefail

if [ $# -ne 3 ]; then
  sed -n '2,15p' "$0"; exit 2
fi
SRC=$1
CARD_BYTES=$2
OUT=$3
WORK=${WORK:-/root/venus-build}
MIN_DATA_MB=${MIN_DATA_MB:-256}
ALIGN=2048   # sectors (1 MiB)

[ "$(id -u)" -eq 0 ] || { echo "run as root (wsl -u root)"; exit 1; }
[ -f "$SRC" ] || { echo "missing image: $SRC"; exit 1; }
for t in sfdisk mkfs.ext4 losetup gunzip gzip truncate; do
  command -v "$t" >/dev/null || { echo "missing tool: $t"; exit 1; }
done
echo "host $(mke2fs -V 2>&1 | head -n1) (Venus OS v3.85 ships e2fsprogs 1.47.0; a much newer mke2fs may add features Venus cannot read)"

CARD_SECT=$((CARD_BYTES / 512))
mkdir -p "$WORK"
IMG="$WORK/prepartitioned.img"

echo "[1] unpack $SRC"
gunzip -c "$SRC" > "$IMG"

parts=$(sfdisk -d "$IMG" | grep -c "^$IMG[0-9]* :")
[ "$parts" -eq 2 ] || { echo "expected 2 partitions in the stock image, found $parts"; exit 1; }
read -r P2_START P2_SIZE < <(sfdisk -d "$IMG" | grep "^${IMG}2 :" \
  | sed -E 's/.*start= *([0-9]+), size= *([0-9]+).*/\1 \2/')

round_up() { echo $(( ($1 + ALIGN - 1) / ALIGN * ALIGN )); }
P3_START=$(round_up $((P2_START + P2_SIZE)))
P3_SIZE=$(round_up "$P2_SIZE")
P4_START=$((P3_START + P3_SIZE))
P4_SIZE=$((CARD_SECT - P4_START))
if [ $((P4_SIZE * 512 / 1048576)) -lt "$MIN_DATA_MB" ]; then
  echo "card too small: /data would be $((P4_SIZE * 512 / 1048576)) MiB (minimum $MIN_DATA_MB MiB)"; exit 1
fi
echo "    p2 rootfs A  start $P2_START size $P2_SIZE"
echo "    p3 rootfs B  start $P3_START size $P3_SIZE"
echo "    p4 /data     start $P4_START size $P4_SIZE ($((P4_SIZE * 512 / 1048576)) MiB)"

echo "[2] grow the image to the card size"
truncate -s "$CARD_BYTES" "$IMG"

echo "[3] add p3 and p4"
printf '%s,%s,83\n%s,%s,83\n' "$P3_START" "$P3_SIZE" "$P4_START" "$P4_SIZE" \
  | sfdisk --no-reread --append "$IMG" >/dev/null
sfdisk -l "$IMG" | grep "^$IMG"

# losetup -P does not create partition nodes in WSL, so attach each partition by offset.
attach() { losetup ${3:-} -f --show --offset $(($1 * 512)) --sizelimit $(($2 * 512)) "$IMG"; }
L2=$(attach "$P2_START" "$P2_SIZE" -r)
L3=$(attach "$P3_START" "$P3_SIZE")
L4=$(attach "$P4_START" "$P4_SIZE")
cleanup() {
  umount /mnt/venus-build-data 2>/dev/null || true
  umount /mnt/venus-build-root 2>/dev/null || true
  losetup -d "$L2" "$L3" "$L4" 2>/dev/null || true
}
trap cleanup EXIT

echo "[4] format p3 and p4 (ext4, what zzz-resize-sdcard would run)"
mkfs.ext4 -q -F "$L3"
mkfs.ext4 -q -F "$L4"

echo "[5] seed /data/venus/installer-version (the resize script does this too)"
mkdir -p /mnt/venus-build-data /mnt/venus-build-root
mount "$L4" /mnt/venus-build-data
mount -o ro,noload "$L2" /mnt/venus-build-root
mkdir -p /mnt/venus-build-data/venus
cp /mnt/venus-build-root/opt/victronenergy/version /mnt/venus-build-data/venus/installer-version
head -n1 /mnt/venus-build-data/venus/installer-version
cleanup
trap - EXIT

echo "[6] write $OUT"
case "$OUT" in
  *.gz) gzip -1 -c "$IMG" > "$OUT"; rm -f "$IMG" ;;
  *) mv "$IMG" "$OUT" ;;
esac
ls -la "$OUT"
echo BUILD-OK
