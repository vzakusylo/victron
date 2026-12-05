//! Hour tracking, decision inputs and controller state for node 01.
// The VE.Bus limit is reasserted at each real hour boundary, independent of accounting.
const lastHourKey = context.get("gridControlHourKey") ?? context.get("hourBudget")?.hourKey;
const hourKey = getHourKey(now);
const hourRolledOver = Boolean(lastHourKey) && lastHourKey !== hourKey;
context.set("gridControlHourKey", hourKey);

const waiting = !Number.isFinite(batteryVoltage) ? "WAITING FOR BATTERY VOLTAGE"
    : !Number.isFinite(consumedAhDeficit) && !manualDischarge.active ? "WAITING FOR BMS CONSUMED AH" : "";
let decision = null;
let sendGridCurrentLimit = false;
if (C.HOUR_BUDGET_ENABLED && msg.topic === CADENCE_TOPIC) gridBudgetPoll(nowTs);
const arrivals = context.get("gridInputArrivals") || {};
const lineVoltage = gridLineVoltage(nowTs, C.GRID_NOMINAL_VOLTAGE);
const budgetFresh = key => nowTs - arrivals[key] >= 0 && nowTs - arrivals[key] <= C.HOUR_BUDGET_STALE_S * 1000;
const budgetPlan = budgetTick ? gridBudgetSample(now, nowTs, C, {
    measuredW: budgetFresh("gridPowerW") ? gridPowerSignedW : null,
    loadW: budgetFresh("acLoadPowerW") ? storedAcLoadPowerW : null,
    writtenW: context.get("gridWriteFeedback")?.[1]?.value,
    volts: lineVoltage.volts,
    ...gridBudgetCapability(nowTs, budgetFresh("batteryVoltage") ? batteryVoltage : NaN, C)
}) : C.HOUR_BUDGET_ENABLED && context.get("gridBudgetAccounting")?.hour === getHourStartTs(now)
    ? context.get("gridBudgetPlan") : null;
if (!waiting) {
    const fresh = key => nowTs - arrivals[key] >= 0 && nowTs - arrivals[key] <= 10000;
    decision = decideGrid({
        now, C, highVoltageSettings, batteryVoltage, consumedAhDeficit, hasGridPowerReading,
        storedGridPowerW, gridPowerSignedW, storedAcLoadPowerW, storedPvChargerPowerW,
        solarGenerationW, manualDischargeStopVoltage, previousGridSetpoint, storedExportGuard,
        solarForecastToday: flow.get("solarForecastToday"), solarForecastAdjusted: flow.get("solarForecastAdjusted"),
        freshGrid: fresh("gridPowerW"), freshLoad: fresh("acLoadPowerW"),
        lineVoltage, budgetPlan
    }, { manualDischarge, voltageLimitActive, forceChargeLimiterActive,
        forceChargeTierGuard: context.get("forceChargeTierGuard") });
    sendGridCurrentLimit = Number(context.get("gridCurrentLimitA")) !== decision.gridCurrentLimitA || hourRolledOver;
    context.set("gridCurrentLimitA", decision.gridCurrentLimitA);
    if (hasGridPowerReading) context.set("gridLastDecisionPowerW", gridPowerSignedW);
    context.set("forceChargeLimiterActive", decision.forceChargeLimiterActive);
    if (decision.forceChargeTierGuard || context.get("forceChargeTierGuard")) {
        context.set("forceChargeTierGuard", decision.forceChargeTierGuard);
    }
    context.set("boostActive", decision.boostActive);
    context.set("activeWindow", decision.windowName);
    context.set("voltageLimitActive", decision.voltageLimitActive);
    context.set("gridSetpoint", decision.finalGridSetpoint);
    context.set("manualDischarge", decision.manualDischarge);
    context.set("exportGuard", decision.exportGuard);
    node.status({ fill: "green", shape: "dot", text:
        `${decision.windowName} ${decision.finalGridSetpoint} W · ${decision.finalChargeCurrent} A DVCC · ${decision.gridCurrentLimitA} A AC` });
} else {
    node.status({ fill: "grey", shape: "ring", text: waiting });
}
