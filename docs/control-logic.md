[Home](../README.md) · [Overview](overview.md) · **Control logic** · [Tariffs](tariffs-norway.md) · [Dashboard](dashboard.md) · [Device & driver](device-driver.md) · [Backup](backup-restore.md) · [Agent (MCP)](agent-mcp.md) · [Development](development.md) · [Limitations](limitations.md)

# Control logic

> Charging windows, grid setpoint & tariff seasons, HV protection, day high load, solar forecast, energy counter & history files, force charging, output pacing

**On this page:**

- [Charging windows](#charging-windows)
  - [Night window](#night-window)
  - [Morning window](#morning-window)
  - [Evening window](#evening-window)
  - [Outside windows](#outside-windows)
- [Grid setpoint schedule](#grid-setpoint-schedule)
  - [Tariff seasons (summer / winter)](#tariff-seasons-summer--winter)
- [High-voltage protection](#high-voltage-protection)
- [Day high-load setpoint reduction](#day-high-load-setpoint-reduction)
- [Solar forecast effect](#solar-forecast-effect)
- [Hourly consumed-energy counter](#hourly-consumed-energy-counter)
  - [Energy history files](#energy-history-files)
- [AC Force Charging with voltage limiter](#ac-force-charging-with-voltage-limiter)
- [Solar generation tracking](#solar-generation-tracking)
- [Output update pacing](#output-update-pacing)

## Charging windows

The battery charging logic now uses the BMS `Consumed Amphours` value as the net deficit that needs to be restored toward zero.

### Night window

- active time: `22:00–05:59`
- charge current is `25 A` only when the remaining deficit is too large to be fully restored during the remaining MORNING window
- if the remaining MORNING window alone can still restore the deficit, night charging stays off

### Morning window

- active time: `06:00–11:59`
- charge current is `25 A` whenever any grid-restoration deficit still remains after subtracting predicted solar contribution
- charging is suppressed when solar forecast is valid, `forecastRestoreAh > 0`, and battery voltage > `53.7 V`

### Evening window

- active time: `17:00–23:59` with night taking priority from `22:00`
- no grid-restoration charging is scheduled in this window

### Outside windows

- charge current limit goes to `0 A`
- grid control still remains active

## Grid setpoint schedule

Base target (derived from the active tariff season, see below):

- summer: day `1950 W`, night `2850 W`
- winter: day `4950 W`, night `6440 W`

### Tariff seasons (summer / winter)

In winter the house load is too high to stay in tier 1 (≤ 2 kW), so the controller switches to a winter profile that targets tier 2 (≤ 5 kW).

- winter starts on `WINTER_START_MMDD` (default `1017` = 17 Oct), summer on `SUMMER_START_MMDD` (default `415` = 15 Apr)
- each season has its own tier (`SUMMER_TARIFF_TIER` = 1, `WINTER_TARIFF_TIER` = 2); `TARIFF_SEASON_FORCE` = 1/2 pins summer/winter
- day setpoint = tier limit − `TARIFF_TIER_MARGIN_W` (50 W); night setpoint = day setpoint + season night extra (summer 46 %, winter 30 %)
- night hours are billed at `TARIFF_NIGHT_BILLING_PCT` (70 %), so the winter night `6440 W` bills as `4508 W`, under the 5 kW limit
- the hourly budget equals the season setpoint
- VE.Bus input current limit (controller output 3, replaces the fixed 06:00/22:00 inject values) = setpoint × (1 + `GRID_CURRENT_HEADROOM_PCT` 10 %) / `GRID_NOMINAL_VOLTAGE` 230 V, rounded to 0.5 A and capped at `GRID_CURRENT_MAX_A` (32 A, set this to your main fuse)
  - summer: `9.5 A` day / `13.5 A` night (same as before); winter: `23.5 A` day / `31 A` night
  - sent when the value changes and re-asserted every hour
- all of these are editable on the Constants page and apply live, without redeploy

Daily and monthly tracking (node status, trace `tariff`, Analytics "Capacity tariff" card):

- grid import today (kWh) and how much is still left today if every remaining hour stays at the season plan
- today's highest billable hour (night × 0.7) and the headroom to the tier limit
- the month's top-3 day peaks and their average = the tier the month is heading for (green = fits the season tier)
- `tariffDay` / `tariffMonth` live in the controller context, so the month history restarts after a Node-RED restart unless a persistent context store is configured

This is only the starting point. The controller may lower it further if:

- the battery voltage is already too high
- AC loads exceed the day high-load threshold

## High-voltage protection

This layer exists because an external charger or MPPT may increase battery voltage even when the Victron charger is not the only charging source.

Default thresholds (configurable from the Protection dashboard):

- limiter starts when battery voltage rises above `55.2 V` (`start`)
- limiter remains active until battery voltage falls back to `55.0 V` or below (`release`)
- between `start` and `55.4 V` (`full`) the setpoint tapers from the season setpoint down to the measured grid import, so the battery stops being charged from the grid
- voltage range accepted: `50–60 V`, required `full > start >= release`
- one controller update moves the setpoint by at most `MAX_GRID_STEP_W` (`100 W`)

Note on the step: the controller recalculates on every sensor message (several per second) and the ESS setpoint output passes one value every 10 s, so the step limits each recalculation, not the change per 10 s.

While the limiter is active, **Grid CT support** (`gridSupportW`) lowers the setpoint to `AC load − gridSupportW` (not below `MIN_GRID_SETPOINT`), so the battery carries that part of the load.

## Day high-load setpoint reduction

- outside the night window, when AC loads are above `DAY_HIGH_AC_LOAD_THRESHOLD_W` (`4000 W`), the grid setpoint is lowered by `DAY_HIGH_AC_LOAD_REDUCTION_W` (`100 W`)
- not applied during force charging or manual discharge
- shown in node status as `AC-HIGH:-100W`
- both values are on the Constants page

The earlier "heavy-load suppression" (cap at 1700 W with hysteresis) was replaced by this rule in d#69; its constants are gone from the Constants page since d#154.

## Solar forecast effect

The controller reads `flow.solarForecastToday` and uses the predicted energy amount to reduce the grid Ah that must be restored overnight and in the morning.

Behavior:

- forecast is accepted only when it is for the current day and not older than `18` hours
- forecast energy is converted to estimated battery Ah using battery voltage and a fixed efficiency factor
- that estimated solar Ah is subtracted from the BMS consumed-Ah deficit
- grid setpoint is not changed by the forecast

Current conversion constants:

- nominal battery voltage fallback: `53 V` (used only when no battery voltage is known)
- solar-to-battery efficiency factor: `0.9`
- forecast accepted only when same day and age ≤ `18 h`

Practical correlation with charging:

- the BMS provides the net consumed capacity in Ah
- predicted solar energy is converted to an estimated restoration amount in Ah
- the remaining grid-restoration target is:

$$
	ext{gridRestoreAhNeeded} = \max(0, \text{consumedAhDeficit} - \text{forecastRestoreAh})
$$

- if NIGHT is active, charging starts only when the remaining MORNING capacity at `25 A` is no longer enough to cover `gridRestoreAhNeeded`
- if MORNING is active, charging runs at `25 A` while `gridRestoreAhNeeded` is still above a small deadband
- high-voltage tapering can still reduce the final charge current below `25 A` when the grid setpoint is being limited

## Hourly consumed-energy counter

The controller keeps an hourly counter of imported energy in `Wh`.

Important details:

- source = `GX System -> /Ac/Grid/L1/Power`
- this is the GRID CT sensor that measures house import power
- only positive import is accumulated
- the counter resets every new clock hour
- the status text shows:
  - the exact start time when accumulation began in the current hour
  - the end of the current hour
  - accumulated `Wh`

Example status:

- `13:07-14:00 606Wh`

Meaning:

- import accumulation began at `13:07`
- the current hour ends at `14:00`
- `606 Wh` has been counted so far in that hour window

If tracking started exactly at the top of the hour, the status also shows the remaining average watts left in the hour. This is informational only and does not change any outputs.

The grid, AC load, solar and peak counters are checkpointed atomically every
30 seconds. A restart in the same clock hour restores that snapshot and resumes
without extrapolating across the gap. The logged `min` column excludes the
unmeasured gap. An older-hour checkpoint is not replayed over completed history.
An interrupted or uncheckpointed interval cannot be reconstructed without a
meter counter, and this does not retroactively restore the missing 07:00 data.

### Energy history files

Every closed hour is appended to one CSV per month, `/data/home/nodered/grid-control-logs/energy-YYYY-MM.csv`:

```
hour,grid_wh,ac_wh,sol_wh,bill_wh,peak_w,setpoint_w,season,min
2026-10-17 22,2450,2432,0,1715,2610,6440,W,60
```

- `bill_wh` = grid Wh as counted for the capacity tier (night hours × night billing %)
- `peak_w` = highest grid import W in the hour
- `setpoint_w` / `season` (`S`/`W`) = the season plan for that hour
- `min` = minutes actually integrated (60 = full hour, less after a restart or redeploy)

Notes:

- nothing is deleted any more: the 45-day cleanup (`Daily cleanup midnight` → `Delete logs older than 45 days`) is disabled so the full history is kept
- legacy daily files (`energy-YYYY-MM-DD.log`, `summary-YYYY-MM-DD.log`) stay on disk and are still read by the Energy tab and by the controller; new hours are only written to the CSV
- after every start/redeploy the controller reads the month's CSV + legacy logs (output 7 → `Read month energy history`) and restores today's grid kWh and the month's top-3 day peaks; the same reply restores today's hourly rows for the Analytics page and `get_energy_today` (`Update daily summary`, d#154)

## AC Force Charging with voltage limiter

The controller supports direct AC-assisted battery charging (`FORCE-CHARGE` window).

Default limiter thresholds (configurable from the Protection dashboard):

- activate force charging when battery voltage drops to `53 V` or below
- charge at maximum DVCC (`25 A`) when voltage is at or below `52 V`
- deactivate when voltage rises back to `54 V`
- taper from `forceChargeGridW` up to max DVCC power between `Full` and `Start` voltages
- all limiter thresholds validated in range `40–60 V`; required: `release > start > full` (the same range in the page, the settings file and the controller; before d#154 the controller accepted only 50–60 V and silently ran on its defaults for a lower value)

## Solar generation tracking

Solar generation is the PV charger power only:

- **PV Charger Power** (`/Dc/Pv/Power`): output of the MPPT charger in watts. `solarGenerationW = pvChargerPowerW`
- **DC System Power** (`/Dc/System/Power`) is read and shown in the trace, but is not counted as solar

- `solarBudget` integrates `solarGenerationW` per clock hour using the same logic as grid and AC budgets
- `solarWh` is included in every hourly rollover message alongside `gridWh` and `acWh`
- visible in node status as `PV <n>W | Sol <n>Wh`
- shown in the Hourly Grid and AC Detail dashboard table and in analytics

## Output update pacing

To avoid excessive control chatter, the live flow adds output delays:

- charge current limit changes are rate-limited to every `10 seconds`
- grid setpoint changes are rate-limited to every `10 seconds`

This prevents rewriting Victron settings every second.

---

← [Overview & architecture](overview.md) | [Grid tariffs in Norway](tariffs-norway.md) →
## Grid live diagnostics and interpreting spikes

The Grid control status dashboard plots the previous and current hour from
completed 30-second windows. Grid power is positive for import; SmartShunt
current and derived DC power are positive for discharge. The graph shows only
the discharge portion. Grid and AC load maxima use all samples the controller
received in the window, not just the end-of-window readings. Samples more than
60 seconds old are shown as missing. Hourly values are 30-second estimates, not
billing measurements. A shaded window requires discharge above 50 W, load above
the ESS target and measured grid at or below it. The shaded energy estimate is
the lesser of battery discharge and load above target, before conversion losses.

Records are batched asynchronously every five minutes to
`grid-control-logs/grid-live/YYYY-MM-DD.jsonl` by Oslo date, capped at 2 MiB/day.
Closed days are archived as `.jsonl.gz` asynchronously after flushing.
`GRID_LIVE_RETENTION_DAYS` accepts 2–90 days (default 14). A restart can lose the
unflushed batch; the dashboard restores flushed samples on its next completed
window. No extra D-Bus polling is used; current comes from a SmartShunt subscription.

An independent one-second sampler keeps up to 3,600 compact rows for the
current hour. If grid import or AC load strictly exceeds the configured seasonal
tier in any sample, the completed hour is written once to
`grid-control-logs/grid-live-1s/YYYY-MM-DD-HH+offset.csv` (1 MiB cap, same local-day
retention), then archived asynchronously as `.csv.gz`. The hour picker and
restart restore read either format. Including Oslo's UTC offset distinguishes the two autumn 02:00
hours. Otherwise the buffer is discarded. The dashboard replaces the coarse
lines with available one-second data for breached hours and marks each
over-tier second; hourly energy totals remain based on the 30-second series.
No missing seconds are interpolated in storage.

An ESS setpoint is a regulation target, not a hard site import cap. The controller
uses the GX system's `/Ac/Grid/L1/Power` (the configured grid CT) and
`/Ac/Consumption/L1/Power` (system AC consumption, not an AC-out-only measurement).
The owner's Dec 4 comparison from 00:00 to 17:00 Oslo shows GX readings about
3% above the utility in the 17 intact hours, strong evidence that the GX meter
covers the whole house. The exception (07:00: 0.09 vs 2.49 kWh) coincides with
the 07:53 Node-RED restart. Hourly agreement does not independently verify the
GX's instantaneous 18:57 reading or locate the load relative to the MultiPlus.
The preceding setpoint moves explain a changing target, not the physical cause
of the later ~6.7 kW spike.

Previously FORCE-CHARGE reduced DVCC from reported AC load alone. A CT-only
overrun could leave charging enabled; when AC load did cut the target to zero,
the write could still wait for the roughly 10-second rate gate or pending
verification. Now a fresh CT or AC-load sample above the configured tier holds
FORCE-CHARGE at zero DVCC and caps the ESS target at the lower of its existing
target and the day tier target. Actual reductions bypass both write gates once;
normal pacing and read-back remain in place. Charging resumes only after the
higher of fresh CT import and AC load, plus the requested charge power, stays
at least 300 W below the tier for 10 seconds. Manual discharge
and export protection retain priority.

Zero DVCC limits charging, not discharging. The force-charge voltage limiter
only controls the charge target; it does not set a discharge limit. ESS can
discharge only if its mode, minimum SoC, BMS discharge limit, and inverter
headroom permit it. The ~105 Ah deficit alone doesn't establish any of these.
The earlier DVCC mismatch (`4.6 A` requested, `4 A` read back) verifies neither
physical charge nor grid power, and predates the spike. The 23.5 A VE.Bus input
limit is about 5.4 kVA at 230 V on that input, not a 5 kW whole-house limit.
The controller evaluates every two seconds or immediately for a CT change over
1 kW; its change log isn't the loop cadence. No software setpoint can guarantee
that a load step stays under the tier if the GX cannot see or offset that load.

The VE.Bus current-limit calculation now divides the scheduled target plus
headroom by the five-minute median of VE.Bus active-input L1 voltage (the
MultiPlus grid input, one reading per ten
seconds; readings outside 180–260 V are rejected, and accepted readings are
clamped to 200–250 V). If there is no valid reading in the past minute
it uses `GRID_NOMINAL_VOLTAGE`. For the winter day target, 217 V gives 25 A
instead of the nominal 23.5 A at 230 V. Values are rounded to 0.5 A and capped
at `GRID_CURRENT_MAX_A`. Changed targets are paced at one per minute; the
existing hourly reassertion and read-back remain for an unchanged limit. The
dashboard identifies both the voltage and whether it is measured or nominal.

The `force-charge-tier-spike.yml` Test GX regression starts at about 4.95 kW
grid import with a 105 Ah deficit, then holds a 6.7 kW AC load for three simulated
minutes. It checks the zero-DVCC write within six real seconds, battery support
and grid import at or below the 5 kW tier, and no observed over-tier run longer
than ten sampled seconds. Recovery first sees insufficient charging headroom,
then enough headroom to resume. After rollover it checks that the one-second
hour was saved with peak shaving marked. The simulator models the 6.7 kW
figure as a load step; it does not force the site meter to read 6.7 kW after
the controller and inverter respond.
