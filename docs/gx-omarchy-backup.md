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

- Transfer: `rsync -a -e "ssh -i /data/home/root/.ssh/id_ed25519_gxbackup -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10" <month archive> user1@<host>:./`
- Set `OFFLOAD_HOST` to the Omarchy DNS name or IPv4 address and `OFFLOAD_CONFIRM_URL` to the full Backup manager dashboard URL, including its tab fragment. Neither value belongs in the repo. The target user is `user1`.
- Node-RED runs as `nodered`. The owner must provision restricted access to the identity at the path above and verify that the `nodered` account can read it and has the verified Omarchy host key in its own known-hosts file. The root smoke test above does not verify this.
- Use **Deliver oldest closed month** on the Backup manager page. Delivery sends the complete archive to the configured alert recipient and Omarchy; oversized mail fails without deleting anything. The separate confirmation mail opens the page, where an explicit confirmation is required within seven days. The receipt and audit log are private files under `grid-control-backups/.month-offload`. A leftover `active` marker after an interrupted process fails closed; only remove it after verifying the process has stopped.
- A confirmed removal consumes the receipt before deleting anything. If removal fails partway through, the old link cannot be reused. Both delivered copies still contain the original month. Check `audit.log` for the failure, fix its cause, and offload the remaining files again.
- Because the key cannot read back, `rsync` exit 0 plus the size or checksum the GX computes are the proof of delivery.
  Only after that, and after the owner's mail confirmation, may the month be deleted on the GX.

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
