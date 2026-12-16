// #libs [{"var":"dbus","module":"dbus-native-victron","version":"0.4.13"},{"var":"gridClock","module":"process"},{"var":"gridLiveFs","module":"fs"},{"var":"gridLiveZlib","module":"zlib"},{"var":"gridPerfHooks","module":"perf_hooks"}]
// ==========================
// BATTERY + GRID CONTROLLER
// ==========================
// Source of the function node "Battery + Grid Controller" in flows.json
// (sync: `node tools/flows.js sync`, every flows.json change bumps the tab label d#<n>).
//
// Outputs 1-3: DVCC, ESS and VE.Bus (existing Victron writers and rate gates).
// Output 4: GX alarm; 5-7: legacy, silent; 8: bookkeeping; 9: Automation log and alert digest.
// Output 10: read-only dashboard status; 11-12: urgent DVCC/ESS reductions.
//
// Inputs (msg.topic):
//   battery-voltage, battery-consumed-ah, grid-power (signed, negative = export), ac-load-power,
//   dc-power (informational), pv-charger-power, manual-discharge, manual-discharge-stop-voltage,
//   grid-control-tick (scheduled decisions); other topics are ignored.
//   d#231: translate the adopted GX input names (and the unnamed voltage node's default topic) to these topics.
//   d#232: move the decision stage and bookkeeping tick assembly into lib/grid includes.
//   d#242: time the grid feedback notice cooldown with the monotonic clock.
//   d#257: extract the output slot builder without changing the wiring.
//   d#259: extract per-channel write planning and feedback notice messages.
//   d#264: log sustained physical grid tracking divergence without alerting or changing writes.
//   d#286: plan and verify measured hourly import; keep the fixed controller as an opt-out.
//   d#310: abort ended D-Bus read-back connections and handle asynchronous driver errors.
//   d#330: optional exclusive controller stage timing in existing performance snapshots.
//
// Logic:
// - Restoration: the BMS consumed Ah is the deficit to refill, less the Ah today's solar forecast is
//   expected to bring. NIGHT (22-06) charges only when the MORNING window (06-12) alone can no longer
//   cover the rest; MORNING charges whatever is left. Charging runs at MAX_CHARGE_CURRENT.
// - Grid setpoint: the tariff season plan (summer tier 1, winter tier 2 by default). Day setpoint =
//   tier limit - margin, night setpoint = day + night extra % (night hours are billed at
//   TARIFF_NIGHT_BILLING_PCT). The VE.Bus input current limit uses the schedule target + headroom
//   at the measured median (nominal if unavailable), rounded to 0.5 A and capped at GRID_CURRENT_MAX_A.
// - High-voltage protection: above `start` V the setpoint tapers down towards the measured grid import
//   (fully at `full` V), released at `release` V. One recalculation moves the setpoint by at most
//   MAX_GRID_STEP_W. While it is active, Grid CT support lets the battery carry `gridSupportW` of the load.
// - Adaptive day support (modes adaptive-day / hybrid): spreads the usable battery Ah plus the
//   remaining solar forecast over the support window.
// - Force charge: charges from the grid at `forceChargeGridW`; with the limiter it starts at or below
//   `forceChargeLimiterStart` V, stops at `forceChargeLimiterRelease` V and tapers up to the full
//   charge current at `forceChargeLimiterFull` V.
// - Manual discharge (inject): the battery covers the load down to MANUAL_DISCHARGE_MIN_GRID_W import,
//   at most MANUAL_DISCHARGE_MAX_CURRENT; paused above MANUAL_DISCHARGE_MAX_AC_LOAD_W, stopped at the
//   stop voltage.
// - Day high load: above DAY_HIGH_AC_LOAD_THRESHOLD_W of AC load (outside the night window) the setpoint
//   is lowered by DAY_HIGH_AC_LOAD_REDUCTION_W.
// - SolaX uses the scheduled tier target and measured house CT as read-only inputs. Its circuit is
//   downstream of that CT, so all grid protections already see its effect; never add SolaX watts.
// - Export guard: on a negative GRID CT reading the DVCC limit is raised to PV + boost and the setpoint
//   is floored at the minimum grid import; the boost integrates the CT error and the guard releases
//   itself when the boost is back at 0. It overrides every other window.
// - Settings are read live from flow context: `highVoltageSettings` (Protection page) and
//   `controllerConstantsOverrides` (Constants page, every key of CONSTANT_SPECS).

// #include lib/grid/constants.js
// #include lib/grid/helpers.js
// #include lib/grid/control.js
// #include lib/grid/feedback.js
// #include lib/grid/dashboard.js
// #include lib/feature-flags.js

// #include lib/victron-bus.js
// #include lib/grid/readback.js
// #include lib/grid/write-plan.js
// #include lib/grid/notice-messages.js
// #include lib/grid/tracking.js
// #include lib/grid/output-stage.js
// #include lib/grid/bookkeeping-handoff.js
// #include lib/grid/live-record.js
// #include lib/grid/live-storage.js
// #include lib/grid/live-seconds.js
// #include lib/grid/perf-blocks.js
// #include lib/grid/line-voltage.js
// #include lib/grid/telemetry-cache.js
// #include lib/grid/hour-budget.js
// #include lib/grid/hour-budget-stage.js

if (typeof __perfTrace !== 'undefined' && __perfTrace && featureEnabled('grid-stage-timing')) {
    gridStageStart = gridBlockStart();
}
const now = new Date();
const nowTs = now.getTime();
if (msg.topic === "grid-live-select") {
    gridLiveSecondsSelection(msg.payload).then(
        payload => node.send(gridLiveSelectionOutput(payload)),
        error => node.send(gridLiveSelectionOutput({ error: error.message }))
    ).finally(() => node.done());
    gridFinishStage('gridEarlyReturn');
    return;
}
function gridLiveSelectionOutput(payload) {
    return Array(9).fill(null).concat({ topic: "grid-live-selection", payload, socketid: msg.socketid,
        requestId: msg.requestId });
}
if (msg.topic === "Grid L1 voltage") {
    gridLineVoltageSample(msg.payload, nowTs);
    return gridEarlyReturn();
}
function controllerConfiguration() {
    const overrides = flow.get("controllerConstantsOverrides");
    const scenarioBudget = env.get("TEST_GX_HOUR_BUDGET");
    return { scenarioBudget, constants: getConstants(scenarioBudget === "0" || scenarioBudget === "1"
        ? { ...overrides, HOUR_BUDGET_ENABLED: Number(scenarioBudget) } : overrides) };
}
const secondConfig = msg.topic === "grid-live-second" ? controllerConfiguration() : null;
const secondConstants = secondConfig?.constants;
// HOUR_BUDGET_ENABLED routes grid-live-second through the decision stage instead of gridSecondStage.
const budgetTick = Boolean(secondConstants?.HOUR_BUDGET_ENABLED);
if (msg.topic === "grid-live-second" && !budgetTick) {
    gridFinishStage('gridAdmission', true);
    if (secondConfig.scenarioBudget !== "0") gridBudgetSampleFromInputs(now, nowTs, secondConstants);
    gridLiveSecondsTick(now, nowTs);
    gridFinishStage('gridSecondStage');
    return null;
}
// The input stage may return early; otherwise it binds C, the stored readings, and manual-discharge state.
// #include lib/grid/inputs.js
gridFinishStage('gridAdmission', true);

// G6: bind the decision and persist loop state before publishing outputs.
// #include lib/grid/decision-stage.js
gridFinishStage('gridDecisionStage');

const legacy = budgetTick ? undefined : gridBookkeepingSeed();
try {
    context.set("gridLiveSetpoint", { at: nowTs, value: decision?.finalGridSetpoint ?? null,
        forceChargeTierHold: Boolean(decision?.forceChargeTierGuard) });
    if (msg.topic === CADENCE_TOPIC) gridLiveTick(decision, nowTs);
}
catch (error) {
    node.warn(`Grid live chart sampling failed: ${error}`);
}
let trackingSyncMs = 0;
const outputStart = gridBlockStart();
const { commands, urgentCommands, alarm, logMessage, dashboard } = gridOutputStage(decision, hourKey, waiting, now, nowTs);
gridBlockEnd('gridOutputStage', outputStart, trackingSyncMs);
try {
    if (budgetTick) gridLiveSecondsTick(now, nowTs);
    const live = context.get("gridLiveModel");
    const latestAt = live?.points.at(-1)?.at;
    if (dashboard && live && context.get("gridLivePublished") !== latestAt) {
        dashboard.payload.gridLive = { ...live, seconds: gridLiveHighResolution(live) };
        context.set("gridLivePublished", latestAt);
    }
}
catch (error) {
    node.warn(`Grid live chart publication failed: ${error}`);
}
return gridOutputMessages(commands, alarm, budgetTick ? null : gridBookkeepingTick(), logMessage, dashboard, urgentCommands);
