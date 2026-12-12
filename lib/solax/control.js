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

// previousW is the ramp baseline (last command, or last preview in Test mode); appliedW is the verified push
// actually inside the house CT. They differ only in Test mode, where nothing is written.
function solaxDecisionDetail({ mode, now, grid, state, floorBlocked, previousW = 0, appliedW = previousW }) {
    const fresh = (at, limit) => now - at >= 0 && now - at <= limit && Number.isFinite(at);
    const candidates = { tier: 0, shaving: 0, charge: 0, budget: 0 };
    let winner = null;
    const stop = reason => ({ watts: null, reason, candidates, winner });
    if (mode !== 'On') return stop(`control ${mode}`);
    if (!state?.online) return stop('offline');
    if (!fresh(state.at, SOLAX.staleMs)) return stop('stale telemetry');
    if (state.useMode !== SOLAX.selfUse) return stop('not Self Use');
    const hold = reason => ({ watts: 0, reason, candidates, winner });
    const batteryBlock = solaxBatteryBlock(state, floorBlocked);
    if (batteryBlock) return hold(batteryBlock);
    if (!SOLAX_NORMAL_RUN_MODES.includes(state.runMode)) return hold('inverter not Normal');
    if (!grid || !fresh(grid.at, SOLAX.gridFreshMs) || !Number.isFinite(grid.measuredW)) {
        return hold('missing, stale or invalid grid budget');
    }

    const magnitude = watts => Number.isFinite(watts) ? Math.max(0, Math.min(SOLAX.maxW, -watts)) : 0;
    const ramp = magnitude(previousW);
    const active = magnitude(appliedW);
    const unsupported = grid.measuredW + active;
    const tierValid = Number.isFinite(grid.tierW) && grid.tierW >= 0;
    const observed = fresh(grid.obsAt, SOLAX.gridFreshMs);
    const excess = Number.isFinite(grid.budgetW) && grid.budgetW >= 0
        ? grid.measuredW - grid.budgetW - SOLAX.marginW : NaN;
    if (grid.measuredW >= 0) {
        if (tierValid && unsupported > grid.tierW) candidates.tier = unsupported - grid.tierW + SOLAX.marginW;
        if (observed && Number.isFinite(grid.shavingW) && grid.shavingW > 0) {
            candidates.shaving = (grid.shavingW + active) / 2;
        }
        if (observed && grid.forceCharge === true && Number.isFinite(grid.batteryW) && grid.batteryW < -50 &&
            tierValid && unsupported >= grid.tierW - 300) candidates.charge = Math.min(-grid.batteryW, unsupported);
        if (excess > SOLAX.deadbandW) candidates.budget = active + excess;
        else if (excess >= -SOLAX.deadbandW) candidates.budget = active;
    }
    const strongest = Math.max(...Object.values(candidates));
    if (strongest > 0) winner = Object.keys(candidates).find(key => candidates[key] === strongest);
    // Quantize toward zero so a fractional request never commands more than asked.
    const target = Math.floor(strongest);
    const next = Math.max(ramp - SOLAX.stepW, Math.min(ramp + SOLAX.stepW, SOLAX.maxW, target));
    const watts = Math.round(-next);
    if (watts) return { watts, candidates, winner };
    return hold(Math.abs(excess) <= SOLAX.deadbandW ? 'inside deadband' : 'target at zero');
}

function solaxDecision(input) { return solaxDecisionDetail(input).watts; }

if (typeof module !== 'undefined') module.exports = { SOLAX, solaxDecision, solaxDecisionDetail, solaxBatteryBlock };
