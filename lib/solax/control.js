const SOLAX = Object.freeze({
    ...(typeof SOLAX_WIRE_LIMITS === 'undefined' ? require('./protocol').SOLAX_WIRE_LIMITS : SOLAX_WIRE_LIMITS),
    stepW: 250, marginW: 300, deadbandW: 100,
    minPushSoc: 60, resumePushSoc: 62, minPushV: 370, resumePushV: 372, maxPlausibleV: 420,
    selfUse: 0, cadenceMs: 10000, staleMs: 30000, gridFreshMs: 10000
});
const SOLAX_NORMAL_RUN_MODES = Object.freeze([2, 20]);

function solaxBatteryBlock(state, floorBlocked) {
    if (!Number.isFinite(state.soc) || state.soc < 0 || state.soc > 100) return 'invalid SOC';
    if (state.soc <= (floorBlocked ? SOLAX.resumePushSoc : SOLAX.minPushSoc)) return 'low SOC';
    if (!Number.isFinite(state.batteryV) || state.batteryV < 0 || state.batteryV > SOLAX.maxPlausibleV) {
        return 'invalid battery voltage';
    }
    if (state.batteryV <= (floorBlocked ? SOLAX.resumePushV : SOLAX.minPushV)) return 'low battery voltage';
    return null;
}

function solaxDecisionDetail({ mode, now, grid, state, floorBlocked, previousW = 0 }) {
    const fresh = (at, limit) => now - at >= 0 && now - at <= limit && Number.isFinite(at);
    const stop = reason => ({ watts: null, reason });
    if (mode !== 'On') return stop(`control ${mode}`);
    if (!state?.online) return stop('offline');
    if (!fresh(state.at, SOLAX.staleMs)) return stop('stale telemetry');
    if (state.useMode !== SOLAX.selfUse) return stop('not Self Use');
    const hold = reason => ({ watts: 0, reason });
    const batteryBlock = solaxBatteryBlock(state, floorBlocked);
    if (batteryBlock) return hold(batteryBlock);
    if (!SOLAX_NORMAL_RUN_MODES.includes(state.runMode)) return hold('inverter not Normal');
    if (!grid || !fresh(grid.at, SOLAX.gridFreshMs) || !Number.isFinite(grid.measuredW) ||
        !Number.isFinite(grid.budgetW) || grid.budgetW < 0) return hold('missing, stale or invalid grid budget');

    const previous = Number.isFinite(previousW) ? Math.max(-SOLAX.maxW, Math.min(0, previousW)) : 0;
    const unwind = () => Math.min(0, previous + SOLAX.stepW);
    const excess = grid.measuredW - grid.budgetW - SOLAX.marginW;
    let target = previous;
    if (grid.measuredW < 0 || excess < -SOLAX.deadbandW) target = unwind();
    else if (excess > SOLAX.deadbandW) target = previous - Math.min(excess, SOLAX.stepW);
    const watts = Math.max(-SOLAX.maxW, Math.round(target));
    if (watts) return { watts };
    return hold(Math.abs(excess) <= SOLAX.deadbandW ? 'inside deadband' : 'target at zero');
}

function solaxDecision(input) { return solaxDecisionDetail(input).watts; }

if (typeof module !== 'undefined') module.exports = { SOLAX, solaxDecision, solaxDecisionDetail, solaxBatteryBlock };
