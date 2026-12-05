#!/bin/bash
# Inspect a Venus OS Raspberry Pi image or microSD copy read-only (WSL, as root).
#
# Usage:
#   inspect-image.sh <image>            mount p1 (boot) and p2 (rootfs) read-only and print what matters
#   inspect-image.sh <image> --umount   unmount and detach again
# Prints: partition table, Venus version, fstab (where /data must live), the first-boot resize script,
# and the boot cmdline. A card that failed its first boot shows only p1 and p2.
# Make a card copy first with read-sd.ps1 (wsl --mount does not support SD card readers).
set -euo pipefail
IMG=${1:?usage: inspect-image.sh <image> [--umount]}
BOOT=/mnt/venus-inspect-boot
ROOT=/mnt/venus-inspect-root

detach() {
  umount "$BOOT" 2>/dev/null || true
  umount "$ROOT" 2>/dev/null || true
  for l in $(losetup -a | grep -F "($(readlink -f "$IMG"))" | cut -d: -f1); do losetup -d "$l"; done
}
if [ "${2:-}" = "--umount" ]; then detach; echo detached; exit 0; fi
[ "$(id -u)" -eq 0 ] || { echo "run as root (wsl -u root)"; exit 1; }

part() {  # prints "start size" of partition N
  sfdisk -d "$IMG" | grep "^${IMG}$1 :" | sed -E 's/.*start= *([0-9]+), size= *([0-9]+).*/\1 \2/'
}
echo "=== partition table"
sfdisk -l "$IMG" | grep -E "^$IMG|^Disk $IMG"

detach
mkdir -p "$BOOT" "$ROOT"
read -r S1 N1 < <(part 1)
read -r S2 N2 < <(part 2)
mount -o ro,offset=$((S1 * 512)),sizelimit=$((N1 * 512)) "$IMG" "$BOOT"
mount -o ro,noload,offset=$((S2 * 512)),sizelimit=$((N2 * 512)) "$IMG" "$ROOT"

echo "=== Venus version";            cat "$ROOT/opt/victronenergy/version"
echo "=== /etc/fstab";                cat "$ROOT/etc/fstab"
echo "=== zzz-resize-sdcard";         cat "$ROOT/etc/init.d/zzz-resize-sdcard"
echo "=== rootfs ext4 features";      dumpe2fs -h "$(losetup -a | grep -F "($(readlink -f "$IMG"))" | tail -n1 | cut -d: -f1)" 2>/dev/null | grep -i features || true
echo "=== boot cmdline.txt";          cat "$BOOT/cmdline.txt"
echo "=== boot partition files";      ls "$BOOT"
echo
echo "Mounted read-only at $BOOT and $ROOT. Detach with: inspect-image.sh $IMG --umount"
