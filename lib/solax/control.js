const SOLAX = Object.freeze({
    ...(typeof SOLAX_WIRE_LIMITS === 'undefined' ? require('./protocol').SOLAX_WIRE_LIMITS : SOLAX_WIRE_LIMITS),
    stepW: 250, marginW: 300, chargeMarginMultiplier: 2, deadbandW: 100,
    minChargeC: 5, maxChargeSoc: 95, minPushSoc: 20,
    selfUse: 0, normal: 2, cadenceMs: 10000, staleMs: 30000, gridFreshMs: 10000
});

function solaxDecisionDetail({ mode, now, grid, state, packC, previousW = 0 }) {
    const fresh = (at, limit) => now - at >= 0 && now - at <= limit && Number.isFinite(at);
    const stop = reason => ({ watts: null, reason });
    if (mode !== 'On') return stop(`control ${mode}`);
    if (!state?.online) return stop('offline');
    if (!fresh(state.at, SOLAX.staleMs)) return stop('stale telemetry');
    if (state.useMode !== SOLAX.selfUse) return stop('not Self Use');
    if (state.runMode !== SOLAX.normal) return stop('inverter not Normal');
    if (!Number.isFinite(state.soc) || state.soc < 0 || state.soc > 100) return stop('invalid SOC');
    if (!grid || !fresh(grid.at, SOLAX.gridFreshMs) || !Number.isFinite(grid.measuredW) ||
        !Number.isFinite(grid.budgetW) || grid.budgetW < 0) return stop('missing, stale or invalid grid budget');

    const chargeBlock = !Number.isFinite(packC) ? 'unknown pack temperature'
        : packC < SOLAX.minChargeC ? 'cold pack' : state.soc >= SOLAX.maxChargeSoc ? 'high SOC' : null;
    const chargeHeadroom = grid.budgetW - grid.measuredW > SOLAX.chargeMarginMultiplier * SOLAX.marginW;
    const unwind = () => Math.sign(previousW) * Math.max(0, Math.abs(previousW) - SOLAX.stepW);
    const excess = grid.measuredW - grid.budgetW - SOLAX.marginW;
    let target = previousW;
    if (grid.measuredW < 0 && previousW < 0) target = unwind();
    else if (excess > SOLAX.deadbandW) target = previousW - Math.min(excess, SOLAX.stepW);
    else if (excess < -SOLAX.deadbandW) {
        target = !chargeBlock && chargeHeadroom ? previousW + SOLAX.stepW : unwind();
    }
    if (target > 0 && chargeBlock) return stop(chargeBlock);
    if (target < 0 && state.soc <= SOLAX.minPushSoc) return stop('low SOC');
    const watts = Math.max(-SOLAX.maxW, Math.min(SOLAX.maxW, Math.round(target)));
    if (watts) return { watts };
    return stop(chargeHeadroom && chargeBlock ? chargeBlock
        : Math.abs(excess) <= SOLAX.deadbandW ? 'inside deadband' : 'target at zero');
}

function solaxDecision(input) { return solaxDecisionDetail(input).watts; }

if (typeof module !== 'undefined') module.exports = { SOLAX, solaxDecision, solaxDecisionDetail };
