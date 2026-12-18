[Home](../README.md) · [Overview](overview.md) · [Control logic](control-logic.md) · [Tariffs](tariffs-norway.md) · **Dashboard** · [Device & driver](device-driver.md) · [Backup](backup-restore.md) · [Agent (MCP)](agent-mcp.md) · [Development](development.md) · [Limitations](limitations.md)

# Dashboard

> All dashboard pages with screenshots, Protection and Constants editors, persistence, data path

**On this page:**

- [Dashboard pages](#dashboard-pages)
  - [Agent (MCP) — connect an AI agent](#agent-mcp--connect-an-ai-agent)
  - [Driver — battery driver, BMS and MultiPlus health](#driver--battery-driver-bms-and-multiplus-health)
  - [Device — GX device health](#device--gx-device-health)
  - [Backup — backup and restore of the whole setup](#backup--backup-and-restore-of-the-whole-setup)
  - [Payback — savings and payback of the equipment](#payback--savings-and-payback-of-the-equipment)
  - [Devices — every device and sensor online](#devices--every-device-and-sensor-online)
  - [Air quality — day charts of the Qingping Air Monitor](#air-quality--day-charts-of-the-qingping-air-monitor)
  - [Files — logs and disk usage](#files--logs-and-disk-usage)
  - [Constants — controller constants and tariff seasons](#constants--controller-constants-and-tariff-seasons)
  - [Analytics dashboard](#analytics-dashboard)
- [Protection dashboard](#protection-dashboard)
  - [Grid CT Support card](#grid-ct-support-card)
  - [AC Force Charging card](#ac-force-charging-card)
- [Save and persistence behavior](#save-and-persistence-behavior)
- [Dashboard data path](#dashboard-data-path)
- [Controller Constants dashboard](#controller-constants-dashboard)

The live flow now includes several dashboard surfaces for operation and diagnostics, including a dedicated `Protection` tab for runtime control of the high-voltage limiter and AC-assisted charging.

## Dashboard 3.6.6 bootstrap and ngTouch compatibility

The bundled Dashboard loads AngularJS Material and also injects `ngTouch` into
its `ui` module. Material detects the conflicting `$swipe` service and warns
that `ngTouch` is unsupported. Removing only the module dependency would break
the page's existing `ng-swipe-left/right` directives.

`tools/gx/dashboard-assets.js` prepares a guarded, version-specific repair:
remove the `ngTouch` dependency, migrate the page attributes to Material's
`md-swipe-left/right`, and retain the existing controller handlers. Touch swipes
continue to follow the configured menu/page mode; mouse and pointer-mouse
swipes are enabled only in the existing `mouse` mode. The vendor warning is
not suppressed or edited. The same repair preserves the sidenav-registration
fix and supplies `loading.html` when absent.

This changes only installed static package assets, not flows, credentials,
controller settings or the Node-RED service. Use the reviewed helper after
merging it; neither the normal commit deployment nor `deploy-local.js` applies
these package fixes. Local code deployment does not inspect or depend on the
installed package's `index.html`; repair assets separately, with their own
dry-run and backup. Unknown assets still stop the standalone repair safely.
From the PC, copy the helper to the GX and open SSH:

```powershell
scp -i $key .\tools\gx\dashboard-assets.js "${gx}:/tmp/gx-dashboard-assets.js"
ssh -i $key $gx
```

In the GX shell, resolve the installed package and inspect the dry-run first:

```sh
dashboard_root=$(node -p "require('path').dirname(require.resolve('node-red-dashboard/package.json',{paths:['/data/home/nodered/.node-red']}))")
node /tmp/gx-dashboard-assets.js "$dashboard_root"
# Only after reviewing the dry-run and approving this asset repair:
node /tmp/gx-dashboard-assets.js "$dashboard_root" --apply
rm -f /tmp/gx-dashboard-assets.js
```

Apply backs up byte-exact original files and owner/mode information under
`.node-red/backup-dashboard-assets-*`, uses same-filesystem renames, checks for
concurrent changes and verifies the result. A partial write failure restores
the already replaced assets; a conflicting external write stops rollback
instead of overwriting it. ASCII patch markers are replaced without decoding
or re-encoding unrelated bytes. An already repaired package is a no-op. Unknown
versions or unfamiliar/duplicate source patterns are refused.

Hard-reload the dashboard in Edge (**Ctrl+Shift+R**) to discard cached assets.
Check that the ngTouch warning is gone, page navigation still works, and touch
and mouse swipes obey the configured mode. Reinstalling Dashboard overwrites
these fixes: repeat the guarded repair for 3.6.6, and inspect/adapt the patch
before applying it to any different version.

## Dashboard pages

### Temperatures and toilet motion history

The **Temperatures** tab shows every known temperature sensor from Devices,
including all nine measured heat-pump temperatures, battery room sensors,
Qingping and GX temperature services. Previous/next buttons and a day selector
browse recorded days. Legends hide/show individual series.

`50` supplies typed readings; `58` records fresh readings without repeatedly
sampling a sleeping sensor. Archives and the current sensor catalogue live in
`grid-control-logs/temperatures/`. `tools/sensor-history.js --day YYYY-MM-DD`
also reads existing heat-pump and air archives. Other sensors have history from
deployment onward; unavailable readings remain missing, not zero.

Heat-pump, accumulator/exchange-plate and Air Monitor series use their existing
archives rather than a second recording. Older redundant JSONL entries are
ignored when an archive supplies that series; otherwise they remain available.
Additional sensors write only key/timestamp/value; names and source stay in the
catalogue. Daily recorder maintenance keeps 400 days of temperature JSONL files
and leaves other archives and the catalogue untouched.
Invalid JSONL rows, sample/event values and archive cells are skipped and counted
visibly as incomplete history; file-access errors remain explicit. Motion tooltips
use Oslo local time, like the chart axis.

Both Temperatures and Heat Pump show actual toilet PIR/clear reports from
`grid-control-logs/sensor-events/`, beneath the temperature/power plots.
Battery wakes and cached PIR states are not treated as motion. No report is
not evidence of no motion. The clock axis is Oslo local time; on autumn DST
repeated hours overlap, while source event timestamps remain distinct.

See [Victron GX connector](victron-gx-connector.md) for the local GX interfaces.

![Dashboard menu — Energy Detail, Analytics, Files, Protection, Constants, Backup, Device, Driver, Agent (MCP), Heat Pump](images/dashboard-menu.png)

The **Heat Pump** page is described in the [README](../README.md#heat-pump-page-tuya-wi-fi-heat-pump) and in [Heat pump (Tuya, local)](heat-pump.md). Screenshots on this page: 8 Nov 2026, d#122.

### Agent (MCP) — connect an AI agent

![Agent (MCP) page — server status, endpoint, token (hidden in this screenshot), ready-to-paste Claude Code / .mcp.json / curl commands](images/dashboard-mcp.png)

![Agent (MCP) page — tool list and the latest agent calls (initialize, tools/list, tools/call)](images/dashboard-mcp-calls.png)

Enables the built-in MCP server (`POST /mcp`) and shows the endpoint, token, connection commands, tools and recent calls. The token grants access to the feature flag write tool as well as read tools. Use `https://venus.local:1881/mcp` from the home network — the GX certificate is issued to `venus.local`; the VRM remote link requires a logged-in browser. See [Agent access (MCP)](agent-mcp.md).

### Driver — battery driver, BMS and MultiPlus health

![Driver dashboard — health checklist, BMS watchdog controls, SerialBattery and MultiPlus values, DVCC settings](images/dashboard-driver.png)

One page with every check used to diagnose the battery chain: serial port, driver process, BMS on D-Bus, `BMS_TYPE`, DVCC, Controlling BMS / active BMS, MultiPlus state and BMS alarms, cell balance and all active alarms — each marked ✓ / ⚠ / ✗. Below: live SerialBattery / MultiPlus / DVCC values, the BMS watchdog with `Run watchdog check now` and `Restore Controlling BMS now`, a repair-test timeline, the driver log viewer and copyable root-only SSH commands. See [Driver page](device-driver.md#driver-dashboard) and [BMS watchdog](device-driver.md#bms-watchdog).

### Device — GX device health

![Device status dashboard — CPU, load, memory, disks, temperature, key services and top processes](images/dashboard-device.png)

CPU (sampled over 1 s), load, memory, disks, temperature, uptime, Venus OS version, key Venus services with CPU / memory, top processes by CPU and memory, network rates, listening ports and external connections. Auto-refresh 15 s while the page is open. See [Device page](device-driver.md#device-status-dashboard).

### Backup — backup and restore of the whole setup

![Backup and Restore dashboard — create, download, delete, upload and restore with safety backup](images/dashboard-backup.png)

Creates one `.tar.gz` with the energy history, dashboard settings, Node-RED flows / credentials and the battery driver; download, delete, upload and restore it (with an automatic `pre-restore` backup and a root SSH command for a full restore on a new device). The card **Data archive by e-mail** mails the energy and heating data (last 7 / 31 days or all history) as a `.tar.gz` attachment, by a button and every Monday 07:00. See [Backup & restore](backup-restore.md).

### Payback — savings and payback of the equipment

Tab **Payback** (d#148; model `48 Payback model.js`, page `49 Payback page.html`). Reads the hourly energy history (`grid-control-logs/energy-YYYY-MM.csv` and the older `energy-YYYY-MM-DD.log`) once an hour and on open, and shows:

- equipment cost (EUR × EUR/NOK), saved so far, what is left, % paid back and a straight-line estimate of the payback (years, month);
- the saving split into **peak shaving** (monthly capacity step from the real grid peaks vs. from the house load), **solar** (solar kWh × energy price + grid energy charge of the hour) and **battery shift** (house load − grid import − solar, priced per hour: cheaper night import minus charge / discharge losses);
- a table per month: days with data, peak with / without the system, step with / without, the three parts and the total, grid and load kWh.

Model: all loads are behind the MultiPlus, so the AC load is what the house would import without the system (there is no export). Peak = average of the 3 highest billable hours on 3 different days, night 22–06 at the night factor (70 %). The current month counts as far as it has run. One fixed energy price is used (no hourly spot prices in the data). Not counted: backup power during outages.

Settings on the page (stored in `grid-control-config/payback.json`): equipment list in EUR, EUR → NOK, energy price, grid energy charge day / night, night factor, capacity step prices. Defaults: the owner's equipment (inverter 700, Cerbo GX 300, shunts 2 × 70, battery 1000, wires and cabinet 500, solar panels 350 EUR), Elvenett household tariff 2026 (steps 160 / 233 / 331 / 496 / 638 / 803 … kr per month, grid energy 35.16 / 16.41 øre/kWh day / night incl. taxes) — check them against elvenett.no.

#### Elvenett statistics and historical capacity comparison

`tools\elvenett-statistics.js` is a dependency-free Node.js CLI (Node 18+; tested with Node 24). It reads the authenticated self-service API, even when the Flutter analysis UI is blank. It exports all available hours since the selected electricity contract started, monthly official capacity, night-adjusted hourly peaks, tariff history, costs including VAT, settled billing components, hourly spot prices and grid export where the meter supports it. Raw responses are retained separately; missing provider series and HTTP errors are labelled, never substituted with zero.

Keep the session and both exports private, outside git (for example `.secrets\`). The session JSON contains `origin` (`https://nett.elvenett.no`), `realm` (`Dso`), `customerId`, `deliveryPointId`, and `token` (the current access token, without `Bearer `). Obtain it from your signed-in Edge session; never put a token in a command argument, source file or documentation. The CLI only sends it to Elvenett, refuses redirects, and reports expired authentication. It does not store or refresh a password.

```powershell
node tools\elvenett-statistics.js fetch --session .secrets\elvenett-session.json --raw .secrets\elvenett-raw.json --output .secrets\elvenett-statistics.json
node tools\elvenett-statistics.js read --raw .secrets\elvenett-raw.json --output .secrets\elvenett-statistics.json
```

Optional `--from 2026-09 --to 2026-11` selects September and October; **`--to` is exclusive**. Without dates, the current month is partial and the latest meter data may lag behind today's date. Oslo calendar boundaries include DST: October 2026 has 745 hours, and the repeated 02:00 readings remain separate.

Copy the compact `elvenett-statistics.json` (not the session/token or raw archive) to `/data/home/nodered/grid-control-config/elvenett-statistics.json` on the GX, readable by `nodered`, then click **Read the data again** on Payback. The new table compares official capacity and grid energy against the previous calendar month and the same month last year, and against the overlapping local GX peaks. Expand the details for three distinct daily peaks, quality/coverage, signed costs, prices and settled bill components. The raw archive contains the complete original statistics for offline CLI reads.

Important: `/peak-power` hourly values **already include `effectFactor`** (night 0.7). Do not apply it again. Official monthly capacity is authoritative; the independent top-three calculation is shown alongside it. Tariff/spot API prices are shown as returned, without assuming VAT inclusion. Signed costs/credits and Norgespris adjustments are preserved. Billing rows are joined by their own `period`, which can be earlier than the requested month. Historical consumption is not a no-battery counterfactual: imported data does **not** change or inflate the existing payback savings.

### Devices — every device and sensor online

Tab **Devices** (d#151; model `50 Devices model.js`, page `51 Devices page.html`), refreshed every 2 min and on open. One card per device with online / offline, connection, IP and protocol, last data and key values:

- **Tuya on the local network** (no cloud): heat pump, boiler valve relay, exchanger bypass, SA1 power meter (from `heatPump` / `heatPumpModel` of `34`) and the two battery sensors (from the last local readings of `tools/tuya-local-sensors.js`, `grid-control-config/tuya-local-sensors-last.json`). Mains devices are online with data in the last 5 min, battery sensors with a local reading in the last 24 h (they report on a change and periodically). Battery: `battery_state` low / middle / high or %, *low* is marked red (≤ 20 %).
- **Victron on D-Bus**: every battery, VE.Bus, solar charger, system, meter and sensor service with product, custom name, connection, instance, firmware and a few values (one python call as user `nodered`, about 1.4 s).

- **All other Smart Life devices** (d#152): every device of the Smart Life account, read on the local network only. `tools/tuya-devices-setup.js` (run once on the GX as root, again after adding or re-pairing a device; `--sweep` pings the subnets first) takes from the Tuya cloud the device list, local keys, DP map (code, scale, unit) and MAC, finds the IP in the ARP table and writes `grid-control-config/tuya-devices.json` (with keys, mode 600) and `tuya-devices-meta.json` (no keys). Mains devices (plugs, breakers, meters, relays) are read by `tools/tuya-local-poll.js` in the Devices exec every 2 min (connect, take the DPs, disconnect; protocol 3.3 / 3.4 / 3.5 found automatically and remembered in `tuya-devices-ver.json`, last readings in `tuya-devices-last.json`; a device that was off at setup and so has no IP is looked up by its MAC in the ARP table at each poll, or taken from its last good reading, e.g. the *Smart air box* air quality sensor on `<air-box-host>`); sleeping battery sensors (temperature / humidity, smoke detectors) by `tools/tuya-local-sensors.js` when they wake. The devices of the heat pump nodes are not polled (one local connection per device). Devices that are offline in Smart Life too are listed in their own section with the date the cloud last saw them (at setup).
- **Sensors without a local beacon** (d#153): some battery sensors (stair, stue, vlada and the two smoke detectors) wake for a few seconds, send their values to the Tuya cloud only and sleep again, without a UDP beacon the GX hears (one hour of listening on ports 6666 / 6667 / 7000 and the ARP table heard nothing from them while the cloud got new values; the exchange plate sensor was heard in the same hour). Only for these the Devices exec runs `tools/tuya-cloud-sensors.js`: at most every 30 min (about 6 cloud calls), only for battery sensors that were online in Smart Life at setup and have no local reading for 24 h; it writes `grid-control-config/tuya-devices-cloud.json` (values and the time the cloud got them, no keys). Their cards say *Tuya cloud (no local beacon)*; a local reading always wins. Smoke detectors report about once a day, so they count as online for 48 h.
- **Motion sensor events**: the entrance sensor is Smart Life *Motion Sensor* (`bfaf117b85c74f0e4cyniz`, MAC `3c:0b:59:0a:83:ec`), with DP 101 `pir_state` and DP 102 `battery_state`. Found in the Telia/ASUS router's **System Log → DHCP leases**, at **<motion-sensor-host> / Tuya 3.4**; it is absent from the active client list while sleeping. It was read locally on 14 Nov after refreshing its stale local key (re-pairing changes the key). Store its current `ip` and `version` in `tuya-devices.json` on the GX; this is a DHCP address, not a reservation. Setup recognizes its battery/PIR DPs even though Tuya categorizes it as `tdq`. `tuya-local-sensors.js` probes known-IP PIR sensors on TCP 6668 every second and connects on wake without needing a UDP beacon; a shared 20-second wake lease coordinates overlapping listener processes. Actual local reports are logged with source `local`. While no fresh local reading exists, `tuya-cloud-sensors.js` retrieves paginated `/v2.1/cloud/thing/{id}/report-logs` history for `pir_state` every 30 min. It appends the original values (`pir` = motion, `none` = clear) and report timestamps to `grid-control-logs/sensor-events/YYYY-MM-DD.jsonl`, with source `cloud report`. Existing cloud entries are deduplicated on replay, and the independent `reportTo` cursor advances only after all pages are saved. The first cloud read backfills up to seven days. **An online/wake event is not proof of motion**: this sensor also wakes to report `none`. Its Tuya platform IP is a public internet address, not the local IP; lack of a beacon does not prove that local TCP access is unsupported.
- **Air quality** (d#156): the Qingping Air Monitor (Wi-Fi `<air-monitor-host>`, MAC `02:00:00:00:00:01`) has no open port, it only pushes. With a *Private Access Config* of type *self-built MQTT* on developer.qingping.co (host `<gx-lan-host>`, port `1883`, no user / password, up topic `qingping/{mac}/up`, down topic `qingping/{mac}/down`; assign the config to the device) it publishes its readings to the MQTT broker of the GX. The `mqtt in` node *Qingping air monitor (MQTT)* (`qingping/+/up`, broker `127.0.0.1:1883`) passes them to *Air monitor* (`52 Air monitor.js`), which keeps the last reading in flow `airMonitor`; the card shows CO2, PM2.5, PM10, tVOC (ppb), temperature and humidity and is online when the GX got data in the last 5 min. Only the known monitor MAC gets a card.

- **PIR report freshness**: the local reader's `reportedDps` separates newly received packets from merged cached values, and `pirSeenAt` tracks actual PIR freshness. A battery-only wake does not suppress cloud PIR-history fallback or replay an old motion.
- **Shower / hot-water preparation**: the Heat Pump page shows local motion, recent tank drop, learned preparation windows and **Stop forced DHW**. Assistance is opt-in, learns from motion-correlated drops on three distinct days and never increases the tank target. Motion and decisions are stored with boiler samples in the existing hourly data files. See [DHW controller — shower preparation](heat-pump-dhw-controller.md#5-shower--hot-water-preparation-14-nov-2026) for thresholds, retained protections and rollout.

Report interval: the portal allows 10 min at least, so the monitor is set to 60 s by a **retained** command on its down topic: `{"type":"17","setting":{"report_interval":60,"collect_interval":60}}` to `qingping/020000000001/down` (the monitor answers with a type 28 message showing the settings). If the retained message is lost (broker store cleared), the monitor falls back to 15 min until the command is published again.

Security: the GX broker accepted LAN clients without a password before this feature (GX setting *MQTT on LAN*). The same broker serves the Venus `W/…` write topics, so any device on the LAN can change ESS / grid setpoint and current limits. Safer: GX security profile *Secured* (password-protected MQTT) with a username / password in the Qingping config and on `air-broker-01`, or a separate broker for `qingping/#` only. Not changed yet.

Low battery and sensors without a local reading for 24 h are also e-mailed by *Heat pump alerts* (`47`, see [Heat pump errors and e-mail alerts](heat-pump.md#errors-log-events-red-marks-e-mail-alerts-d145)).

**Daily devices mail** (d#163): every day at 08:00 *Heat pump alerts* (`47`) mails the state of all devices from the Devices list: offline devices, batteries to replace (low), batteries getting low (≤ 35 % or *middle*), battery sensors quiet for over 12 h (they count as offline after 24 h, smoke detectors 48 h), and how many devices are online. Devices that are offline in Smart Life too are only named in one line. The mail goes out every day, also when everything is fine. Inject *Send devices report now* sends it at once.

### Air quality — day charts of the Qingping Air Monitor

Tab **Air quality** (d#159; history `54 Air quality history.js`, page `53 Air quality page.html`). Every reading of the Qingping Air Monitor (one a minute, see [Devices](#devices--every-device-and-sensor-online)) is written by *Air monitor* (`52`) to a day file on the GX: `grid-control-logs/air/YYYY-MM-DD.csv`, line `HH:MM:SS,co2,pm25,pm10,tvoc,temperature,humidity` (ppm, µg/m³, µg/m³, ppb, °C, %RH; local time of the GX; about 60 KB a day). A reading the monitor sends again (its history message repeats the realtime one) is written once; after a Node-RED restart a repeat can land in the file twice, and the page counts it once.

The page shows one day: charts of CO2 (green < 800, yellow 800–1200, red > 1200 ppm), PM2.5 / PM10 (WHO-style bands 15 / 35 µg/m³), tVOC, temperature and humidity (green 30–60 %), as 5-minute averages, with min / average / max of the day and the value under the mouse. Navigation: *Older* / *Newer*, *Today* and a list of every day with a file. Today is read again every 2 min.
### Files — logs and disk usage

![Files dashboard — log files with sizes, disk used and free, selected file contents](images/dashboard-files.png)

Lists every file under `grid-control-logs` with its size, shows disk used / free for `/data` and the logs folder size, and previews the selected file. Nothing is deleted automatically — the full history is kept.

### Constants — controller constants and tariff seasons

![Controller Constants dashboard — tariff season, grid setpoint limits, charging, solar, manual discharge](images/dashboard-constans.png)

Runtime editor for controller constants, including the capacity-tariff season (winter / summer start dates, tier per season, night extra %, grid current headroom and fuse limit). See [Constants editor](#controller-constants-dashboard).

### Analytics dashboard

![Analytics dashboard — efficiency, hourly chart, solar forecast](images/data-analytics.png)

- **Energy by day** (was the separate *Energy Detail* tab, d#165): hourly grid / AC / solar Wh chart and table for one day, with *Previous day / Today / Next day*.
- **Adjusted solar forecast:** forecast.solar x the per-hour shade factors, capped by the June tables *and* by the best actual solar Wh of that hour in the last 14 days x 1.25 (read from `energy-YYYY-MM.csv`). With fewer than 7 logged days only the June tables apply. Without the real-output cap the November forecast was ~4 kWh / 1 kW "sunny" while the panels gave 0-0.13 kWh a day.

## Feature flags

The **Feature flags** page lists each rollout's default-off state, age, checks, and last change.
Monitoring starts when the flag is first deployed. Review about 24 hours of live data before enabling.
Use **Enable** or **Disable** with a reason. Only the owner dashboard can enable before 24 hours, using
the **Override early** checkbox. The override is audited and the page warns when a flag was enabled early.
The audit journal is `grid-control-logs/feature-flags.jsonl`. Changes are staged before atomically replacing
the journal. Both replacement and removal of the commit marker are synced before acknowledgment. Only Windows
tolerates unsupported directory sync errors. Startup ignores a leftover `.pending` file
but fails closed on a `.committing` marker: reconcile the journal before removing that marker.
Only startup can create a missing journal. Before a toggle, Node-RED verifies that replaying the journal
matches the current state. A mismatch or other write or restore failure turns all runtime flags off and
blocks toggles until a successful restore.

`hp-local-sensor-retry` is a default-OFF rollout for local heat-pump sensor reads. Before enabling it,
compare a matched 24-hour OFF baseline for sensor readings, freshness, warnings, and heat-pump writes;
verify transient retries recover within the wake budget and leave no open sockets or stale locks; and
confirm battery-only PIR reports retain battery values without advancing PIR freshness or clearing PIR
warnings. Do not enable it until each check passes using the Feature flags page.

**Known limitation:** If the filesystem becomes read-only or breaks mid-write, a rejected change may survive
a restart. Check the **Feature flags** page after any storage error and verify the actual flag state before
relying on it. The page shows the last journal write error observed since Node-RED started.

## Protection dashboard

![High-Voltage Protection dashboard — Grid CT Support and AC Force Charging cards](images/protections.png)

The `Protection` tab is meant for operational tuning without editing controller code.

It reads the active runtime settings from:

- `flow.highVoltageSettings`
- `/data/home/nodered/grid-control-config/high-voltage-settings.json`

The dashboard shows two rounded control cards:

1. `Grid CT Support`
2. `AC Force Charging`

### Grid CT Support card

This card controls the high-voltage limiter behavior and how much battery support is allowed on the GRID CT signal.

Available controls:

- `Enable protection`
- `Limiter start (V)`
- `Limiter release (V)`
- `Full taper (V)`
- `Maximum grid CT battery support`
- `Block grid export (battery absorbs surplus)`
- `Minimum grid import (W)`

Behavior:

- `Enable protection = off` disables the high-voltage limiter entirely
- when enabled, the limiter uses the configured `start`, `release`, and `full` voltages instead of fixed code constants
- `gridSupportW = 0` means the battery should not offset GRID CT import during voltage limiting
- `gridSupportW = 100` allows the controller to let the battery offset up to `100 W` dynamically on the GRID CT signal while the limiter is active
- `Block grid export` (on by default) never lets the GRID CT go negative: when export is detected the DVCC charge limit is raised so the battery absorbs the external MPPT surplus and the ESS setpoint is floored at `Minimum grid import`; the compensation integrates until the CT sits at the minimum import and releases itself when no longer needed
- `Minimum grid import (W)` is shared by the export guard and by adaptive CT support as the lowest grid import the controller will target (200–1000 W)

Displayed status:

- `Disabled` when protection is turned off
- `Idle` when protection is enabled but the voltage limiter is not active
- `Running` when the voltage limiter is currently active in the controller trace

### AC Force Charging card

This card provides a simple runtime way to request grid-assisted charging from AC.

Available controls:

- `Enable force charge from AC`
- `Charging power from grid`

Behavior:

- when enabled, the controller enters the `FORCE-CHARGE` operating window
- the requested grid setpoint becomes approximately `AC load + configured charging power`
- the requested charging power is converted to an approximate battery charging current using the live battery voltage
- if high-voltage protection becomes active, the force-charge request is tapered down by the same voltage limiter logic

Displayed status:

- `Disabled` when AC force charging is off
- `Armed` when enabled but not yet producing charge power
- `Running` when the controller trace reports active charging power

The `Current charging power` value is display-only and comes from the live controller trace. It reflects what the controller is actually commanding at that moment, not only the slider target.

## Save and persistence behavior

The Protection dashboard uses explicit save semantics.

That means:

- moving sliders does not immediately change the saved file
- pressing `Save` validates the values first
- valid settings are written to flow context and persisted to `/data/home/nodered/grid-control-config/high-voltage-settings.json`
- dashboard reload and reconnect repopulate the form from the persisted runtime settings

Validation currently enforces:

- voltage values must stay in the `50–60 V` range
- HV thresholds: `full > start >= release`
- FC limiter thresholds: `release > start > full`
- GRID CT support: `0–1000 W`
- AC force-charge power: `0–3000 W`

## Dashboard data path

The dashboard depends on the controller trace output to show live state.

Important trace-backed values include:

- voltage limiter active state
- current active window such as `NIGHT`, `MORNING`, or `FORCE-CHARGE`
- live charging power in watts
- final grid setpoint and final charge current

This is why the flow now uses a sixth controller output for structured trace data.

The main controller returns five outputs:

- DVCC charge current limit
- ESS grid setpoint
- a placeholder third output where `ac-input-current-limit` is emitted as `null`
- a notification/log message when the grid setpoint changes
- an hourly energy rollover message used by the energy log and daily summary writers
- a structured `controller-trace` payload used by the dashboard and analytics views

The VE.Bus Input 1 current limit is set by the controller from the tariff season (output 3, see [Control logic](control-logic.md#tariff-seasons-summer--winter)); the 06:00 / 22:00 inject nodes only trigger a recalculation.

The live flow now also reads the battery service path `com.victronenergy.battery/4 -> /ConsumedAmphours` and tags it as `battery-consumed-ah` for the controller.

## Controller Constants dashboard

The `Constants` tab is a runtime editor for the controller constants. Every field on the page is read by the controller on its next update (since d#154; before that only the tariff season group was applied and the other groups were stored but ignored).

![Controller Constants dashboard — all constant groups, Save overrides, Reset to defaults](images/dashboard-constans.png)

Groups shown:

- **Capacity Tariff Season** — winter/summer start dates (MMDD), tier per season, night extra %, day margin, night billing weight, season mode, grid voltage / current headroom / max input current (read live by the controller)
- **Grid Setpoint Limits** — min setpoint, max high-voltage step per update
- **Battery Charging** — max charge current, restore Ah deadband, nominal battery voltage (fallback when no voltage is known)
- **Solar Forecast** — solar-to-battery efficiency, max forecast age
- **Manual Discharge** — max discharge current, auto-stop voltage, min grid during discharge, max AC load
- **Day High Load** — AC load threshold and the setpoint reduction above it (replaces the old Heavy-Load Suppression group, whose three values were never used by the controller)

The list of constants (label, default, range) lives in one place, `24 Build controller constants state.js`; `25` validates against it and the tests check that the controller (`01`) has the same defaults and ranges.

Behavior:

- on startup the node reads `/data/home/nodered/grid-control-config/controller-constants.json` (created automatically if missing)
- fields showing the default value have no override stored; only changed values are persisted
- `Save overrides` validates each field against its allowed range and writes non-default values to the JSON file
- `Reset all to defaults` clears the file and restores all defaults on the next cycle
- a value outside its range in the file is clamped by the controller (tiers, season mode and dates fall back to the default)
- the status line shows `Ready — N override(s) active`

Battery devices on the Devices page can show battery-side DC round-trip efficiency. Set the Node-RED environment variable `BATTERY_USABLE_CAPACITY_KWH` to the usable battery capacity in kWh. The calculation uses the driver's `/History/ChargedEnergy` and `/History/DischargedEnergy` counters and SoC, starting at the first valid reading after monitoring starts or a counter resets. It subtracts the change in stored energy from charged energy and shows “Not enough cycling” until charged energy reaches the usable capacity. No AC efficiency is included.

## SolaX inverter

The [SolaX inverter](solax-inverter.md) page shows Modbus telemetry, link health and opt-in grid support.

## Anenji inverter

The read-only Anenji inverter page shows local SolarAssistant MQTT state for
PV, battery, grid, load, AC output, inverter settings and reported energy totals.
Negative battery power or current means discharge. Missing values are shown as
dashes. SolarAssistant reporting offline or a disconnected MQTT client marks
the page offline immediately. Otherwise, readings become stale after one
minute and offline after five, even when SolarAssistant reports online.
The page does not feed the grid controller or other Victron outputs.

Set the SolarAssistant host and MQTT credentials in private `settings-user.js`
using the [GX secret deployment procedure](../scripts/SECRETS.md#solarassistant-mqtt).
Until the host and credentials are configured, the page remains offline.

The PV charge gate starts in **Test** on every Node-RED start or redeploy.
It logs what it would do without publishing; **Off** disables decisions.
The defaults are a 140 W start and a stop below 100 W, using a continuous
10-minute PV average and another 10 minutes above or below the threshold.
The default SoC floor is the reported shutdown capacity plus five percentage
points; the ceiling is 95%. The gate requests wait at either SoC limit,
subject to the 15-minute minimum change interval. Stale or offline telemetry
prevents changes: the gate is not a substitute for the inverter's protections.

**On** is locked until the owner saves a target setting and two different
values, the inverter reports one of them, and the owner confirms on the page.
No target is preselected or verified to keep AC loads powered. Remote switch
and power saving can interrupt AC output, and remote Off may remove the PV
readings needed to switch back. Verify both states and recovery before arming.
The gate publishes only to the selected setting's `/set` topic. It requires
a fresh read-back within 30 seconds; it can retry once while telemetry is
safe, then interlocks until the owner disarms and inspects the inverter.

To recreate missing Anenji nodes in the tracked flow, run
`node tools/flows.js sync --install-anenji`.

---

← [Grid tariffs in Norway](tariffs-norway.md) | [Device, battery driver & BMS watchdog](device-driver.md) →
