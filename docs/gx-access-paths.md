# Reaching the GX from the owner's PC: access paths and the company VPN

Written 3 Dec 2026. How Claude, the owner and tools such as `tools/gx/perf-baseline.js`, `tools/test-gx/compare-live.js`
and `scripts/gx-reach.ps1` reach the live Cerbo GX, and what to do when a company VPN is running.

Addresses are not written here, because the `secret-files` CI check blocks private hosts. The real values are in the
owner's `C:\learn\home-network\NETWORK.md` and Claude's memory note `gx-access-and-tuya-devices`. The placeholders
below map to them.

## Network layout

| Network | Subnet | Router | GX interface | Placeholder |
|---|---|---|---|---|
| Main LAN (Telia router) | `<main-lan>/24` | Telia router | `eth0` (cable) | `<gx-main-lan-ip>` |
| DIR LAN (D-Link DIR-X1530; the Telia router is a client of it) | `<dir-lan>/24` | DIR | `wifi0` (Wi-Fi) | `<gx-dir-ip>` |
| Tailscale | 100.64.0.0/10 | n/a | tailscale (`einstein`) | `<gx-tailscale-ip>` |

- The GX is on **both** home networks at once (cable on the Telia LAN, Wi-Fi on the DIR LAN). No routing or port
  forwarding between the two routers is needed to reach it from either one.
- The owner's PC is normally on the DIR Wi-Fi.
- Tuya devices are on the main (Telia) LAN. The GX reaches them over `eth0`.

## Which address to use

| Where the PC is | Company VPN | Use |
|---|---|---|
| Home, on DIR Wi-Fi | off | `root@<gx-dir-ip>` |
| Home, on DIR Wi-Fi | on | Varies. Worked 3 Dec morning; by 3 Dec afternoon the GlobalProtect adapter routed the DIR subnet too and SSH failed. Disconnect the VPN for long runs. |
| Home, on the Telia LAN | off or on | `root@<gx-main-lan-ip>` |
| Away from home | off | `root@<gx-tailscale-ip>` (Tailscale) |
| Away from home | on | Not reachable. The company VPN routes the Tailscale range, so SSH times out. Pause the VPN, or ask IT to exclude `100.64.0.0/10` from the tunnel (split tunnel). |

The same key is used for every path: `~/.ssh/id_ed25519_cerbo`.

Example (perf sampler, at home):

```powershell
$env:GX_SSH_HOST='root@<gx-dir-ip>'; $env:GX_SSH_KEY_PATH="$HOME\.ssh\id_ed25519_cerbo"; node .\tools\gx\perf-baseline.js --minutes 15 > gx-perf-baseline.json
```

## Diagnosing "Connection timed out"

1. See which interface Windows uses:
   `Find-NetRoute -RemoteIPAddress <gx-ip> | Select-Object -First 1 InterfaceAlias`.
   A company VPN adapter instead of `Tailscale` / `Wi-Fi` means the VPN is taking the traffic.
2. Test the port: `Test-NetConnection <gx-ip> -Port 22`.
3. Run `.\scripts\gx-reach.ps1 -Hosts root@<gx-tailscale-ip>,root@<gx-dir-ip> -KeyPath "$HOME\.ssh\id_ed25519_cerbo"`.
   It prints `Use: $env:GX_SSH_HOST='…'` for the first host that works.

Seen so far:
- 2 Dec: on the company VPN, Tailscale timed out and DIR worked.
- 2 Dec: after disconnecting the VPN, both worked.
- 3 Dec: the VPN was on again, Tailscale timed out, and DIR worked.
- 3 Dec afternoon: GlobalProtect (`PANGP Virtual Ethernet Adapter`) took the route to the DIR address too; SSH reset, then unreachable. Away from home (driving, no internet) nothing can reach the GX.

## Decided against: router port forwarding

The owner asked on 3 Dec about forwarding the GX through the Telia / DIR routers.

- **Internet port forward:** rejected. It would expose `root` SSH on the device that controls the battery, the grid
  limit and the heat pump to internet scanners.
- **Forwarding between the two home LANs:** not needed, because the GX already has an address on both.

For access from anywhere, keep using Tailscale (with the VPN paused or split-tunnelled), or a GitHub Actions runner,
which already reaches the GX over Tailscale with its own restricted key for deploys. A manual "measure GX" workflow
could run the NR1 sampler the same way.

## Maintenance

- **GX address changed:** after a router reset or a DHCP change, the DIR address can move. Reserve it in the DIR
  (Connections Setup → LAN → Static IP Addresses), then update `NETWORK.md` and Claude's memory note.
- **New company VPN profile:** re-test Tailscale with step 1 above.
- **GX moved to cable-only or Wi-Fi-only:** update the layout table. If the GX leaves the DIR network, the PC needs
  the Telia LAN or Tailscale to reach it.
