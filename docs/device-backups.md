# Device backups: every device → Omarchy → Google Drive (encrypted)

Set up 9 Dec 2026. Each device packs its own configuration into one `tar.gz` every night and pushes it to Omarchy.
Omarchy's existing restic job (`homecloud-gdrive-backup.timer`, ~03:30, from the homecloud-config project)
encrypts `~/gx-backups` and uploads it to Google Drive, so every archive below reaches Google encrypted.
Addresses, keys and passwords are not in this repo (the `secret-files` CI check blocks private hosts); they are
in each device's private env file and the owner's notes.

## What is backed up

| Device | When | What | Not included | Script / schedule |
|---|---|---|---|---|
| Cerbo GX (live) | 02:40 | `.node-red` (flows, credentials, settings, context), `grid-control-config`, `tools`, `/data/conf`, `rc.local`, `rcS.local`, root and nodered `.ssh` | `node_modules`, `.node-red/backup-*`, `grid-control-backups` (F7 offloads those) | `/data/device-backup/device-backup.sh gx`, `/etc/cron.d/device-backup` (recreated by `/data/rc.local`) |
| Venus test Pi 4 | 02:45 | `/data/conf`, `rc.local`, `/data/home`, Tailscale state and start script | Tailscale binaries | `/data/device-backup/device-backup.sh venus-pi`, same cron pattern |
| Pi Zero 2 | 02:50 | `/etc` (includes Pi-hole), `/home/pi`, root cron | `.cache`, `.venv` | `/usr/local/sbin/device-backup.sh zero2`, `/etc/cron.d/device-backup` |
| camera-ai (runs on Omarchy) | 03:10 | `~/camera-ai/config`, `snapshots`, `DEPLOYED` | `events/` (clips, ~300 MB) | `device-backups.timer` on Omarchy |
| PC | 02:30 | Claude memory notes, global `CLAUDE.md` and skills, `C:\learn\home-network`, all of `~/.ssh` (private keys included; the archive is 0600 on Omarchy and leaves it only inside the encrypted restic repository), and every uncommitted (modified or untracked, not ignored) file of every checkout and worktree under `C:\learn`, with `uncommitted/INDEX.tsv` | private SSH keys, git-ignored files | `tools/backup/pc-backup.ps1` (installed copy `~\bin\pc-backup.ps1`), scheduled task `device-backup-pc` |

On Omarchy: `~/gx-backups/devices/<device>/<device>-<UTC stamp>.tar.gz` plus `.sha256`. `device-backups.sh`
(03:10) verifies every checksum (bad pairs go to `devices/bad/`), joins the GX's parts and keeps the newest 7 per
device. restic keeps the 2 newest complete snapshots on Google Drive.

## How the push is locked down

- Pis: each has its own key (`/data/device-backup/id_backup`, `/var/lib/device-backup/id_backup`). On Omarchy
  its `authorized_keys` line is `restrict,command="/usr/bin/rrsync -wo /home/user1/gx-backups/devices/<device>"`:
  write into its own folder only, no shell, no reading back.
- GX: reuses the F7 key (`docs/gx-omarchy-backup.md`), jailed to `~/gx-backups`. The cron job uses a root-only
  0600 copy at `/data/device-backup/id_gxbackup`; the original stays 0640 so Node-RED (F7) can read it. Its
  archives land at the top of `~/gx-backups` and Omarchy moves them into `devices/gx`.
- PC: uses its normal Omarchy login key with `scp` (it already has full access).
- Every device checks Omarchy's host key strictly (`SHA256:ljKO…I9A`, see `docs/gx-omarchy-backup.md`).

## Device env file (private, never in the repo)

`/data/conf/device-backup.env` (Venus OS) or `/etc/device-backup.env` (Pi OS), mode 600:

```sh
BACKUP_HOST=<omarchy address>
BACKUP_USER=user1
BACKUP_KEY=<private key path>
BACKUP_DIR=.              # the key's jail is the target folder
BACKUP_PART_KB=128        # GX only: send in 128 KiB parts
```

PC: `~/.config/device-backup.json` `{ "host": "...", "user": "user1", "key": "C:/Users/<you>/.ssh/<key>" }`.

## Private data (not in the repo)

Facts and files that must not be in Git (device addresses, MACs, serials, keys, the `.secrets` folder, worker briefs
with private details) live on Omarchy, not in this repository.

**Where:** `~/gx-backups/devices/pc/private/<UTC stamp>/` on Omarchy (folder mode 700, files 600). Each stamp folder
has a `SHA256SUMS` file. It is under `~/gx-backups`, so the nightly restic job copies it, encrypted, to Google Drive
(once the restic permission problem above is fixed).

**Store** (from the PC, PowerShell; host, user and key come from `~/.config/device-backup.json`):

```powershell
$c = Get-Content "$HOME\.config\device-backup.json" | ConvertFrom-Json
$st = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$dst = "~/gx-backups/devices/pc/private/$st"
ssh -i $c.key "$($c.user)@$($c.host)" "mkdir -p $dst && chmod 700 $dst"
scp -i $c.key <files> "$($c.user)@$($c.host):$dst/"
# a folder: tar -czf secrets.tar.gz -C C:\learn\victron .secrets, then scp the archive
ssh -i $c.key "$($c.user)@$($c.host)" "cd $dst && chmod 600 * && sha256sum * > SHA256SUMS"
```

Name files `<worktree or source>__<file>` so the origin is clear. Never copy private data into the repo, an issue
or a PR; refer to it as "on file" instead.

**Read:**

```powershell
ssh -i $c.key "$($c.user)@$($c.host)" "ls -l ~/gx-backups/devices/pc/private/"
ssh -i $c.key "$($c.user)@$($c.host)" "cat ~/gx-backups/devices/pc/private/<stamp>/<file>"
scp -i $c.key "$($c.user)@$($c.host):~/gx-backups/devices/pc/private/<stamp>/victron-secrets.tar.gz" .
tar -xzf victron-secrets.tar.gz   # restores .secrets/ in the current folder
```

Check integrity with `sha256sum -c SHA256SUMS` in the stamp folder. From Google Drive, use the restic restore below.
## Known problems found while setting this up

- **GX → Omarchy over the home Wi-Fi drops packets above ~900 bytes** (ping `-s 800` passes, `-s 1000` fails; the
  Venus Pi on the same Wi-Fi is fine). rsync stalls for anything bigger than a few bytes. The GX therefore uses
  Omarchy's **Tailscale** address and 128 KiB parts with three attempts each. F7's `OFFLOAD_HOST` very likely has
  the same problem if it points at the LAN address.
- `rrsync -wo` on the GX key times out when the target is a subfolder of its jail; write to `./`.
- A stalled upload leaves an `rrsync` process on Omarchy that blocks the next one ("Another instance of rrsync
  is already accessing this directory"). Kill it by PID (`pgrep -u user1 -f 'rrsync -wo'`). Never `pkill -f`
  with a pattern that also appears in your own SSH command line: it kills your own session.
- Omarchy's restic job has never completed: it cannot read `~/homecloud-data/nextcloud/data` (owner `http`,
  mode 700), so every run ends "FAILED … left incomplete; removed on next run" and nothing stays on Google Drive.
  Fix needs sudo on Omarchy (owner), for example `sudo setfacl -R -m u:user1:rX -m d:u:user1:rX
  ~user1/homecloud-data/nextcloud/data`, then `systemctl --user start homecloud-gdrive-backup.service` and check
  `~/gdrive-backup.log` ends with `OK backup-… complete`.

## Restore

1. On Omarchy: `restic -r rclone:omarchy:omarchy-backups/<backup-…> restore latest --target /tmp/r
   --include /home/user1/gx-backups/devices` (password file in `~/.config/homecloud/gdrive.env`), or take the
   archive straight from `~/gx-backups/devices/<device>/` while it is still there.
2. `sha256sum -c <archive>.sha256`, then `tar -xzf` into a scratch folder and copy back only what you need.
   GX: stop Node-RED before replacing `.node-red` files; never restore over a newer `flows.json` without a deploy
   review.

## Handoff (9 Dec 2026)

Done and verified on the devices:
- Omarchy: `~/gx-backups/devices/{gx,venus-pi,zero2,camera,pc}`, `~/.local/bin/device-backups.sh`,
  `device-backups.{service,timer}` enabled (03:10). Two new restricted lines in `~/.ssh/authorized_keys`
  (`device-backup-venus-pi`, `device-backup-zero2`); previous file kept as `authorized_keys.bak-20261209`.
- Venus Pi and Pi Zero 2: key, env file, cron and a first archive on Omarchy.
- GX: script, env file (Tailscale address, 128 KiB parts), cron via `rc.local`, Omarchy host key for both
  addresses in root's `known_hosts`.
- PC: config file and a first archive (3 MB, 18 checkouts with uncommitted files).

Open (owner):
1. Fix the restic permission problem above, otherwise nothing reaches Google Drive.
2. Register the PC task from an elevated PowerShell (Windows refused it for the session):
   `Register-ScheduledTask -TaskName device-backup-pc -Trigger (New-ScheduledTaskTrigger -Daily -At 02:30)
   -Action (New-ScheduledTaskAction -Execute pwsh -Argument '-NoProfile -WindowStyle Hidden -File
   "%USERPROFILE%\bin\pc-backup.ps1"') -Settings (New-ScheduledTaskSettingsSet -StartWhenAvailable)`
3. ~~Private SSH keys in the PC archive~~: included (owner, 2026-12-12).
4. Check F7's `OFFLOAD_HOST`: switch it to Omarchy's Tailscale address if months stall (see above).
5. Tomorrow morning: `journalctl --user -u device-backups.service --since today` on Omarchy should list a new
   archive for all five devices.
