//! Pure dashboard fields for node 40, before the stateful DHW model is read.
function buildDashboardModel(now, settings, st, flag, rules, runtime, sequences, modeOf, runs, runsFailed) {
    const dev = (role) => { const d = st[role] || {}; return { state: d.state || 'UNKNOWN', age: d.lastData ? Math.round((now - d.lastData) / 1000) : null }; };
    return {
        updated: new Date(now).toISOString(),
        updatedMs: now,
        master: !!settings.master,
        pauseStandby: !!settings.pauseStandby,
        devices: { hp: dev('hp'), valve: dev('valve'), bypass: dev('bypass') },
        flag: { on: flag.on, since: flag.since, by: flag.by, maxMin: FLAG_MAX_MS / MIN },
        hold: HOLD,
        counts: { off: rules.filter((r) => modeOf(r.id) === 'off').length, dry: rules.filter((r) => modeOf(r.id) === 'dry').length, live: rules.filter((r) => modeOf(r.id) === 'live').length },
        rules: buildRuleViews(rules, runtime, sequences, modeOf, runs, runsFailed)
    };
}
