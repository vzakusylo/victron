# GRID-HOUR-BUDGET: requirement (owner, 5 Dec, v2, for review)

Status: implementation in draft PR #245 (d#286), not deployed. Backlog row `GRID-HOUR-BUDGET`.

First deploy: `HOUR_BUDGET_ENABLED` defaults to `0`. The fixed controller retains actuator control while the
hour log records measured import. Set it to `1` only after reviewing the hour log.

## Today (d#285)
- Fixed setpoint: winter day 4950 W (tier 5000 − margin 50), summer 1950 W; night higher (billed at 70 %).
- `AC-HIGH` takes 100 W off under heavy AC load; `FC-TIER-HOLD` stops force-charge when instantaneous grid or load
  is above the tier.
- AC input current limit = setpoint + 10 % at the measured voltage (~24 A).
- The hour's import is integrated, but only feeds alerts ("tier risk"); it never changes the setpoint. So quiet
  minutes do not allow a later big load, and a late load the battery cannot cover can end the hour above the tier.

## Rule
- Summer = tier 1, winter = tier 2 (season dates unchanged).
- Hard target per clock hour (Oslo): imported energy in that hour <= **1950 Wh** (summer) / **4950 Wh** (winter)
  (tier limit minus TARIFF_TIER_MARGIN_W = 50). Night hours are billed at 70 %: allowance = target / 0.70
  (summer 2786 Wh, winter 7071 Wh); keep the existing night billing constant.
- Short high loads may go to the grid while unused budget from earlier in the hour exists. The hour must never end
  above the target because a late load could not be compensated.

## Control (every second; energy counted from the 1-second grid samples)
1. usedWh = positive grid import since the hour start (1 s integration; kept across restart by the hour checkpoint).
2. leftWh = allowanceWh - usedWh; leftS = seconds to the hour end.
3. Reserve for the rest of the hour: floorW = max(MIN_GRID_SETPOINT, recentLoadW - inverterMaxW).
   recentLoadW = high percentile (P90) of AC load over the last 10 min; inverterMaxW = what battery + MultiPlus can
   give now (0 when discharge is blocked, low SOC, BMS current limit; derated when the MultiPlus is warm).
   reserveWh = floorW * leftS / 3600.
4. Planned setpoint = spend the remaining budget evenly: plannedW = max(floorW, (leftWh - reserveWh) * 3600 / leftS
   + floorW), capped by the AC input maximum.
5. **Per-second correction (closed loop).** On big or fast loads the MultiPlus / ESS loop lags and the real grid
   import misses the setpoint. Every second compare the measured grid W with the written setpoint:
   - missWh accumulates (measured - setpoint) whenever measured > setpoint (it is already inside usedWh, so the next
     plan sees it); in addition, while the miss lasts > 3 s, lower the written setpoint by the integrated miss
     spread over the next 60 s (PI-style, bounded: correction <= 1500 W, setpoint >= floorW) so the plan catches up
     instead of drifting.
   - When measured < setpoint (load drops faster than the loop), do not raise the setpoint above the plan.
   - Detect saturation: the inverter is at its limit (battery current at DCL / MultiPlus output at max) -> the miss
     cannot be fixed by the setpoint; mark `SAT`, then the current limit (step 6) is the only lever.
   - Every second record: plannedW, writtenW, measuredW, missW, usedWh, leftWh, reserveWh, projectedEndWh, flags.
     These go into the 1 s file (extend `grid-live-1s` columns) so the graph shows plan vs real.
6. AC input current limit follows the spare budget: limitW = writtenW + spareWh spread over the next 2 min; never
   below writtenW + 10 %, never above GRID_CURRENT_MAX_A; measured voltage. When projectedEndWh > allowance, tighten
   to writtenW + 5 % (urgent write).
7. Force-charge only from spare budget (replaces the instantaneous FC-TIER-HOLD trigger: hold when the plan says
   the budget would be exceeded).
8. Last minutes / impossible hour: when leftWh <= reserveWh, writtenW = floorW and current limit tight; if the load
   still exceeds inverterMaxW + floorW, log + notify "hour over budget: battery/inverter limit" with the load.
9. Write pacing: setpoint when it changes >= 50 W or every 10 s; urgent write when projectedEndWh would breach.

## Checks: real consumption is not over
The plan is only trusted when the real import confirms it. Checks run on the measured grid, not on the setpoint.
1. **Every second:** measuredW vs writtenW. Over by > 150 W for > 3 s → `MISS` (step 5 corrects). Over while the
   inverter is at its limit → `SAT`. Grid sample older than 5 s → `STALE`: treat the load as unknown, write
   setpoint = floorW and the tight current limit until fresh data returns.
2. **Every 10 s:** projectedEndWh = usedWh + (P90 of measured grid over the last 2 min) × leftS / 3600.
   projectedEndWh > allowance → urgent tighten (step 6) and flag `RISK`; > allowance + 2 % for > 60 s → dashboard
   alert "hour will end over budget".
3. **At the hour end:** record usedWh, allowance, max 1 s import, seconds in `MISS` / `SAT` / `STALE`, and
   pass/fail in the hour log (`grid-hour-budget/YYYY-MM-DD.csv`). A fail sends one notification with the reason
   (battery/inverter limit, stale meter, controller miss) and the top 3 loads seen.
4. **Meter cross-check:** the GX meter reads ~3 % above the utility meter (4 Dec). Count with the GX meter (safe
   side). Daily: compare GX hour totals with the 30 s / 1 s records; a gap > 5 % in any hour (lost samples, restart)
   marks that hour `UNVERIFIED`. Optional later: import Min side hourly data to compare with the utility.
5. **Monthly view:** the 3 highest hours on different days (the tariff basis) on the page, each with pass/fail; the
   tier must not be crossed by any of them.
6. **Tests:** each scenario asserts the hour-end check passes (or fails only with "battery/inverter limit" in the
   saturation case); a stale-meter test; a projection test that triggers `RISK` before the breach; a restart test
   that keeps the check consistent.

## Dashboard
Grid control status: hour bar "used / allowance Wh", projected end-of-hour Wh, planned vs written vs measured
(1 s graph), reserve, miss and SAT marks.

## Load profiles for tests (owner's house, 1 phase via the MultiPlus)
Each profile is a 1-second power trace (W). Add them as fixtures `tests/fixtures/loads/*.json` and a generator that
combines them with a base load (300-500 W) and the heat pump (0.8-2 kW, compressor ramps over ~2 min, defrost dips).
| Appliance | Shape (1 s) |
|---|---|
| EV, 1-phase 10 A | steady 2300 W for 3-6 h, soft start 10 s; evenings/nights |
| Electric boiler 2 kW | thermostat: 2000 W on 20-60 min, off 1-3 h; also short 5 min reheats |
| Ceramic hob | About 1200 W per burner; at mid setting the regulators cycle independently (three burners: 0–3600 W). The isolated burner showed roughly 8 s on pulses. |
| Oven | Top and bottom elements switched in stages (~0.9 + 1.1 kW); about 2 kW together, with thermostat cycling. Retain the 2500–3000 W stress range. |
| Kettle | About 1200 W for 71 s (~24 Wh) in the labelled run; retain the 2000–2200 W stress range. |
| Microwave | Max setting ~2300 W; a separate run started near 2000 W and settled near 1500 W. |
| Coffee maker | About 1500 W while heating; the owner-labelled handoff from the microwave had no distinct aggregate power step. |
| Dishwasher | 2000 W water heating 10-20 min, twice per cycle; 100-200 W in between |
| Washing machine | 2000 W heating 10-15 min, motor 300-500 W with spikes |
| Tumble dryer | 2000-2500 W cycling, 60-90 min |
| Hair dryer | 1800-2000 W for 5-10 min, on/off |
| Air conditioner | 800-1500 W, inverter ramp, compressor start spike 2x for 1 s |
| Real data | today's 8.3 kW hour (5 Dec ~14:00-15:00 UTC) and any `grid-live-1s` hour from the GX, anonymised |

Scenarios (each must end the hour <= allowance, or report "battery/inverter limit" when physically impossible):
1. **Dinner peak** (17:00, winter): hob 2 plates + oven + kettle + dishwasher heating; heat pump 1.5 kW.
2. **Morning peak** (07:00, winter): kettle + microwave + hair dryer + boiler 2 kW + heat pump DHW.
3. **Laundry**: washing machine heating + tumble dryer + heat pump.
4. **Car + house evening**: EV 2.3 kW all hour + cooking burst at minute 40-55 + boiler.
5. **Late spike**: quiet hour, then kettle + oven at minute 55 (budget must already hold reserve).
6. **Early spike**: 9 kW burst at minute 3-8, then normal load (must be compensated later in the hour).
7. **Saturation**: 8.5 kW for 30 min (the 5 Dec case): inverter at limit, notify.
8. **Summer** (1950 Wh): kettle + hob at noon with solar; night allowance check.
9. **Restart mid-hour** at minute 30 with usedWh kept.
10. **ESS lag**: setpoint step response with 5-10 s lag; the per-second correction must keep the hour within budget.
Unit tests run the controller against the traces with a simple plant model (ESS lag 5 s, inverter max 3300 W warm /
4000 W cold, battery DCL); Test GX scenarios replay 2-3 of them at x60.

## Real data
[grid-hour-budget-data/2026-12-04-23+1.csv](grid-hour-budget-data/2026-12-04-23+1.csv): live GX 1-second recording, 4 Dec 23:00-24:00 Oslo (night hour, setpoint 6440 W, tier 5000 W). Columns: second, gridW, loadW, batteryA, batteryW, setpointW, tierW, peakShaving, overTier. More hours are on the GX under `grid-control-logs/grid-live-1s/`; use them as replay fixtures.
