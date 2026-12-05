#!/bin/sh
# Install Tailscale on a Venus OS device that has no built-in Tailscale (e.g. raspberrypi4 v3.85).
# Runs ON the device (BusyBox sh). Everything lives on /data, so it survives firmware updates:
#   /data/tailscale/{tailscale,tailscaled}   official static build from pkgs.tailscale.com
#   /data/tailscale/state                    node key / login state
#   /data/rc.local                           starts tailscaled at boot (Venus runs it if present)
# Usage from Windows:
#   Get-Content tools/rpi-venus/install-tailscale.sh -Raw | ssh -i <key> root@<pi-ip> "tr -d '\r' | sh -s -- <hostname>"
# Then open the login URL it prints and approve the device in the Tailscale admin console.
set -eu
HOSTNAME_TS=${1:-venus-pi4}
DIR=/data/tailscale

case "$(uname -m)" in
  armv7l|armv6l) ARCH=arm ;;
  aarch64) ARCH=arm64 ;;
  *) echo "unsupported arch $(uname -m)"; exit 1 ;;
esac

VER=$(wget -qO- "https://pkgs.tailscale.com/stable/?mode=json" | sed -n 's/.*"TarballsVersion": *"\([0-9.]*\)".*/\1/p')
[ -n "$VER" ] || { echo "could not read the latest Tailscale version"; exit 1; }
echo "Tailscale $VER ($ARCH)"

mkdir -p "$DIR/state"
cd /tmp
wget -qO ts.tgz "https://pkgs.tailscale.com/stable/tailscale_${VER}_${ARCH}.tgz"
tar xzf ts.tgz
cp "tailscale_${VER}_${ARCH}/tailscale" "tailscale_${VER}_${ARCH}/tailscaled" "$DIR/"
rm -rf ts.tgz "tailscale_${VER}_${ARCH}"

# Kernel TUN if available, else userspace networking (inbound SSH/HTTP to the device still works).
cat > "$DIR/start.sh" <<EOF
#!/bin/sh
TUN=tailscale0
[ -c /dev/net/tun ] || TUN=userspace-networking
pidof tailscaled >/dev/null && exit 0
nohup $DIR/tailscaled --statedir=$DIR/state --socket=/var/run/tailscale/tailscaled.sock --tun=\$TUN \\
  >/var/log/tailscaled.log 2>&1 &
EOF
chmod +x "$DIR/start.sh"
mkdir -p /var/run/tailscale

if ! grep -q "$DIR/start.sh" /data/rc.local 2>/dev/null; then
  [ -f /data/rc.local ] || echo '#!/bin/sh' > /data/rc.local
  echo "$DIR/start.sh" >> /data/rc.local
  chmod +x /data/rc.local
fi

"$DIR/start.sh"
sleep 3
"$DIR/tailscale" --socket=/var/run/tailscale/tailscaled.sock up --hostname="$HOSTNAME_TS" --timeout=15s 2>&1 || true
"$DIR/tailscale" --socket=/var/run/tailscale/tailscaled.sock status 2>&1 | head -n5 || true
