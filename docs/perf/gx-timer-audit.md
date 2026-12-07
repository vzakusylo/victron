# GX timer and input audit

Baseline: `d#298` (`2f8a0cb`), all flow tabs. Rates below are configured callback rates,
not CPU use. One-shots are listed separately. The D-Bus palette subscribes to events;
repeated values, publisher cadence and bursts cannot be inferred from the wiring.

## Flow injects (33)

| Repeat | Calls/s each | Inject IDs and destination |
| --- | ---: | --- |
| 1 s | 1 | `grid-live-second-01` → node 01 live recorder |
| 2 s | 0.5 | `grid-cadence-inject-01` → node 01 decisions; `anenji-clock` → inverter data age |
| 10 s | 0.1 | `hpa-tick-01` → heat pump automations; `influx-tick` → writer batch |
| 15 s | 0.067 | `rooms-clock` → room ages; `stua-clock` → socket control |
| 30 s | 0.033 | `bmswd-inject-01` → watchdog; `hp-poll-inject-01` → three Tuya GETs and gated meter poll; `hp-log-inject-01` → history; `cres-inject-01` → compressor resource; `health-poll-01` → health reader |
| 60 s | 0.017 | `hpal-tick-01` → heat pump alert evaluation |
| 120 s | 0.0083 | `dv-tick-01` → Devices; `dv-aq-tick-01` → air history |
| 600 s | 0.0017 | `hpls-inject-01` → local sensor listener |
| 900 s | 0.0011 | `0f01a2551ae68d2e` → solar forecast; `hpc-inject-01` → optional cloud poll; `backup-mail-tick-01` → weekly archive eligibility |
| 3,600 s | 0.00028 | `pb-tick-01` → Payback |
| Daily at 00:01 | ~0.000012 | `c2f366898ad94d9e` → retention cleanup |

Start-only: `4734b6f403e1f03e` (0.1 s), `4fb37264764eecaa` and
`constants-inject-startup-01` (0.5 s), `anenji-connect` (1 s),
`mcp-start-inject-01` and `hpa-load-inject-01` (5 s).
Periodic inputs also have independent startup fires except air history.

Manual only: `1b39f33beca11607`, `75f48e33343da04e` (discharge);
`ea80f613a4a9424a` (notification); `hpal-test-01`, `hpal-report-01` (mail);
`backup-mail-now-01` (archive).

Palette delay nodes: forecast `c8dc6aa14b9f3e92` queues at 1 per 15 min; legacy ESS
`70b033ccd4654b3e` and DVCC `c1803b5fed00bfc2` drop excess at 1 per 10 s;
notification log `233d4e08d8a8fe38` drops excess at 1 per 30 s. Three
`influx-*-rate` nodes drop excess at 1/s per input.

## Timers in Function nodes and dashboard templates

| Source | Timer(s) | Scope/rate |
| --- | --- | --- |
| 01 via `lib/grid/readback.js` | 3 s D-Bus deadline | On read only |
| 26 Backup manager | 3 s progress poll | 0.33/s per open page; sends only while transfer is active |
| Manage backup via `lib/backup/mail-scripts.js` | Command-specific deadline; 5 s escalation | Per archive/mail subprocess |
| 30 BMS watchdog | 5 s D-Bus deadline | On request only |
| Device status (`device-template-01`) | 15 s auto refresh; 300 ms initial request | 0.067/s per open auto-refreshing page |
| Driver checks (`driver-template-01`) | 10 s auto refresh; 300 ms initial; two 6 s post-action refreshes; 2 s copy notice | 0.1/s with auto on; other callbacks on demand |
| MCP page (`mcp-template-01`) | 15 s log refresh; 300 ms initial; 2 s copy notice | 0.067/s per open page plus one-shots |
| 34 Heat pump state | 5 s coalescing | Derived model only; raw control state updates immediately |
| 35 Heat pump page | 60/120 s write acknowledgement; 30 s saved notice; 60 s shower acknowledgement | On operator action |
| 39 Heat pump history | 300 ms initial; 60 s current-day reload | 0.017/s per open page on today's chart |
| 40 Heat pump automations | 15 s verification; 1.5/5 s writer spacing; rule-specific next sequence step | Control and confirmation; do not retime |
| 40 via `lib/heat-pump/write-dispatcher.js` | 60 s automatic curve lease expiry | Per claimed lease; do not retime |
| Append automation log and append air quality via `lib/history/day-writer.js` | 20 s flush each | 0.05/s each, including no-op cycles |
| 49 Payback | 0 ms deferred edit cleanup | On operator action |
| 59 Temperatures | 300 ms initial; 60 s refresh | 0.017/s per open page |
| 61 Dashboard version badge | 30 s | 0.033/s per visible browser, one global timer |
| 64 Grid loop health | 100 ms monotonic lag and pulse sampling | 10/s; normally publishes at most 1/s, faster on state transitions |
| 65 Grid control status | 1 s redraw; current chart request gated to 5 s | Per open page; up to 0.2 requests/s |
| 66 Read deploy health, on start | 1 s monotonic stall sampler | 1/s; distinct from the 30 s Health data inject |
| 67 Health | Was 10 s countdown redraw; now one timeout at the next visible minute change | 0.1/s → at most 1 per minute during monitoring, zero after completion or expiry. Incoming messages still update immediately. |

GX helper processes launched by flows have independent timers. Local Tuya sensors
flush event batches at 20 s, probe PIR devices every 1 s (250 ms socket timeout),
collect at most 6 s, and settle completed readings after 0.5/1.5 s. The listener
has a 630 s default lifetime and can overlap the next 10-minute launch. The on-demand
local poll uses 25 s hard, 3.5 s per-device and 300 ms early completion limits.
Cloud sensor reads have a 60 s command limit; cloud status uses 15 s HTTP limits.
SMTP uses a 120 s socket timeout. These are outside Function-node timing.

## Victron inputs (11)

| Service | Path(s) | Consumer/rate |
| --- | --- | --- |
| `com.victronenergy.battery/289` | `/Dc/0/Voltage`, `/ConsumedAmphours`, `/Dc/0/Current` | Three event subscriptions → Grid telemetry cache |
| `com.victronenergy.system/0` | `/Ac/Grid/L1/Power`, `/Ac/Consumption/L1/Power` | Two event subscriptions → immediate node 01 decisions |
| `com.victronenergy.system/0` | `/Dc/System/Power`, `/Dc/Pv/Power` | Two event subscriptions → Grid telemetry cache |
| `com.victronenergy.vebus/276` | `/Ac/ActiveIn/L1/V` | One event subscription → Grid telemetry cache |
| `com.victronenergy.system/0` | `/Dc/Battery/Soc`, `/Dc/Battery/Power`, `/Ac/Grid/L1/Power` | Three separate event subscriptions → Influx, capped at 1/s each after receipt |

## Measured GX function load

| Node | Archived 5.2 h calls/s | ms/call |
| --- | ---: | ---: |
| 01 Battery + Grid Controller | 6.8 | 7.9 |
| 40 Heat pump automations | 0.100 | 53.6 |
| Grid bookkeeping | 0.502 | 7.1 |
| Analytics | 0.167 | 14.7 |
| 66 Read deploy health | 0.033 | 54.7 |

Source: the owner’s 5.2 h perf-log summary in `BACKLOG.md`; rates and cost apart
from node 01 are calculated from rounded elapsed time and totals. The separate
[d#293 measurement](gx-cpu-after-d293.md) found 6.55 calls/s and 8.74 ms/call
for node 01 over 14:49–17:00 UTC. Neither archive attributes callbacks by input
topic, separates internal Function timer work, or measures browser callback
cost. Do not subtract configured cadences and treat the residual as an
individual D-Bus rate. NR1-CALL-RATE-VERIFY owns the next live measurement.
