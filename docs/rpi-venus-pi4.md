# Venus OS on a Raspberry Pi 4 with a 4 GB microSD card

How the Venus OS test Pi (Raspberry Pi 4 Model B, 2 GB) was set up on 5 Dec 2026, and how to patch the
stock image so it boots from a **4 GB** card. The Pi is a test device. It is not the live Cerbo GX and
runs none of this repo's flows. Scripts: [`tools/rpi-venus/`](../tools/rpi-venus/).

Test Pi: Venus OS Large v3.85, DIR network, Ethernet DHCP `192.168.0.180` (MAC `98:FE:54:48:84:EE`),
Wi-Fi `DIR-X1530-BE98` (MAC `98:FE:54:48:84:F0`, `192.168.0.185`, reserved in the router as `venus-pi4`:
Connections Setup → LAN → Static IP Addresses), VRM portal id
`98fe544884ee`. Remote Console: `http://<pi-ip>/gui-v2`.

## 1. Why the stock image fails on a 4 GB card

The symptom: the Pi boots and answers ping, but every TCP port (80, 22, 1883) is refused. There's no Remote
Console, no SSH and no MQTT. Rebooting doesn't help.

The cause is the first-boot script `/etc/init.d/zzz-resize-sdcard`, which:

1. exits at once if the card already has more than 2 partitions;
2. otherwise runs `parted resizepart 2 33%`, then `mkpart 33%-66%` (p3, second rootfs for A/B updates)
   and `mkpart 66%-100%` (p4, `/data`);
3. runs `mkfs.ext4` on p3 and p4, mounts p4 at `/data` and writes `/data/venus/installer-version`.

`/etc/fstab` mounts `/dev/mmcblk0p4` at `/data`, and almost every Venus service needs `/data`.

On a 3.71 GiB card, 33 % is about 1.22 GiB, which is smaller than the 1.31 GB Large rootfs that p2 already
holds. parted refuses to shrink p2, so p3 and p4 are never created and `/data` is missing. Every service
then fails. A normal image (non-Large) or a card of 8 GB or more does not hit this.

## 2. The fix: partition the image before flashing

Add p3 and p4 to the image yourself, with the same filesystems the script would make. The script then sees
4 partitions and exits, and fstab finds `/data` on p4.

Layout ([`build-prepartitioned-image.sh`](../tools/rpi-venus/build-prepartitioned-image.sh)):

| Part | What | Start | Size |
|---|---|---|---|
| p1 | boot (FAT) | stock | stock |
| p2 | rootfs A (Large, about 1.31 GB) | stock | stock (not resized) |
| p3 | rootfs B, ext4 | end of p2, rounded up to 1 MiB | p2 size, rounded up to 1 MiB |
| p4 | `/data`, ext4 | end of p3 | rest of the card (about 1.1 GB on a 4 GB card; the build requires at least 256 MiB) |

p3 is the same size as p2, so a firmware update can write the next rootfs into it. The image is grown to
the exact card size: if the image is bigger than the card, Etcher refuses it. If it is smaller, the space
at the end is wasted.

### Build (Windows + WSL)

Requirements: WSL (Ubuntu) with `sfdisk`, `losetup`, `mkfs.ext4`; about 4 GB free in WSL.

1. Download the image from `updates.victronenergy.com`: `venus-image-large-raspberrypi4-<date>-v3.85.wic.gz`
   (feed `release`, folder `images/raspberrypi4`). Check the SHA256 against the `.sha256` file.
2. Get the card's exact size in bytes (PowerShell; the card reader must be connected):

   ```powershell
   Get-Disk | Format-Table Number, FriendlyName, BusType, Size
   ```

3. Build (WSL as root; Windows paths are under `/mnt/c/...`):

   ```powershell
   wsl -u root -- bash tools/rpi-venus/build-prepartitioned-image.sh /mnt/c/Users/<you>/Downloads/venus-os-rpi4/venus-image-large-raspberrypi4-<date>-v3.85.wic.gz <card-bytes> /mnt/c/Users/<you>/Downloads/venus-os-rpi4/venus-large-rpi4-v3.85-4gb-prepartitioned.img.gz
   ```

   It prints the layout, the `mke2fs` version and `BUILD-OK`. Scratch space is `/root/venus-build`
   (`WORK=` overrides it). The gzipped output is about 380 MB.

4. Flash the `.img.gz` with balenaEtcher (it reads `.gz` directly). Etcher validates the write.

### First boot and setup

1. Insert the card and connect Ethernet. The first boot takes 1–2 minutes. Find the IP in the router's DHCP
   list (hostname `raspberrypi4`) and open `http://<pi-ip>/gui-v2`.
2. **Superuser and SSH on LAN.** In gui-v2, Superuser needs a 5-second hold gesture. Setting it over MQTT is
   easier:

   ```powershell
   python tools/rpi-venus/venus_mqtt.py <pi-ip> write Settings/System/AccessLevel 2
   python tools/rpi-venus/venus_mqtt.py <pi-ip> write Settings/System/SSHLocal 1
   python tools/rpi-venus/venus_mqtt.py <pi-ip> read
   ```

3. **Root password.** In gui-v2: Settings → General → Root password, typed by the owner. It lives on the
   rootfs and resets on every firmware update.
4. **SSH key.** The key goes on `/data`, so it survives updates. You type the root password once:

   ```powershell
   .\tools\rpi-venus\install-ssh-key.ps1 -VenusHost <pi-ip>
   ```

   The default key is `~/.ssh/id_ed25519_rpi_venus`. Then run `ssh -i ~/.ssh/id_ed25519_rpi_venus root@<pi-ip>`.
5. **Wi-Fi** (optional). You type the Wi-Fi password at a hidden prompt:

   ```powershell
   .\tools\rpi-venus\set-wifi.ps1 -VenusHost <pi-ip> -Ssid <ssid>
   ```

   The script writes a connman provisioning file to `/data/var/lib/connman/<name>.config`. connman
   connects by itself and after every reboot. Reserve the Wi-Fi MAC in the router's DHCP settings so the
   address stays the same.

6. **Tailscale** (optional). The raspberrypi4 v3.85 image has no built-in Tailscale and no opkg package.
   The script installs the official static build on `/data/tailscale` and starts it at boot from
   `/data/rc.local`; both survive firmware updates:

   ```powershell
   Get-Content tools/rpi-venus/install-tailscale.sh -Raw | ssh -i ~/.ssh/id_ed25519_rpi_venus root@<pi-ip> "tr -d '\r' | sh -s -- venus-pi4"
   ```

   Open the printed `login.tailscale.com/a/...` URL, signed in to your own Tailscale account, and approve the device.

### Inspect a card or an image

To see why a card does not boot:

1. Copy the start of the card to a file. This needs an elevated PowerShell, because raw disk reads need admin:

   ```powershell
   .\tools\rpi-venus\read-sd.ps1 -DiskNumber <n> -OutFile C:\temp\sd.img
   ```

2. Mount the copy in WSL and inspect it:

   ```powershell
   wsl -u root -- bash tools/rpi-venus/inspect-image.sh /mnt/c/temp/sd.img
   ```

   It shows the partition table, version, fstab, the resize script and the boot cmdline. If the card failed
   its first boot, the table shows only p1 and p2.
3. Detach when you are done: `inspect-image.sh <image> --umount`.

## 3. Pitfalls (all hit during the setup)

| Problem | What happens | What to do |
|---|---|---|
| `wsl --mount \\.\PHYSICALDRIVEn` | Fails: WSL does not support SD card readers | Copy the card with `read-sd.ps1`, loop-mount the copy |
| Card disk left **Offline** after a failed `wsl --mount` | Etcher: "writer process ended unexpectedly" | Elevated `set-disk-online.ps1 -DiskNumber <n>` |
| `losetup -P` in WSL | No `/dev/loopNpM` partition nodes | Attach each partition with `--offset` / `--sizelimit` (the build scripts do) |
| `losetup -D` | Also tries to detach Docker Desktop's loops | Detach only your own loop devices |
| `wsl.exe -- bash -c "... $VAR ..."` | Arguments are re-parsed, `$VAR` expands on the wrong side | Put the commands in a script file and run that |
| `mkfs.ext4` much newer than Venus | Possible ext4 features the Venus kernel / e2fsck can't handle | Venus v3.85 ships e2fsprogs 1.47.0; Ubuntu 24.04 also has 1.47.0. The build prints the host version |
| `ssh-keygen -N '""'` in PowerShell 7 | The key gets the literal passphrase `""`; BatchMode logins fail | `-N ''` in PS 7; `install-ssh-key.ps1` uses a form that works in 5.1 and 7 |
| `connmanctl connect <service>` after writing the provisioning file | `Method "Connect" ... doesn't exist` | Harmless race: connman already connected from the file. Check with `connmanctl services` (`*AR` = ready) |
| Wi-Fi address does not answer while the cable is plugged in | Same subnet on eth0 and wlan0: replies leave via eth0 | Test the Wi-Fi address with the cable unplugged |
| SSH to a new address (e.g. the Wi-Fi one): "REMOTE HOST IDENTIFICATION HAS CHANGED" | `known_hosts` has a stale key from a device that had that address before | Check with `ssh-keygen -l -F <old-pi-ip>` that the fingerprint in the warning is the Pi's, then `ssh-keygen -R <new-ip>` |
| MQTT on port 1883 | Closed by default | Use the websocket `ws://<pi-ip>/websocket-mqtt` (`venus_mqtt.py`) |
| SmartSolar Instant Readout over the Pi's onboard Bluetooth | `dbus-ble-sensors` 0.35 opens `hci0` but receives no adverts (the chip does see them; checked on 2.4 and 5 GHz Wi-Fi). Key and enable setting in `Settings/Devices/victron_<mac>` alone do not help | Open. Use a VE.Direct USB cable, or try a USB Bluetooth dongle |
| BusyBox tools on Venus | `head -1` is rejected | `head -n1` |

## 4. Files

| File | What |
|---|---|
| [`build-prepartitioned-image.sh`](../tools/rpi-venus/build-prepartitioned-image.sh) | Builds the pre-partitioned image (WSL, root) |
| [`inspect-image.sh`](../tools/rpi-venus/inspect-image.sh) | Mounts an image / card copy read-only and prints what matters (WSL, root) |
| [`read-sd.ps1`](../tools/rpi-venus/read-sd.ps1) | Raw copy of a card to a file (elevated PowerShell) |
| [`set-disk-online.ps1`](../tools/rpi-venus/set-disk-online.ps1) | Brings the card back online after a failed `wsl --mount` (elevated) |
| [`venus_mqtt.py`](../tools/rpi-venus/venus_mqtt.py) | Reads / writes Venus settings over MQTT-over-websocket (stdlib Python) |
| [`install-ssh-key.ps1`](../tools/rpi-venus/install-ssh-key.ps1) | Creates and installs the root SSH key on `/data` |
| [`set-wifi.ps1`](../tools/rpi-venus/set-wifi.ps1) | Persistent Wi-Fi via a connman provisioning file |
| [`install-tailscale.sh`](../tools/rpi-venus/install-tailscale.sh) | Tailscale on `/data`, started at boot (runs on the device) |
