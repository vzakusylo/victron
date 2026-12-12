function solaxLogLine(s, grid, decision, previewW) {
    const n = value => Number.isFinite(value) ? value : '-';
    const power = decision.watts === 0 ? `0 W hold (${decision.reason})`
        : Number.isFinite(decision.watts) ? `${decision.watts} W` : `no command (${decision.reason})`;
    const preview = Number.isFinite(previewW) ? ` preview=${previewW} W` : '';
    return `SolaX grid=${n(s.gridV)} V/${n(s.gridA)} A/${n(s.hz)} Hz inverter=${n(s.inverterW)} W ` +
        `battery=${n(s.batteryV)} V/${n(s.batteryA)} A/${n(s.batteryW)} W SOC=${n(s.soc)}% ` +
        `use=${n(s.useMode)} run=${n(s.runMode)} remote=${n(s.remoteMode)} finish=${n(s.finish)} ` +
        `target/real=${n(s.targetW)}/${n(s.realW)} W control=${s.mode} ` +
        `measured/budget=${n(grid?.measuredW)}/${n(grid?.budgetW)} W decision=${power}${preview}`;
}

if (typeof module !== 'undefined') module.exports = { solaxLogLine };
