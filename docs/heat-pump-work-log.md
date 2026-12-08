# Heat pump work log and instructions

What was done to move the Tuya heat pump control from Smart Life to the Cerbo GX, in order, with the owner's requests, the decisions and the results. Then the instructions for running and changing it. Details of each part are in [heat-pump.md](heat-pump.md) and [heat-pump-dhw-controller.md](heat-pump-dhw-controller.md).

Language rule: everything in the repository (code, comments, docs, commit messages) is in English.

## History

### Before this log (d#112–d#122)

| Version | What |
|---|---|
| d#112 | Read-only Heat Pump page from the local Tuya connection (DP map of product `5oc9wmac3bbidekc`). |
| d#114–d#118 | Compressor load estimate, heating curve chart (P22 / P23 / P24). |
| d#121 | SA1 power meter role, history by day, warmer / colder slider (P23), bypass switch. |
| d#122 | Boiler valve relay on Tuya 3.5 with a fixed IP (it sends no UDP beacons). |

### 2026-11-08 – 2026-11-11: local automations (d#123–d#153)

| Version | Owner request | What was built | Result |
|---|---|---|---|
| d#123–d#125 | Run the Smart Life heat pump scenes locally. | Automations page, master switch, per-rule mode, internal defrost flag instead of the cloud-only *Voksen heating* device, sequences with delays. | Rules evaluated next to the cloud scenes. |
| d#126 | "All heat pump scenes in Node-RED, switch them on / off globally and one by one, a log page with all events saved to files, navigable by day like Smart Life." | All 28 scenes as rules with Off / Test / On, all-rules buttons, day files `grid-control-logs/automations/YYYY-MM-DD.jsonl`, write check (ok / fail), Automation log page. | — |
| — | "Compare the dry run with Smart Life." | Comparison of 9 Nov: step sequences matched; the local rule needs 3 ticks of 10 s, the cloud acts in seconds. | Documented as a known limit. |
| d#127 | Review of PR #11 (Auto-fix). | Shell quoting in the log reader, sequences dropped after a deploy, On → Test stops writes, 400-day log retention. | Fixed. |
| — | "Switch off the cloud automations that ran in the last 2 days and run them locally", then by groups. | Migration log in heat-pump.md: DF and B46 scenes off in Smart Life, rules On on the GX. | First local runs 12:11 (B50 off) and 12:30 / 12:39 (DF exchange off / on), all writes confirmed. |
| d#128 | "Move B50" after the cloud B50 started a DHW cycle during a defrost (outdoor sensor reads 30–47 °C then). | B50 on / preheat wait 15 min after a defrost. | B50 scenes moved. |
| d#129 | "Move HP Er03 reset, HP silent >0, B40, B42." | B42 off includes the steps of *Slowly cool down*. | Moved; B recovery off moved too. |
| — | "The boiler heating is on but it does not heat." | Diagnosis on the GX (sequence and set point check). | Led to the DHW controller. |
| d#130–d#131 | Long requirements list: heat the tank by an editable outdoor curve; staged switch (compressor stop, valve, set point); switch only when it does not cool the tank; Silent / Smart / Powerful automatically; protect the compressor; smooth ramps; supply − return gap 5–6 °C; frost and efficiency limits (electric heater at the top of the tank); heating first in hard frost; at most one cycle per 2 h. | DHW controller (one state machine, R1–R16 in heat-pump-dhw-controller.md), settings on the Automations page, event lane on the history chart; settings file read again after a deploy wiped the context. | Controller On at 13:48. |
| d#132 | "Use the Smart Life sensors *accumulator tank temp* and *exchange plate*, record them like the heat pump, add them to the charts." | Read from the Tuya cloud OpenAPI every 2 min (`tools/tuya-cloud-status.js`, function 44); tiles, chart series, recorder columns. | Working (acc 25.5 °C, plate 28 °C at first read). |
| d#133 | "Find the compressor model, calculate the load accurately, count and save the compressor resource (bought 2022-01-01); where does *Power (24 h), W* come from?" | Nameplate PW030-DKZLRS-A: power ≈ current × 220 W/A, load = power / 2130 W; resource counters saved to `compressor-resource.json` (estimate before 2026-11-08, measured after). | ~36.7 % of an assumed 60 000 h. |
| d#134 | "Check why the boiler does not start." | It started at 20:49: the tank fell below target − 3 (42 °C) at ~20:43, during the 15-min wait after a defrost. Then preheat did not reach the tank temperature in 25 min. | — |
| d#134 | "Delete the automations the boiler curve covers." | 23 rules deleted from `40`: B40 / B42 / B46 / B50 on / switch / off and their mode rules, DF switch to heating, B recovery off, HP silent >0. Left: DF exchange off / on, HP Er03 restart and the two never-true HP mode rules. | The tank is heated only by the DHW controller now. |
| d#134 | "Put the boiler curve right of the heating curve; heating on the left, boiler on the right." | Heat Pump page in two columns; boiler curve chart from `flow.dhwView` (written by `40`, built by `34`). | Checked with mock data in a browser. |
| d#134 | "Remove the boiler preheat; switch straight to the boiler: stop the compressor by lowering the set point, switch to the boiler, heat." | Cycle start: P22 off, Silent, bypass OFF, set point 20 → compressor stops → valve ON → set point ≤ return + 5. Same after a defrost during DHW. | Deployed 21:12; 21:14 valve to the tank, all writes confirmed; supply 43 / return 37, tank 41 → 45 °C. |
| — | "Read the accumulator and exchange plate sensors from the local network, not the cloud." | Test (not yet in the flow): the sensors sleep, but on wake they send a UDP beacon. *Exchange plate* is at <tuya-device-ip> (protocol 3.4); 21:21 a local connection took 0.4 s and the sensor pushed DP 1 = 296 (29.6 °C) and DP 2 = 30 (%). The `get` request itself is answered with "json obj data unvalid" — the data comes as a push right after the connect. *Accumulator tank temp* is probably <tuya-device-ip> (a beacon was seen, not decoded yet). Local keys of both are on the GX in `grid-control-config/tuya-local-sensors.json` (mode 600). | Built in d#135 (next row). |
| d#135 | "Build it" (local reader for both sensors). | `tools/tuya-local-sensors.js` listens for the beacons (630 s per run, restarted every 10 min, 30 s overlap), connects on each wake and prints the pushed DPs; function `46` passes them to `34` with the reading time; `44` asks the cloud only for a sensor without a local reading for 24 h; sensors count as fresh for 24 h (they report only on change). | Deployed 21:33; listener running. |
| d#134 / d#135 | "Remove the power chart at the bottom under the events." Then: "Remove *Temperatures (24 h)*, it duplicates the day navigation; add a nice legend there with day switching; move *Power (24 h), W* to the day view too; power = DC bus voltage × compressor current; add colour legends." | Power panel under the event lane removed; the 24 h ui_charts *Temperatures* and *Power* removed; history page: day switcher (‹ ›, day chips), temperature chart with event lane, separate power chart (DC bus × current, meter W), legends that hide / show a series on click. The ≈kWh estimate also uses DC bus × current (about 1.7× the nameplate-based A × 220 W/A of d#133; the Compressor load card stays on the nameplate). | 9 Nov: 23.4 kWh by DC bus × current. |
| d#136 | "Put the legend (supply, return, tank …) above the chart; show the values when the mouse points at it, as before." | Legends above the temperature and power charts; pointing at (or tapping) a chart shows a cursor line, a dot per series and a tooltip with the time, the event and every visible value (the builder sends a value per 2-min bucket). | Checked in a browser with the data of 9 Nov; deployed 21:41. |
| d#137 | (found while moving the DHW panel) | **Fix:** the new nodes of d#135 had the ids `hpl-fn-01` / `hpl-exec-01` of the Automation log (42) and replaced its function and exec node, so the Automation log page did not work from 21:33 to 21:48 (the day files were still written by their own node). The Automation log nodes are restored; the sensor nodes have their own ids `hpls-*`. | Deployed 21:48. |
| d#138 | "Move the DHW controller (tank by outdoor curve) from Automations to the heat pump." | DHW controller panel (Off / Test / On, reason, editable curve and settings) in the Boiler column of the Heat Pump page; requests go `35 → 37 (output 4) → 40`; the Automations tab keeps a status line. Also: 46 does not send DPs missing in a wake (battery state), so the last value stays. **Fix:** since d#135, `34` took `data.t` as the reading time for every device, but the Tuya nodes send `t` in seconds, so the heat pump, valve and bypass looked stale to `40` ("device not connected / stale"): the ramp-down after the 21:13 cycle stood at set point 49 °C with P22 off from 21:43 to 22:03, and no rule ran then. `34` now uses `data.t` only for the battery sensors (hot-fixed 22:03). | First cycle without preheat: 21:13–21:43, tank 41 → 46 °C. First local sensor reading 21:50 (Exchange plate 27.1 °C). |
| d#139 | "Delete it from the local automations." | The DHW controller status line is removed from the Automations tab; the controller is shown and set only on the Heat Pump page. | — |
| d#140 | "Delete *Below −16 °C → Powerful* and *−15…−7 °C → Smart* (cloud conditions can never be true)." | Both rules deleted from `40`. Local rules left: DF exchange off / on and HP Er03 restart, plus the DHW controller. | Deployed 22:55 after the running DF exchange on sequence had finished. |
| d#141 | "After *Compressor 69 Hz* add the compressor current"; "add the compressor current to the *Power, W* chart." | Card *Compressor current* (DP 112, of 9.67 A) after the Compressor Hz card; on the history power chart a dashed series *Compressor current, A* on its own right axis (same grid as W), also in the tooltip. | Checked in a browser with the data of 9 Nov (10:20: 1128 W, 3 A). |
| plan | "Write a detailed plan, current and planned: use only the heating curve and set its values for the boiler, two curve settings; pick the boiler values; simplify the boiler automation; keep the switch to heating during a defrost in DHW; bypass ON during a defrost in heating." Then: option B, P23 ramp, and "check power reduction in frost to save the compressor; it must not run at its maximum". | [heat-pump-dhw-curve-plan.md](heat-pump-dhw-curve-plan.md): a fixed P23 / P24 pair can only give a supply that falls in warmer weather (P24 ≥ 1), so the boiler curve uses P24 12 and a P23 computed per cycle; compressor protection P1–P7. | Decisions recorded in the plan. |
| d#142 | "Build it." | Pump test (P23 0 stops the compressor in ~50 s, restart ~50 s after P23 back; DP 125 does not follow the curve). DHW controller rebuilt on the curve: P22 always on, stop = P23 0, boiler P24 12 + computed P23 ramped within the gap, end = stored heating curve back, no DP 125 writes, no ramp-down; protection in the cold and on Hz / A / discharge; DF rules only outside a cycle; HP Er03 restart without the set point write; the P23 slider is locked during a cycle; the heating chart shows the stored heating curve then; boiler chart with the wanted-supply line and new settings. 26 model checks pass. | Deployed 13:01; heating curve stored (P23 38 / P24 4); first cycle on the curve pending. |
| docs | "Write a detailed description of what was done, how it changed and how it works now; commit everything." | [heat-pump-boiler.md](heat-pump-boiler.md). | — |
| d#143 | "Check the curve and why the heating did not start" (first live cycle on the curve, 14:16). | The curve values were right (20 + 1.2 × (P23 − outdoor)). After the valve switch the loop held tank water at 40–42 °C, but the start P23 12 (from the heating return 33 °C + 5) gave 35.6 °C, so the compressor stayed off until the +1/min ramp reached 44 °C at 14:26. Fix: start and ramp limit from the warmest of return / supply / tank + gap. Model tests extended (pump restarts only when the curve is 2 °C above the water). | Cycle 14:16–14:43: tank 40 → 46 °C in 26 min, all writes confirmed. Deployed 14:50 together with the next row. |
| d#143 | "Draw with a dashed line where the boiler heating is heading and the expected end time." | Controller: `plan` = tank target and expected end (least-squares tank rise over the last 6 min, at the latest the max duration). History page: dashed target line from the cycle start, dashed projection from the tank now to the target at the expected end with a label, a note under the chart, today's chart refreshed every minute. Boiler column: "heading to … °C, expected end ≈ …". Model: estimate 11.9 min vs real 8.7 min. | Deployed 14:50. |

| d#144 | "Check how it works" (11 Nov), then "Yes, build it". | Check: 3 cycles normal (01:19, 18:08 and 17:42 on 10 Nov), 1 ended by the 60-min limit at 43 °C after a 10-min defrost (15:07), **4 lost to Er03** (06:56, 08:59, 11:02, 13:05). Fix in `40`: state **VALVE** — valve ON with the curve still at P23 0 for 90 s, then the boiler curve; Er03 seen in VALVE / DHW ends the cycle at once; an early abort (< 5 min) is **retried after 15 min** (max 2 in a row) instead of waiting 2 h; max duration counts **heating time only**, hard cap max + 30 min. Model: Er03 when demand comes < 60 s after the valve switch; 30+ checks pass. | Deployed 19:41 (copied with scp, the GX link drops long SSH commands). |
| d#145 | "Add automation to send email in case of errors" (address kept only in email.json on the GX); "add to the automation logs an event when the error happened"; "add errors to the events graph as red". | `40`: pump faults (DP 15 → Er codes) and lost devices logged as **error** / **info** events; aborted DHW cycles end as **stop**. `42` / `43`: Errors filter and count, red edge. `38` / `39`: red error marks in the event lane. `47` + `tools/send-mail.js`: digest e-mail alerts (2 min gather, 15 min gap) over Gmail SMTP; `tools/set-mail-password.js` to store the app password on the GX. Tests: model (Er03 logged with the valve state, cleared, stop), alert node (digest, throttle, devices, test mail, repeats), SMTP protocol against Gmail up to the login. | Deployed 19:51. Mail needs the Gmail app password in email.json (owner). App password stored by the owner, test mails delivered 22:18. |
| d#146 | "Create sending an archive of energy and heating data by e-mail every week, and sending by a button; add it to the backup section". | `26` + Backup page: card **Data archive by e-mail** (period 7 / 31 days / all history, **Send by e-mail now**, next weekly run, last result). Weekly Monday 07:00 Europe/Oslo, last 7 days; failed send retried hourly up to 3 times. Archive of grid-control-logs (energy CSV, heat pump recorder, automation log, daily logs) in /tmp, deleted after sending. `tools/send-mail.js`: `--attach` (multipart, max 18 MB) and `--dry-run`. Tests: schedule (winter/summer time, Monday before 07:00), retries, busy, button periods, script on the GX in dry-run (108 files, 200 KB). | Deployed 22:48; archive mail sent from the inject, next weekly mail Mon 16 Nov 07:00. |
| d#147 | "Backup cannot be downloaded" (grid-backup-20261107-140840.tar.gz, 46.3 MB). | `27`: the download is streamed by the function node (`fs.createReadStream` piped into the Express response, 256 KB chunks, `Content-Length`, 404 for a missing file, status with sent MB / aborted); the "Read backup file" node that read the whole archive into one Buffer is removed. Cause: a 46 MB Buffer plus the `http response` copy took the free RAM of the GX (1 GB, no swap), Node-RED did not answer for minutes. Tests: 20 MB stream byte-equal, headers, 404, bad name, aborted download. On the GX after the fix: 46.3 MB in 3.4 s (14 MB/s), sha256 equal, load stays ~2.5, Node-RED answers in < 0.1 s. | Deployed 23:09 UTC 11 Nov. Incident: the old buffered download (user clicks and a test at 22:57) kept Node-RED at ~100 % CPU (V8 GC threads) and the load at 8-10; the Venus OS watchdog rebooted the GX at 23:14:52 UTC ("load average too high", 15-min threshold 6). Node-RED restarted with the fix. |
| d#148 | "Add a payback page: how much peak shaving, how much from the sun, how much saved, how much is left until payback"; equipment in EUR: inverter 700, Cerbo 300, shunt 2 x 70, battery 1000, wires and cabinet 500, panels 350. | New tab **Payback**: `48 Payback model.js` (reads energy CSV + legacy logs, per hour and month: peak shaving by capacity step with vs. without the system, solar, battery shift; cost, remaining, straight-line payback) and `49 Payback page.html` (tiles, progress bar, table per month, method, editable equipment / prices / step prices in `grid-control-config/payback.json`). Defaults: Elvenett 2026 household tariff. Tests: synthetic month (steps, peak saving, energy and solar sums), settings cleaning, real data (1728 h since 1 Sep), page rendered locally with the real model. | Deployed 23:11 UTC 11 Nov on top of d#147 (backup download fix, separate session/branch). First result: 66 kr saved in 72 days (peak 109, solar 66, battery −109), payback far off at this pace. |
| d#149–d#150 | "Make a nice layout in Node-RED" (answer: the flow in the editor). | All 173 nodes of the main tab in 18 Node-RED groups by function (energy left, heat pump right), each laid out left to right; `tools/layout-flows.js` (stable, a second run gives the same file). Only x / y / g and group nodes change; checked: no logic difference to the previous flows.json, repo = GX flows (incl. positions). | d#149 deployed 23:40 UTC with DHW in HEATING (new `g` restarts the nodes once); d#150 23:43 positions only (no restart). Devices page (separate session) follows as d#151. |
| d#151 | "Add a Devices page with all sensors online"; "send a mail when a sensor has a weak battery"; "use the local network for the sensors, not the cloud". (d#149–d#150 were the editor layout.) | `50` / `51`: new tab **Devices** — Tuya devices and battery sensors on the local network and all Victron D-Bus devices with online state, IP / protocol, last data, key values, battery. `47`: e-mail when a battery sensor reports a low battery (`low` or ≤ 20 %, again daily while low, and when OK) or has no local reading for 24 h (and when it is back). `44`: cloud fallback OFF (`CLOUD_ENABLED = false`); a cloud value still shown is dropped once. SA1 meter: IP <tuya-device-ip>, protocol 3.5 (found by its MAC in the GX ARP table on `wifi0`). Tests: Devices model (Tuya / Victron / errors), alerts (grace after start, low battery, daily reminder, recovery, %), cloud off; D-Bus script run on the GX as nodered; page rendered locally with the live model. | Deployed 23:48 UTC 11 Nov. 10 of 11 devices online: the **SA1 meter is connected locally for the first time** (energy total 1683.4 kWh, 50.06 Hz; instant power DP 6 not pushed yet). The **accumulator tank sensor is offline** (Tuya cloud: offline since 2026-11-10 12:11 UTC, the cloud had kept its last 25.5 °C) — check it on site. The exchange plate sensor does not push its battery DP on wake, so its battery is unknown until it does. |
| d#152 | "Find all sensors in Smart Life and migrate them to Devices". | Account: 34 devices (21 online in the cloud). `tools/tuya-devices-setup.js` (new): device list, local keys (only on the GX, `tuya-devices.json` mode 600), DP map and MAC from the cloud, IP from the ARP table. `tools/tuya-local-poll.js` (new): reads every mains device locally (protocol found automatically). `tools/tuya-local-sensors.js`: also listens for the other sleeping battery devices. `50` / `51`: sections *Other Smart Life devices* and *offline in Smart Life too*; values decoded with the DP map. `47`: battery / offline mails for those sensors too. `tools/layout-flows.js`: group *Devices page*. | Deployed 00:10 UTC 12 Nov. Read locally: Kitchen (3.4), Stua hun (3.3), Vlada, Voksen heating, Victron out, Leaf battery (DT20HBW), Temp hp (3.5) — *Temp hp* measures about 1.1–1.5 kW, apparently the heat pump. Waiting for their first wake: stair, stue, vlada, two smoke detectors. Offline in Smart Life too (not migrated, listed): Smart air box (on and off), bathroom, kitchen, soverom voksen and Leaf sensors, EV charger, MakeSkyBlue MPPT, camera, motion sensor, Solar 2, In / Out inverter, WIFI Dual Meter, Hp circulation, Din Rail switch, old voksen heating plug. The SA1 meter now also shows its power (1395 W). |
| d#153 | Follow-up of d#152: the battery sensors that never showed up on the local network. | One hour of listening on the GX (UDP 6666 / 6667 / 7000 and the ARP table) while the Tuya cloud got new values from stair (01:26), vlada (01:21) and stue (00:59 UTC): nothing from them reached the GX (the exchange plate sensor was heard in the same hour). They send to the cloud only, so local reading is impossible. `tools/tuya-cloud-sensors.js` (new): cloud shadow properties of those sensors, at most every 30 min, only without a local reading for 24 h. `50`: cards *Tuya cloud (no local beacon)*, local reading first, smoke detectors online for 48 h. `47`: the offline mail names the source and uses that limit. | Deployed 01:40 UTC 12 Nov. Devices: 22 / 39 online; stair 21.4 °C, stue 22 °C, vlada 22.5 °C (battery high), smoke detectors 33 % and 28 %. |
| d#165 | "Move Energy Detail into Analytics with viewing by day; do not show *Energy history by day* and *Loaded file contents*"; "the *Adjusted solar forecast today* is wrong". | Dashboard: the *Energy Detail* tab is removed, its group is the third group on *Analytics* ("Energy by day", Previous / Today / Next day); caption, file line and the raw file box removed. `08`: the June shade / cap tables gave 4.1 kWh / 1.06 kW "sunny" on 13 Nov while the panels gave 0–0.13 kWh a day all November (trees, low sun), and the controller uses that forecast for morning charging. Each hour is now also capped at the best actual solar Wh of that hour in the last 14 days × 1.25 (`energy-YYYY-MM.csv` via `fs`, cached daily); < 7 logged days → June tables only. Stacked on PR #16 (d#159–d#164), PR #17. | Deployed 22:13 UTC 13 Nov (backup `backup-20261113T2213-pre-d165`, DHW HEATING). New code on the GX with the stored raw forecast: 0.36 kWh, peak 93 W, "low"; the live context updates with the next forecast.solar answer (not seen yet). |

### 2026-11-13: air quality, boiler curve by two ends, power charts, devices mail (d#156–d#164)

PR #13 (d#156–d#158, branch `claude/telia-air-quality-sensor-ce4875`) and PR #16 (d#159–d#164, branch `claude/priceless-wing-b6b876`, stacked on #13). All deployed to the GX as per-node patches (`GET /flows`, base check, backup, `POST /flows` deploy type `nodes`), each only while the DHW controller was in HEATING.

| d# | Owner's request | What was done | Result |
|---|---|---|---|
| d#156–d#158 | "There is an air quality sensor on the Telia network, add it to the Devices page." | Qingping Air Monitor (<tuya-device-ip>, MAC 02:00:00:00:00:01) has no open port; a *Private Access Config* "GX local MQTT" on developer.qingping.co (self-built MQTT, <tuya-device-ip>:1883, topics `qingping/{mac}/up` / `down`) pushed to the device makes it publish to the GX broker. `mqtt in` + `52 Air monitor` (flow `airMonitor`), card on the Devices page. Report interval 60 s by a **retained** type-17 command on `qingping/020000000001/down` (the portal's minimum is 10 min). d#158 = review fixes (other session). | Card online, one reading a minute. The monitor no longer sends to the Qingping cloud (app history stops). |
| d#159 | "Air quality chart with navigation by days, data stored on the device." | `52` writes every reading to `grid-control-logs/air/YYYY-MM-DD.csv`; new tab **Air quality** (`53` page, `54` history): CO2 / PM2.5 + PM10 / tVOC / temperature / humidity, 5-min averages, day stats, days list. | Deployed 19:45 UTC 13 Nov; file fills every minute. |
| d#160 | "Add Power meter SA1 to the Power, W chart." | It was already there as "Heat pump W (meter)" (SA1 connected ~99 % of samples on 12–13 Nov); renamed to "Power meter SA1 W (current transformer on the heat pump wire)". | Deployed 19:46 UTC. |
| d#161 | "Pick values for a straight curve: 1 → 50, −15 → 40; design like the Heating curve; set only the two ends, the rest read-only; align; explanations on mouse-over." | Boiler curve = straight line between a cold and a warm end; saved on the GX: **−20 → 37, +1 → 50** (40.1 at −15). `34`: chart line without 0.5 °C steps, table −20…15, formula, preview scale; `35`: two-end editor, dashed preview, read-only table (tank, supply), settings in an aligned table with `title` hints; `40`: new default curve. The curve was saved through a temporary inject node wired to `hpa-fn-01` (removed right after), because the dashboard did not open in the session's browser (HTTPS certificate of the GX). | Deployed 19:56 UTC. Table: 37 / 40 / 43 / 46.5 / 49.5 / 50 / 50 / 50. |
| d#162 | "Split *Power, W*: compressor power, current and voltage (calculated) and the SA1 meter W, current and voltage (measured); all data is stored." | History page: two power charts — *Compressor (calculated)*: W = DC bus V (DP 114) × current (DP 112), A, V; *Power meter SA1 (measured)*: W, A and mains V decoded from the recorded raw DP 6 (already in every hour file, so also for past days). W left axis, A right axis, V own scale. | Deployed 20:08 UTC. Real data, last 3 h: compressor 0–1880 W / 0–5 A / 308–376 V; SA1 11–1694 W / 0.16–7.7 A / 220–224 V. |
| d#163 | "A mail every day: sensors that went offline or will go off soon." | `47`: devices mail every day at 08:00 (also when all is fine): offline, battery low, battery ≤ 35 % or *middle*, battery sensors quiet > 12 h, online count; `50` publishes flow `devicesReport`; inject *Send devices report now*. | Deployed 20:15 UTC. First mail 14 Nov 08:00 — not checked yet. |
| d#164 | "Move All data points to a separate page, detailed data." | New tab **Heat Pump data** (`55`) with all heat pump DPs and the SA1 raw DPs, with a filter; removed from the Heat Pump page. | Deployed 20:15 UTC. |

Not done / open: the dashboard pages were not looked at in a browser; type-17 history messages of the monitor are not acknowledged (`need_ack`), no repeats seen; `tools/tuya-local-poll.js` ARP lookup for the Tuya *Smart air box* (<tuya-device-ip>) is not in any PR (uncommitted in the old worktree `kamilla-linkedin-response-c9070e`, untested); Claude Code Review failed on every PR since 9 Nov, cause not found yet (the temporary `show_full_output` of PR #14 is no longer on master). d#165 (Energy by day on Analytics, solar forecast capped by real output) was merged into this branch by another session (PR #17).

### 2026-11-15: private dashboard backlog (d#183-d#185)

The owner explicitly requested deployment of the uncommitted local pages to the
GX, without commit, push, general flow deployment or Node-RED restart. The
hash-checked local runner used selective `nodes` deployment after its safe-window
check. Automation code, Tuya nodes and credentials were preserved.

| Backlog item | Delivered |
|---|---|
| Dashboard JavaScript errors | Restored the missing loading view, waited for Angular Material sidenav registration and corrected the Heat Pump event legend expression. All 16 pages checked in Edge; a fresh private-proxy reload had no console errors. |
| Toilet motion below Heat Pump power | Real PIR and clear events from the sensor archive, with original timestamps and explicit missing-data states. |
| GX connector documentation | [Connector](victron-gx-connector.md) and [historical deployment handoff](archive/gx-handoff.md). |
| All-sensor temperature history | 26 sensor rows, day navigation and motion. Late responses for another day cannot reset the selection. Previous-day rendering confirmed 46 PIR/clear markers and 8,089 temperature points. |
| Elvenett on Payback | CLI extraction and reading; 69 monthly rows, 49,920 hours and historical capacity comparison. Only the compact statistics were copied to GX, not credentials or the raw account archive. |

Final dashboard source:
`local:ed58af24446fa458a7642b7596022a857276a8acb16c8b740e540a78c44aaa80`.
Automation provenance remains `97bd93be46f1b3f2e31a9cc5335e0a388fa0a796`.
Final pre-update backup:
`/data/home/nodered/.node-red/backup-2026-11-15T01-55-50-124Z-pre-local`.
The full regression suite passed 152 tests; live control remained in HEATING,
master enabled, with a fresh view and no Node-RED errors after the last update.
No Git commit, push or Git tag was created.

These were separate local builds, not a single deployed jump: d#182 was prepared
but not deployed; d#183 added the pages and bootstrap fixes (backup
`backup-2026-11-15T01-43-57-915Z-pre-local`); d#184 added PIR identity discovery
(`backup-2026-11-15T01-50-05-044Z-pre-local`); d#185 fixed the legend and day
navigation (final backup above). The subsequent Git commit records d#185 rather
than reusing a lower version number.

### 2026-11-16: simpler heating and boiler (d#201)

Heating: Silent is the default and the controller switches Silent → Smart when the supply
does not reach the curve point, and back when it does. The `lagUp` / `overC` / `gapMax`
settings became two sliders, band down and band up (0–5 °C); old values migrate at load.
The pump hysteresis (DP 121) is now `max(2, up + down)`. Boiler: minimum gap after a finished
cycle (default 1 h, Force run overrides) and an option to start DHW right after a defrost.
One status line on the Heat Pump page (`flow.dhwView.status`). The Temperatures page lists
room sensors only (`isRoomSensorKey` in `tools/sensor-history.js`).

PR #79 review fixes (d#203): DHW after a defrost needs the Force-run tank deficit (≥ 1 °C) and keeps the
cold-limit heating-first check; it starts about 15 min after the defrost (quiet time), armed once by the real
defrost end. Old `lagUp` / `overC` always become band down / up, also with the P6 band on (logged).
Smart returns to Silent only at lag ≥ up / 2 (no Silent ⇄ Smart hunting). One room-sensor id list in
`50 Devices model.js` and `tools/sensor-history.js`; the second Save in Advanced is gone; the Idle reason is cut at 90 characters.

d#204 (P1 / P2): the controller steps up again at once when the pump leaves the mode it set; a blocked step up (Silent at high current, Powerful not allowed, boost cap) is logged once with its reason; a 10-min supply average more than band down + 1 °C below the point for 45 min raises a *not following the curve* warning (status line, Automation log, Heat Pump page).

d#205 (H2 / H7): in a defrost and until the supply has recovered the 10-min outdoor average and the pump outdoor latch are held at the value from before it; the Heat Pump page shows "outdoor held (defrost)" (raw sensor in the tooltip) and the history averages skip the defrost and the 15 min after it.

### PR #33 review corrections (d#186-d#187)

Corrupt archive rows are skipped with visible counts and warnings, and fatal
read errors preserve day navigation. Archived temperature series are no longer
recorded twice; additional rows are compact and a daily maintenance command
retains 400 days of temperature JSONL files. Motion tooltips use Oslo time.
Payback rejects invalid/duplicate peak timestamps and billing periods before
Angular sees them. Development documentation now lists sources 57-59 and the
new tools; Dashboard reinstall/upgrade instructions preserve the patch guards.
At review time, this build changed the repository only, not the deployed GX.
Follow-up review build d#187 also selects the default history day explicitly in
Europe/Oslo, including summer/winter midnight when the Node-RED server runs in UTC.
These corrections were initially repository-only; the d#187 deployment is recorded below.

### 2026-11-15 10:35-10:38 Europe/Oslo: master deployed without stopping Node-RED

| Version | Owner request | What changed | Result |
|---|---|---|---|
| d#187, `66f101421963334af34c8c88eda2a4ea3ff02560` | Deploy master; inspect and preserve GX-only code first. | Inspection showed all differing temperature fields exactly matched repository commit `a4af86d`, not unique uncommitted code. With explicit approval, a guarded migration added only output 3 of `temps-record-01` to the existing `temps-exec-01`, preserving both previous outputs and the old code. After a successful dry-run, the pinned master deployment updated `pb-fn-01`, `temps-fn-01`, `temps-page-01`, `temps-record-01` and `tools/gx/{deploy,verify,monitor}.js`; dashboard pages received the Git source label. | Read-back: 277 nodes, dashboard and automations source `66f101421963`, live code equals master, no errors since deployment. Node-RED remained up (PID 27014, 554 min uptime). Heating/valve/bypass connected, local control on, DHW idle, tank 50 C. Monitor WARN was only the pre-existing 24-hour automation log (4 errors / 2 aborted cycles), not a new deployment error. |

Backups on the GX: `/data/home/nodered/.node-red/backup-20261115T093500-sensor-topology`
before the third-output migration, and
`/data/home/nodered/.node-red/backup-20261115T093732-pre-d187` before the code deployment.
Both contain the prior flow and credentials. The migration checked the original code/configuration,
live revision, existing wiring target and safe window, then verified that every other node was unchanged.
The ordinary runner used `-AllowLiveOnlyLines` only after the historical code was reviewed and
its replacement explicitly approved. Remote migration staging files were removed.

### 2026-11-20: the pump's own outdoor value (d#196)

GX recorder, 07:00-09:00, heating (P23 39 / P24 4): the pump reported heating set DP 125 = 36 °C the whole time, which is
`20 + 0.4 × (39 − x)` at x = −1 °C, a steady ambient value. Its live sensor DP 103 read −8 … −3 °C with the compressor running
(the fan pulls cold air over it), +21 … +50 °C in defrosts and +8 … +16 °C just after them. So the curve is not computed from DP 103.
Effects before the fix: the page showed "curve 38.4 °C" against the pump's 36 °C; the heating controller saw the supply about 3 °C short
and kicked Silent → Smart for nothing; the DHW boiler P23 (d#191) followed DP 103 down by ~6 °C once the compressor ran and asked ~7 °C
less than intended. Fix: `pumpOutdoor(P23, P24, set) = P23 − (set − 20) / (P24 / 10)` is latched in `40` while it is trustworthy and used for the
heating lag, the heating controller's point, the DHW boiler curve (kept for the whole cycle) and the page (`34`, label "pump outdoor … (from its set point)");
older than 3 h or never valid → the old average / live-sensor rules, labelled "fallback".

### 2026-11-21: why the pump idles, gaps, UTCP (d#206)

Stored history 14–21 Nov (`tools/heatpump-idle-report.js`): 101 compressor-off periods ≥ 1 min outside DHW, 685 min. Causes: the pump's 3 min restart protection after a defrost (about hourly) 83 periods / 484 min; supply below the pump's own restart level (its set point − DP 121 hysteresis) 7 / 121; DHW end 10 / 48; hysteresis 1 / 32. The pump stops and restarts on its own curve (P23/P24), not on the owner's point. Fixed a controller bug found on the way: DP 121 is an integer, the band hysteresis was written fractional (3.5 read back as 3) and rewritten every ~2 min (46 writes on 21 Nov); it is now a whole number. The 21 Nov "gaps" were compressor-off periods (the recorded rows have no hole); skipped Deploy GX gate runs have no secrets and do not touch the GX. New: idle cause per sample (`idl`), node-start marker (`mk`), Idle / Gap segments in the event lane, "Idle: …" log lines, the UTCP endpoint ([utcp.md](utcp.md)). Follow-ups: BACKLOG H16.

2026-11-21, d#207: HP-SETTINGS-1 fixed — discard invalid saved curves before recapture and refuse pump writes outside P23 0–40 °C or P24 1–30.

## Errors and incidents (8–11 Nov)

Everything that went wrong, in order, with the effect on the house and what was done.

| When | What happened | Effect | Cause | Fixed in |
|---|---|---|---|---|
| 9 Nov 11:29 | The cloud scene B50 on started a DHW cycle during a defrost | unneeded DHW cycle | outdoor sensor reads 30–47 °C during / after a defrost, the cloud read it as "> 1 °C" | d#128 (no B50 start 15 min after a defrost), later d#130 |
| 9 Nov 13:40 | Deploy of `40` came back with an empty node context | local control OFF for ~1 min | Node-RED drops the context of a redeployed node | d#131 (settings file read again on start) |
| 9 Nov ~20:05 | Background PowerShell deploy corrupted "≥" in the page | wrong characters on the page | non-ASCII through a background pipe | deploys now base64-encoded |
| 9 Nov 20:49 | DHW start delayed and the preheat did not reach the tank temperature in 25 min | slow cycle | preheat with the bypass at Silent | d#134 (no preheat) |
| 9 Nov 21:33–21:48 | Automation log page broken | no log page (day files still written) | new nodes of d#135 reused the ids `hpl-fn-01` / `hpl-exec-01` of the log (42) | d#137 (ids `hpls-*`, deploy scripts check for duplicate ids) |
| 9 Nov 21:33–22:03 | Heat pump, valve and bypass looked stale to `40` ("device not connected / stale") | ramp-down stood at set point 49 °C with P22 off for 20 min; no rule ran; recorder rows marked stale (gap on the day chart) | `34` took the Tuya `data.t` (seconds) as the reading time | d#138 (`data.t` only for the battery sensors) |
| 10 Nov 14:17–14:26 | First cycle on the curve: compressor off for 9 min after the valve switch | 9 min lost | start P23 from the heating return (33 °C) while the loop held tank water (40–42 °C): curve below the water | d#143 (start / ramp from the warmest of return / supply / tank) |
| 10 Nov 14:29 | The background wait that should deploy d#143 after the cycle ended with the session | d#143 deployed only at 14:50 | session ended | — (checked by hand) |
| 10 Nov 17:42 | Cycle started exactly when a defrost began | valve back to heating after 20 s, 9 min of defrost inside the cycle | a coming defrost cannot be seen in advance | handled by DEFROST_DHW; d#144 no longer counts defrost time toward the limit |
| 11 Nov 06:56, 08:59, 11:02, 13:05 | **Er03 (no water flow)** ~40 s after the valve went to the tank, every time; *HP Er03 restart* switched the valve back and power-cycled the pump | 4 cycles of 2 min, **tank 42 → 33 °C**, no DHW heating for 14 h (01:51–15:07); Er03 itself cleared ~30 s after the valve was back | the boiler curve gave demand while the valve was still moving (d#143 starts the curve above the water at once); before 11 Nov never seen | d#144 (90 s valve travel with P23 0, Er03 ends the cycle at once, retry after 15 min) |
| 11 Nov 15:07 | Cycle ended by the 60-min limit at 43 °C (target 47.5) | tank not full | 10 min of defrost counted toward the limit | d#144 (only heating time counts) |
| 11 Nov (afternoon) | This PC on another network (10.156.x), Tailscale on the PC without its coordination server; later on the home Wi-Fi the GX link dropped every SSH command with more than a few hundred bytes | no remote check for a while; deploys and reads had to be split | network / Wi-Fi link to the GX (wifi0), probably packet size | — (scp works; short commands; not fixed) |
| 14 Nov | `d#179` named two different flows: the GX got the `pir_state` lines of `50` (Motion on the Devices page) that were never committed, and `master` went to d#180 and back to d#179 with other changes (PR #29) | a deploy from `master` would have removed the Motion value from the Devices page; the "live `d#` equals the base" check of the deploy script could not see the difference | deploy from an uncommitted work tree; `d#` set back by hand during a merge | d#180 (`pir_state` lines copied from the live node into `50`); compare node code with the live flow before a deploy, never only the `d#` |
| 14 Nov 18:56 | First deploy with source commit labels (d#180, `[git 97c023b52bca]`): PR #29 nodes, motion handling and the two sensor tools | — | — | backup `backup-20261114T1756-pre-d180`; automation settings kept, no errors in the log |
| 14 Nov | `scripts/install-gx-secrets.sh` used `install`, which this Venus OS does not have | the secret deploy workflow would have failed on the GX and rolled back (never run yet) | the test mocked `install` | `cp` + `chown` + `chmod`; the test now fails if `install` is called |
| 14 Nov 19:56 | **Er03 (no water flow)** in the first DHW cycle after the d#180 deploy, 30 s after the boiler curve was set (0 Hz, supply = return 36 °C). The start sequence in the log is the same as in the cycles of 11:56 and 15:06 (curve P23 0, valve after ~60 s, boiler curve after 90 s) | cycle ended after 3 min, valve back to heating, DHW blocked; allowed again by the owner at 20:05; Er03 cleared after 20 s | not established; the deploy did not change the sequence | none; `tests/dhw-automation.test.js` covers the wait after a redeploy, the sequence and the Er03 block |
| all days | 146+ device writes on 10–11 Nov | — | — | all confirmed, no write failed |

## Instructions

### Access and deploy

- SSH: `ssh -i ~/.ssh/id_ed25519_cerbo root@<gx-lan-ip>` (GX eth0 <tuya-device-ip> is on the Tuya network).
- Node-RED admin API on the GX: `http://127.0.0.1:1880` (use it over SSH). Deploy type `nodes`, with a copy of `flows.json` / `flows_cred.json` to `.node-red/backup-<date>-pre-d<N>` first.
- Every change: edit the numbered source file, sync it into `flows.json` (`sync-commands.ps1`), raise the tab label `d#N` by one, deploy only the changed nodes, check the tab label on the GX.
- New nodes: check that every id is new in `flows.json` **before** the deploy (`hpl-` was taken by the Automation log; d#137). Let the update script stop on a duplicate id (as the d#137 one does).
- Do not deploy `40` while a DHW cycle or its ramp-down runs: the node comes back with an empty context and would leave P22 off / the set point high.
- Send non-ASCII text (°, ≥, −) to the GX base64-encoded or from a foreground shell; a background PowerShell pipe corrupted it once.
- A deploy of a function node can come back with an **empty node context**. `40` reads its settings file again (On Start `needLoad`); the DHW controller then starts again from HEATING. Prefer to deploy `40` when no DHW cycle runs.

### Check the boiler

1. Automations tab: master *Local control* ON, DHW controller **On**. With the controller Off or Test, the heat pump does not heat the tank.
2. Heat Pump tab, right column: tank, target, *start below*, controller state and the reason why it waits (e.g. "tank 45 °C ≥ 42 °C", "defrost now or < 15 min ago", "last cycle … min ago").
3. Automation log tab: one entry per cycle with every step; each write is checked 15 s later (*confirmed* / *failed*).
4. Expected cycle: set point 20 → about 1 min later valve ON (DHW) → set point ≈ return + 5 °C, ramping 1 °C per minute → tank at target or max duration → valve OFF, set point down 1 °C per minute → P22 on.

### Change the boiler curve

Heat Pump tab → Boiler column → set the cold end and the warm end of the curve (outdoor °C → tank °C; since d#161 the curve is a straight line between them, the table below shows the result) and the settings → Save settings. Hover a setting for what it does. Values out of range are ignored (the log says "settings unchanged"). The Heat Pump page shows the new curve within 10 s.

### Rollback

- Whole local control: Automations tab → *Local control OFF*; then switch the needed Smart Life scenes on again. The B\* rules no longer exist on the GX; restoring them means reverting d#134 in git.
- One deploy: copy the files from `.node-red/backup-<date>-pre-d<N>` back and restart Node-RED.

### Tuya cloud and keys

- Cloud project *Home local* (Central Europe). Credentials only on the GX: `grid-control-config/tuya-cloud.json` (mode 600) and on the PC in `.secrets/` (git-ignored). Never put keys in the repository or in chat.
- Local keys: Node-RED credentials for the Tuya nodes; `grid-control-config/tuya-local-sensors.json` for the two battery sensors. A key changes when a device is paired again.
- Run tools that write caches in `/tmp` as the `nodered` user, not root.

### Open items

- Battery sensors: confirm that both sensors arrive locally (device chips show *(local)*); the accumulator sensor reports only on a change, so its first local reading can take hours.
- SA1 power meter: move it to the Telia / ASUS network, set its IP and key, then calibrate 220 W/A against the meter.
- Compressor run hours from the pump panel, if available, replace the weather estimate in `45`.
- Heating can stay in Silent while the supply is below the curve (BACKLOG P1), and there is no "not following the curve" monitor yet (BACKLOG P2).
