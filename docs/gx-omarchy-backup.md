# GX → Omarchy backup target (F7-MONTH-OFFLOAD): setup and maintenance

Set up 2 Dec 2026. This is the off-GX copy of the oldest full month of data. Delete it on the GX only after the owner
confirms by mail. Addresses are not written here, because the `secret-files` CI check blocks private hosts. They are
in the owner's notes and Claude's memory note `gx-access-and-tuya-devices`.

## What was set up

| Where | What |
|---|---|
| GX | Key pair `/data/home/root/.ssh/id_ed25519_gxbackup` (+ `.pub`), ed25519, no passphrase, comment `gx-backup`. It is under `/data`, which should survive firmware updates (not yet verified). Created by the owner. |
| GX | `known_hosts` has Omarchy's ED25519 host key, fingerprint `SHA256:ljKOzsZrx7RrFbiLzqKa9UJ+Ydk6mQ/4RLm/2oSqI9A`, added on first connect. Check it against `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on Omarchy. |
| GX | `rsync` is available (`/usr/bin/rsync`). |
| Omarchy | User `user1`. Destination folder `/home/user1/gx-backups`. |
| Omarchy | `~user1/.ssh/authorized_keys` has the GX key, restricted: rsync into `gx-backups` only. No shell, no reading files back, no port forwarding. The previous `authorized_keys` was backed up next to it. Set up by the Omarchy session. |

Test (passed 2 Dec): run on the GX

```
echo test > /tmp/gx-test.txt && rsync -a -e "ssh -i /data/home/root/.ssh/id_ed25519_gxbackup -o IdentitiesOnly=yes" /tmp/gx-test.txt user1@<omarchy-lan-ip>:./ && echo OK
```

`./` on the Omarchy side means `/home/user1/gx-backups`; the restriction maps it there.

## How F7 uses it

- Transfers use 1 MiB parts, with up to three attempts per part, followed by `SHA256SUMS` and then `MANIFEST`. The GX uses `rsync` over SSH with strict host-key checking, a 10-second connection timeout, and a 60-second rsync inactivity timeout. A run is bounded to about nine minutes; retry the same unchanged backup to resume. Private staging under `grid-control-backups/.offload-parts` is removed only after the upload completes.
- Staging requires free space for the remaining parts, metadata, and a 16 MiB reserve. Deleting a full backup also removes its local parts. Starting an upload sweeps other staging folders unused for seven days.
- Use **Send to Omarchy** next to a full backup to upload it without mailing it or deleting it on the GX. The page shows the current part and the upload result, not the receiver's join result.
- Set `OFFLOAD_HOST` to the Omarchy DNS name or IPv4 address and `OFFLOAD_CONFIRM_URL` to the full Backup manager dashboard URL, including its tab fragment. Neither value belongs in the repo. The target user is `user1`.
- Node-RED runs as `nodered`. The owner must provision restricted access to the identity at the path above and verify that the `nodered` account can read it and has the verified Omarchy host key in its own known-hosts file. The root smoke test above does not verify this.
- Use **Deliver oldest closed month** on the Backup manager page. Delivery sends the complete archive to the configured alert recipient and Omarchy; oversized mail fails without deleting anything. The separate confirmation mail opens the page, where an explicit confirmation is required within seven days. The receipt and audit log are private files under `grid-control-backups/.month-offload`. A leftover `active` marker after an interrupted process fails closed; only remove it after verifying the process has stopped.
- A confirmed removal consumes the receipt before deleting anything. If removal fails partway through, the old link cannot be reused. Both delivered copies still contain the original month. Check `audit.log` for the failure, fix its cause, and offload the remaining files again.
- Because the key cannot read back, proof on the GX means only that every part and both metadata files uploaded with rsync exit 0. Before following the confirmation mail to delete a month, check on Omarchy that the final `gx-month-*.tar.gz` exists, that its SHA-256 matches the mail, and that there is no corresponding `JOIN-FAILED` marker.

## Install the joiner on Omarchy

From the repository on Omarchy, run these commands **as `user1`**, not on the GX:

```sh
install -d -m 700 ~/.local/bin ~/.config/systemd/user ~/gx-backups
install -m 700 tools/omarchy/join-gx-parts.sh ~/.local/bin/
install -m 644 tools/omarchy/join-gx-parts.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now join-gx-parts.timer
systemctl --user list-timers join-gx-parts.timer
```

For unattended transfers when `user1` is logged out, an Omarchy administrator should enable the user manager
with `sudo loginctl enable-linger user1`. The timer checks each minute. It verifies all part sizes and SHA-256
checksums, assembles a private temporary file, verifies its size and whole-file SHA-256, then publishes it without
overwriting an existing different archive. Only then does it remove `parts-<name>.<sha256>`. On failure the
staging folder and `JOIN-FAILED` marker remain; inspect them and `journalctl --user -u join-gx-parts.service`.
After correcting the issue, run `systemctl --user start join-gx-parts.service` to retry immediately.

If parts were lost or corrupted on Omarchy, do not approve F7 deletion. To restart from scratch, ensure no
transfer or join is active, move the failed receiver folder aside, and remove only the corresponding `.sent`
file in the GX's private staging folder if it still exists. Then resend the same full backup or rerun F7.

## Maintenance

| Situation | Action |
|---|---|
| Omarchy reinstalled / host key changed | rsync fails with "host key verification failed". Check the new fingerprint on Omarchy, then on the GX run `ssh-keygen -R <omarchy-lan-ip>` and connect once to accept the new key. |
| Omarchy IP changed | Update the host in the Node-RED setting / env (and in Claude's memory note). Re-accept the host key. |
| GX firmware update or new Cerbo | Check that `/data/home/root/.ssh/id_ed25519_gxbackup` still exists. If not, make a new key, add the new `.pub` on Omarchy with the same restriction, and remove the old line. |
| Rotate the key | Make a new key on the GX, add it on Omarchy (restricted), test, then remove the old line from Omarchy's `authorized_keys` and delete the old key files on the GX. |
| Revoke (GX lost or sold) | Remove the `gx-backup` line from Omarchy's `authorized_keys`. |
| `gx-backups` disk full | rsync fails with "No space left on device". Prune old months on Omarchy; the GX keeps its copy until the transfer succeeds. |
| Test the link | Run the test command above, then delete `gx-test.txt` on Omarchy. |
| Firewall | Omarchy must accept port 22 from the GX on the LAN. A connection timeout usually means it is blocked. |

Never put the private key, the IPs or `authorized_keys` contents in the repo.
