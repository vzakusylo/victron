const SOLAX = Object.freeze({
    ...(typeof SOLAX_WIRE_LIMITS === 'undefined' ? require('./protocol').SOLAX_WIRE_LIMITS : SOLAX_WIRE_LIMITS),
    stepW: 250, marginW: 300, chargeMarginMultiplier: 2, deadbandW: 100,
    minChargeC: 5, maxChargeSoc: 95, minPushSoc: 20,
    selfUse: 0, normal: 2, cadenceMs: 10000, staleMs: 30000, gridFreshMs: 10000
});

function solaxDecision({ mode, now, grid, state, packC, previousW = 0 }) {
    const fresh = (at, limit) => now - at >= 0 && now - at <= limit && Number.isFinite(at);
    if (mode !== 'On' || !state?.online ||
        !fresh(state.at, SOLAX.staleMs) || state.useMode !== SOLAX.selfUse ||
        state.runMode !== SOLAX.normal || !Number.isFinite(state.soc) || state.soc < 0 || state.soc > 100 ||
        !grid || !fresh(grid.at, SOLAX.gridFreshMs) || !Number.isFinite(grid.measuredW) ||
        !Number.isFinite(grid.budgetW) || grid.budgetW < 0) return null;

    const canCharge = Number.isFinite(packC) && packC >= SOLAX.minChargeC && state.soc < SOLAX.maxChargeSoc;
    const unwind = () => Math.sign(previousW) * Math.max(0, Math.abs(previousW) - SOLAX.stepW);
    const excess = grid.measuredW - grid.budgetW - SOLAX.marginW;
    let target = previousW;
    if (grid.measuredW < 0 && previousW < 0) target = unwind();
    else if (excess > SOLAX.deadbandW) target = previousW - Math.min(excess, SOLAX.stepW);
    else if (excess < -SOLAX.deadbandW) {
        target = canCharge && grid.budgetW - grid.measuredW > SOLAX.chargeMarginMultiplier * SOLAX.marginW
            ? previousW + SOLAX.stepW : unwind();
    }
    if ((target > 0 && !canCharge) || (target < 0 && state.soc <= SOLAX.minPushSoc)) return null;
    return Math.max(-SOLAX.maxW, Math.min(SOLAX.maxW, Math.round(target))) || null;
}

if (typeof module !== 'undefined') module.exports = { SOLAX, solaxDecision };
