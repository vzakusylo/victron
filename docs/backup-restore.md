[Home](../README.md) · [Overview](overview.md) · [Control logic](control-logic.md) · [Tariffs](tariffs-norway.md) · [Dashboard](dashboard.md) · [Device & driver](device-driver.md) · **Backup** · [Agent (MCP)](agent-mcp.md) · [Development](development.md) · [Limitations](limitations.md)

# Backup & restore

> One-file backup of history and setup, restore on a new GX

The `Backup` tab creates one `.tar.gz` with everything unique to this GX device, so the full history and all setup can be restored on the same or a new device.

For the separate encrypted GitHub Secrets copies of 11 Victron private files,
manual GX-to-GitHub synchronization and deployment of file-backed credentials
from GitHub Secrets, see
[Victron secret file instructions](../scripts/SECRETS.md).
Those copies do not replace this full-device backup or restore the flow,
history, palette modules and drivers.

Included when present (`node_modules`, `.npm`, `.cache` and `/data/apps/overlay-fs` are excluded — the latter is Venus OS's own root-filesystem overlay; drivers recreate their overlays with `enable.sh`):

- `/data/home/nodered/grid-control-logs` — energy history (monthly CSV + legacy daily logs) and notification logs
- `/data/home/nodered/grid-control-config` — HV settings, controller constants, dashboard state, backup manifest
- `/data/home/nodered/tools` — tool scripts run on the GX (d#181): the sensor and mail tools of the exec nodes, `victron-secrets.js` that `settings-user.js` loads at start (without it a restored Node-RED cannot read its file secrets), and the deploy / check scripts in `tools/gx/` once a deploy has placed them there ([Deploying to the Cerbo GX](gx-deploy.md))
- `/data/home/nodered/.node-red/*` — Node-RED flows, credentials (+ `.config.runtime.json` with the credential secret), settings, context, library
- `/data/apps` — installed drivers incl. dbus-serialbattery (driver code + `config.ini`), and the legacy `/data/etc/dbus-serialbattery`
- `/data/grid-control-logs`, `/data/node-red` — legacy log folders
- `/data/etc/services`, `/data/rc.local`, `/data/rcS.local` — custom services / boot scripts
- `/data/conf/settings.xml` — Venus OS settings (restored only when explicitly ticked)

How it works:

- `Create backup now` writes `/data/home/nodered/grid-control-backups/grid-backup-YYYYMMDD-HHMMSS.tar.gz`; `Download` streams it via `GET /grid-backup/download?name=…` (since d#147 the function node pipes the file in 256 KB chunks with `Content-Length`; before, the whole archive was read into memory, and a 46 MB backup took the GX's free RAM and froze Node-RED). The node status shows the progress: sent MB and time, `aborted` when the browser or proxy closes the connection
- `Upload` (`POST /grid-backup/upload`) only stores a file as `uploaded-…tar.gz`; restoring is a separate step
- restore requires typing `RESTORE`, checks the archive (manifest present, only the paths above, no `..`), creates a `pre-restore-…` safety backup, extracts to a staging folder and copies over the live paths (files with the same name are overwritten, others are kept)
- Node-RED is restarted 5 s after a restore that included Node-RED files (option); Venus OS settings need a reboot
- `Re-enable restored drivers` (default on) runs `enable.sh` of every restored driver in `/data/apps` (e.g. `/data/apps/dbus-serialbattery/enable.sh`); reboot the GX device afterwards so the drivers start
- backups are never deleted automatically; `Delete` next to each backup removes it after a browser confirmation

New-device procedure: install Venus OS (Large) and the same extra Node-RED palette nodes (the dbus-serialbattery driver comes back from the backup), import this flow (or any flow with the Backup tab), upload the backup, restore with `Restart Node-RED` ticked, then check the Victron output nodes (VE.Bus / battery service instances can differ on new hardware).

GNU tar also skips `supervise` folders (daemontools runtime state, root-only) at any depth. On Venus OS Node-RED runs as user `nodered`, so the dashboard restore can only write the Node-RED and grid-control folders; root-owned paths (`/data/apps`, `/data/etc`, `rc.local`, `settings.xml`) and `enable.sh` need root. The Restore card then shows a ready-made SSH command for a full restore as root:

```
tar -xzf /data/home/nodered/grid-control-backups/<backup>.tar.gz -C / --exclude=data/conf/settings.xml && { [ ! -f /data/apps/dbus-serialbattery/enable.sh ] || bash /data/apps/dbus-serialbattery/enable.sh; } && reboot
```

## Data archive by e-mail (d#146)

The card **Data archive by e-mail** on the Backup tab sends the energy and heating data as one `.tar.gz` attachment to the address of the heat pump e-mail alerts (`grid-control-config/email.json` on the GX, see [Heat pump errors and e-mail alerts](heat-pump.md#errors-log-events-red-marks-e-mail-alerts-d145)). It is a data copy, not a device backup: settings, flows and drivers are not included.

- **Send by e-mail now** with a period: last 7 days, last 31 days or all history.
- **Weekly**: every Monday 07:00 (Europe/Oslo), the last 7 days. The inject *Data archive mail tick* checks every 15 min; a send that fails is retried every hour, at most 3 times, then the next Monday. The card shows the next run and the last result (button or weekly, size, number of files, or the error).
- Contents from `/data/home/nodered/grid-control-logs`, per UTC day of the period: `heatpump/<day>/` (heat pump recorder), `automations/<day>.jsonl` (automation log), `energy-<day>.log`, `grid-control-<day>.log`, `heatpump-<day>.log` where present; per month: `energy-<month>.csv`. "All history" packs the whole folder.
- Dated archives also include `air/<day>.csv` and `sensor-events/<day>.jsonl` on the same UTC dates, plus `temperatures/<day>.jsonl` on Europe/Oslo dates and one `temperatures/catalog.json` if present. The date window includes both endpoints.

### Stored data inventory

Paths are relative to `grid-control-logs/` unless noted. Growth figures are sizing
estimates, not measurements from the live GX. Test GX's synthetic fixture starts
with empty history and memory-only Node-RED context. The sizing run used the
fixture's Tuya emulator defaults for the pump and two synthetic room readings
per Devices refresh (120 s); the fixture has no recorded room sensor days.

| File(s) | Writer and format | Estimated growth | Readers |
|---|---|---|---|
| `heatpump/<day>/<hour>.csv[.gz]` | 36, 30 s delta CSV, closed hours gzip | 54,546 B/day plain, 15,378 B/day gzipped, with one changing pump DP | 38 history dashboard and UTCP, `heatpump-decode.js`, archives |
| `temperatures/<day>.jsonl` | 58, legacy JSON objects or positional `[key,t,value]` JSON rows | 100,224 → 74,304 B/day for two sensors at 120 s; 18 B less per row (25.9%) | `sensor-history.js` → 57/59 dashboard; dated mail, full backups, raw Files dashboard |
| `temperatures/catalog.json` | 58, JSON snapshot | Replaced at each refresh; no cumulative growth | `sensor-history.js`, archives |
| `air/<day>.csv[.gz]` | 52 and 75, local clock and six CSV values | Up to ~60 KB/day at one reading per minute before compression | 54 air history, `sensor-history.js`, archives |
| `sensor-events/<day>.jsonl[.gz]` | `tuya-local-sensors.js`, `tuya-cloud-sensors.js`, JSON reports | ~150 B/report before compression; wake and motion dependent | 38 motion history/UTCP, `sensor-history.js`, archives |
| `automations/<day>.jsonl[.gz]` | 40, 64 init, `lib/grid/notice-messages.js`, 74, JSON events | ~180 B/event before compression; event driven, not every tick | 42/43 Automation log, 62 UTCP raw tail, `tools/gx/monitor.js`, archives |
| `energy-<month>.csv` | 19, hourly integer CSV | ~1.2 KB/day at 24 rows | 18, 48, 68, 63 grid tariff history via 68, archives |
| `grid-control-<day>.log` | 20, timestamp plus notification text | ~100 B/event, e.g. ~2.4 KB/day per 24 notifications | Files dashboard, archives |
| `summary-<day>.log`, `energy-<day>.log`, `heatpump-<day>.log` | Legacy text; no current writer | Zero new data | 14/18/68 energy fallback, Files dashboard, archive selection where applicable |
| `../heat-pump-curve-changes.jsonl[.1]` | `lib/heat-pump/curve-change-log.js`, JSONL | On change, ~200 B/event; rotates at 1,000 rows | Heat pump curve dashboard, backup selection |
| `../grid-control-config/{files-dashboard-state,high-voltage-settings,controller-constants,heat-pump-automations,compressor-resource,payback}.json` | 04, 05/06, 25, 40, 45, 48; JSON snapshots | Replaced, not appended | Corresponding dashboard/load nodes, controller, full backups |
| `../grid-control-config/tuya-{devices-last,devices-ver,devices-cloud,local-sensors-last}.json` | Local polling/listener and cloud sensor tools; JSON snapshots | Replaced, not appended | 44/46/50, Tuya tools, full backups |
| Node-RED context | Function nodes, Node-RED runtime | No disk growth in synthetic fixture; live persistence settings not inspected | Function nodes, runtime, backup if store resides within a selected path |
| `../grid-control-backups/*.tar.gz`, dated mail staging, `/tmp/hp-alert-mail.json`, `/tmp/tuya-cloud-{token,spec-*}.json` | 26/28 archive scripts and uploads; 47 alerts and Tuya cloud status tool | Backups grow by compressed payload per create/upload; staging and caches are temporary or replaced | Backup download and restore, mail sender, Tuya cloud tool |

Automation and air appends are buffered for 20 seconds; local sensor events use the same interval and cloud reports append in batches after pagination. Closed automation and air days are gzipped; sensor events stay plain through the seven-day cloud backfill window, with another day of margin. All three folders keep up to 400 prior local calendar days plus today. Older day files are pruned during writer maintenance. History readers use plain files when both formats exist, so an interrupted rotation does not duplicate readings.

New temperature days use positional rows without rounding. Existing object days
continue appending objects; the history tool accepts both formats (including a
day containing both). Dated mail and backups carry the files unchanged. Keep a
reader at least as new as this change when restoring or rolling back flows
without rolling back the recorded data.
- The archive is staged in `/tmp` and removed on exit, including on HUP, INT, or TERM. Where `flock` is available, the next send locks the log directory and cleans up leftover staging files. Otherwise mail still sends from its own staging directory and logs that it skipped the leftover sweep. If a dated archive exceeds 18 MiB, it drops sensor-event, then temperature, then air files (largest first within each set). It estimates omissions using compressed file sizes, verifies the full archive size, and drops the rest of the set if the estimate falls short. The e-mail lists omitted paths. The temperature catalogue stays with retained temperature days. Core logs are never dropped: if core alone exceeds 18 MiB, or if an all-history archive exceeds 18 MiB, the send is refused. Use a shorter period or a full backup download instead.
- Sent with `tools/send-mail.js --attach` (installed on the GX in `/data/home/nodered/tools/`). The inject *Mail data archive now (7 days)* in the flow does the same as the button.

Security note: the download and upload endpoints use Node-RED's HTTP-node security. If `httpNodeAuth` is not enabled, anyone on the LAN who can reach the Node-RED port can download a backup, and the backup contains the flow credentials.

---

← [Device, battery driver & BMS watchdog](device-driver.md) | [Agent access (MCP)](agent-mcp.md) →
