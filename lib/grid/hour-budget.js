//! Pure hourly import planner. Elapsed seconds and samples are supplied by the controller.
function gridBudgetPercentile(samples) {
    if (!samples.length) return 0;
    const sorted = samples.slice().sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * 0.9) - 1];
}

function gridBudgetWindowOrdered(samples, second) {
    if (!Array.isArray(samples)) return true;
    let last = -Infinity;
    for (const sample of samples) {
        const at = sample?.[0];
        if (!Number.isFinite(at) || at < last || at > second) return false;
        last = at;
    }
    return true;
}

function gridBudgetWindow(samples, cutoff, ordered) {
    if (!samples) return [];
    if (!ordered) return samples.filter(([at]) => at > cutoff);
    let first = 0;
    while (first < samples.length && samples[first][0] <= cutoff) first++;
    return samples.slice(first);
}

function planGridHour(previous, input, C, optimizeWindow = false) {
    const { second, allowanceWh, usedWh, measuredW, writtenW, loadW, inverterMaxW, saturated, volts } = input;
    if (previous?.second === second) return previous;
    const leftS = Math.max(1, 3600 - second);
    const leftWh = allowanceWh - usedWh;
    const stale = !Number.isFinite(measuredW);
    const orderProof = optimizeWindow ? Symbol.for('victron.grid-hour-window.ordered-plan') : null;
    const previousOrdered = optimizeWindow && Number.isFinite(second) && (!previous ||
        Number.isFinite(previous.second) && second >= previous.second &&
        (previous[orderProof] === true || (gridBudgetWindowOrdered(previous.load, second) &&
            gridBudgetWindowOrdered(previous.grid, second))));
    let load, grid;
    if (optimizeWindow) {
        load = gridBudgetWindow(previous?.load || [], second - C.HOUR_BUDGET_LOAD_WINDOW_S, previousOrdered);
        grid = gridBudgetWindow(previous?.grid || [], second - C.HOUR_BUDGET_GRID_WINDOW_S, previousOrdered);
    } else {
        load = (previous?.load || []).filter(([at]) => at > second - C.HOUR_BUDGET_LOAD_WINDOW_S);
        grid = (previous?.grid || []).filter(([at]) => at > second - C.HOUR_BUDGET_GRID_WINDOW_S);
    }
    if (Number.isFinite(loadW)) load.push([second, loadW]);
    if (!stale) grid.push([second, Math.max(0, measuredW)]);
    const update = !previous || second - previous.projectedAt >= C.HOUR_BUDGET_PROJECTION_S;
    const recentLoadW = update ? gridBudgetPercentile(load.map(([, watts]) => watts)) : previous.recentLoadW;
    const capW = volts * C.GRID_CURRENT_MAX_A;
    const floorW = Math.min(capW, Math.max(C.MIN_GRID_SETPOINT, recentLoadW - inverterMaxW));
    const reserveWh = floorW * leftS / 3600;
    const spareWh = Math.max(0, leftWh - reserveWh);
    const plannedW = Math.round(Math.min(capW, floorW + spareWh * 3600 / leftS));
    const missW = !stale && Number.isFinite(writtenW) ? Math.max(0, measuredW - writtenW) : 0;
    const consecutive = previous?.second === second - 1;
    const missSeconds = missW > C.HOUR_BUDGET_MISS_W ? (consecutive ? previous.missSeconds : 0) + 1 : 0;
    const missWh = missW > 0 ? (consecutive ? previous.missWh : 0) + missW / 3600 : 0;
    const miss = missSeconds > C.HOUR_BUDGET_MISS_S;
    const sat = missW > 0 && saturated;
    const correction = miss && !sat ? Math.min(C.HOUR_BUDGET_CORRECTION_MAX_W,
        missWh * 3600 / C.HOUR_BUDGET_CORRECTION_S) : 0;
    const projectedEndWh = update ? usedWh + gridBudgetPercentile(grid.map(([, watts]) => watts)) * leftS / 3600
        : previous.projectedEndWh;
    const risk = projectedEndWh > allowanceWh;
    const overSince = projectedEndWh > allowanceWh * (1 + C.HOUR_BUDGET_RISK_PCT / 100)
        ? previous?.overSince ?? second : null;
    const tight = stale || risk || leftWh <= reserveWh;
    const targetW = Math.round(stale || leftWh <= reserveWh ? floorW : Math.max(floorW, plannedW - correction));
    const plan = { second, allowanceWh, usedWh, leftWh, floorW, reserveWh, spareWh, plannedW, targetW,
        measuredW, writtenW, missW, missWh, missSeconds, recentLoadW, load, grid, projectedEndWh,
        projectedAt: update ? second : previous.projectedAt, overSince,
        riskAlert: overSince != null && second - overSince > C.HOUR_BUDGET_RISK_S,
        flags: [miss && 'MISS', sat && 'SAT', stale && 'STALE', risk && 'RISK'].filter(Boolean),
        tight };
    if (previousOrdered) Object.defineProperty(plan, orderProof, { value: true });
    return plan;
}

function gridBudgetCurrentLimit(plan, writtenW, volts, C) {
    if (!Number.isFinite(writtenW)) return 1;
    const watts = plan.tight ? writtenW * (1 + C.HOUR_BUDGET_TIGHT_PCT / 100)
        : Math.max(writtenW * (1 + C.GRID_CURRENT_HEADROOM_PCT / 100),
            writtenW + plan.spareWh * 3600 / C.HOUR_BUDGET_GRID_WINDOW_S);
    return Math.max(1, Math.min(C.GRID_CURRENT_MAX_A, Math.ceil(watts / gridCurrentVoltage(volts, C) * 10) / 10));
}

function checkGridHour(hour, verified) {
    if (hour.restartGapSeconds > 0 && hour.usedWh - (hour.restartGapWh || 0) <= hour.allowanceWh) {
        return { status: "UNVERIFIED", reason: "estimated restart gap" };
    }
    if (hour.usedWh <= hour.allowanceWh) return { status: verified ? "PASS" : "UNVERIFIED", reason: "" };
    const reason = hour.satSeconds ? "battery/inverter limit" : hour.staleSeconds ? "stale meter" : "controller miss";
    return { status: "FAIL", reason };
}
