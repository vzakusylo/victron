//! @shared
const FEATURE_FLAG_MONITORING_MS = 86400000;

function featureRegistry() {
    return {
        'perf-output-stage-reuse': {
            id: 'perf-output-stage-reuse',
            title: 'Reuse grid dashboard formatting',
            description: 'Reuse unchanged reason text and defer dashboard snapshots until publication is eligible.',
            ownerPr: null,
            default: false,
            createdAt: '2026-12-14T23:05:00Z',
            checks: [
                { metric: 'gridBlocks.gridOutputStage syncMs/call', criterion: 'Compare against the OFF baseline over 24 h at matched cadence.' },
                { metric: 'Cadence, feedback and writes', criterion: 'Require no regression against the OFF baseline.' }
            ]
        },
        'dhw-blocked-state': {
            id: 'dhw-blocked-state',
            title: 'Show DHW blocked state',
            description: 'Distinguish blocked or aborted DHW from idle and active runs on the Heat Pump page.',
            ownerPr: null,
            default: false,
            createdAt: '2026-12-15T00:17:00Z',
            checks: [
                { metric: 'DHW status display', criterion: 'Over 24 h verify the display matches the DHW run state, including abort and restart.' },
                { metric: 'Heat-pump writes', criterion: 'Verify no change against the OFF baseline over 24 h.' }
            ]
        }
    };
}

function featureEnabled(id) {
    return (id === 'perf-output-stage-reuse' || id === 'dhw-blocked-state') && global.get('featureFlags')?.[id]?.enabled === true;
}

function featureFlagList(state, now) {
    return Object.values(featureRegistry()).map(flag => {
        const saved = state[flag.id];
        const deployedAt = saved?.deployedAt ?? now;
        const hours = Math.max(0, (now - deployedAt) / 3600000);
        const enabled = saved?.enabled === true;
        return { ...flag, deployedAt, hours, ageHours: Math.max(0, (now - Date.parse(flag.createdAt)) / 3600000), monitoring: hours < 24,
            enabledEarly: enabled && saved.changedAt - deployedAt < FEATURE_FLAG_MONITORING_MS,
            state: { enabled, changedAt: saved?.changedAt ?? null, changedBy: saved?.changedBy ?? null,
                reason: saved?.reason ?? null } };
    });
}
