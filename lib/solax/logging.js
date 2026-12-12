function solaxSupportFields(grid, decision, at) {
    const number = value => Number.isFinite(value) ? value : null;
    const limit = (typeof SOLAX === 'undefined' ? require('./control').SOLAX : SOLAX).gridFreshMs;
    // A polled decision carries its evaluation time; judge its observation against that, not publication time.
    if (Number.isFinite(decision?.at)) at = decision.at;
    const observed = Number.isFinite(grid?.obsAt) && at >= grid.obsAt && at - grid.obsAt <= limit;
    const vicBatW = observed ? number(grid.batteryW) : null;
    const vicState = vicBatW === null ? 'n/a' : grid.shavingW > 0 ? 'shaving'
        : grid.forceCharge ? 'force-charge' : vicBatW < -50 ? 'charging' : 'idle';
    return { tierW: number(grid?.tierW), vicBatW, vicState,
        candidates: decision.candidates ?? { tier: null, shaving: null, charge: null, budget: null },
        winner: decision.winner ?? null };
}

function solaxLogLine(s, grid, decision, previewW) {
    const n = value => Number.isFinite(value) ? value : '-';
    const delivered = typeof solaxDeliveredW === 'undefined' ? require('./protocol').solaxDeliveredW : solaxDeliveredW;
    const { tierW, vicBatW, vicState, candidates: c, winner } = solaxSupportFields(grid, decision, Date.now());
    const power = decision.watts === 0 ? `0 W hold (${decision.reason})`
        : Number.isFinite(decision.watts) ? `${decision.watts} W` : `no command (${decision.reason})`;
    const preview = Number.isFinite(previewW) ? ` preview=${previewW} W` : '';
    const deliveredW = Object.hasOwn(s, 'deliveredW') ? s.deliveredW : delivered(s);
    return `SolaX grid=${n(s.gridV)} V/${n(s.gridA)} A/${n(s.hz)} Hz delivered=${n(deliveredW)} W inverter=${n(s.inverterW)} W ` +
        `battery=${n(s.batteryV)} V/${n(s.batteryA)} A/${n(s.batteryW)} W SOC=${n(s.soc)}% ` +
        `use=${n(s.useMode)} run=${n(s.runMode)} remote=${n(s.remoteMode)} finish=${n(s.finish)} ` +
        `target/rawReal=${n(s.targetW)}/${n(s.realW)} W control=${s.mode} ` +
        `tierW=${n(tierW)} vicBatW=${n(vicBatW)} vicState=${vicState} ` +
        `tier/shaving/charge/budget=${n(c.tier)}/${n(c.shaving)}/${n(c.charge)}/${n(c.budget)} W winner=${winner ?? '-'} ` +
        `measured/budget=${n(grid?.measuredW)}/${n(grid?.budgetW)} W decision=${power}${preview}`;
}

if (typeof module !== 'undefined') module.exports = { solaxLogLine, solaxSupportFields };
