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
            ],
            acceptance: {
                windowMs: FEATURE_FLAG_MONITORING_MS,
                baseline: 'matched-off-window',
                checks: [
                    { metric: 'gridOutputStageSyncMsPerCall', source: ['perf', 'gridBlocks', 'gridOutputStage'], maxRatio: 1 },
                    { metric: 'node01SyncMsPerSecond', source: ['perf', 'nodes'], maxRatio: 1 },
                    { metric: 'cadenceP95Ms', source: ['grid'], maxRatio: 1 },
                    { metric: 'sustainedRssGrowthBytes', source: ['perf', 'memoryUsage', 'rss'], maxValue: 0 },
                    { metric: 'setpointFeedbackFailures', source: ['quick', 'setpoint'], maxValue: 0, baselineMustPass: true }
                ]
            }
        },
        'perf-grid-hour-window': {
            id: 'perf-grid-hour-window',
            title: 'Optimize hourly grid sample windows',
            description: 'Use ordered-prefix expiry for retained hourly planner samples, with exact filtering when state ordering is unverified.',
            ownerPr: null,
            default: false,
            createdAt: '2026-12-20T00:00:00Z',
            checks: [
                { metric: 'Matched OFF baseline', criterion: 'Before enabling, verify 24 h of healthy OFF performance logs at the same revision and cadence.' },
                { metric: 'Planner cost', criterion: 'After warmup, alternate fixed and mixed OFF/ON replays; require lower median paired planGridHour cost with no command or retained-sample divergence.' },
                { metric: 'Cadence and memory', criterion: 'Over 24 h require no cadence regression, no sustained RSS growth, and no increase in stale samples.' },
                { metric: 'Feedback and commands', criterion: 'Over 24 h require zero new setpoint feedback failures and exact command parity with OFF.' }
            ],
            acceptance: {
                windowMs: FEATURE_FLAG_MONITORING_MS,
                baseline: 'matched-off-window',
                checks: [
                    { metric: 'planGridHourSyncMsPerCall', source: ['perf', 'gridBlocks', 'planGridHour'], maxRatio: 1 },
                    { metric: 'node01SyncMsPerSecond', source: ['perf', 'nodes'], maxRatio: 1 },
                    { metric: 'cadenceP95Ms', source: ['grid'], maxRatio: 1 },
                    { metric: 'sustainedRssGrowthBytes', source: ['perf', 'memoryUsage', 'rss'], maxValue: 0 },
                    { metric: 'setpointFeedbackFailures', source: ['quick', 'setpoint'], maxValue: 0, baselineMustPass: true }
                ]
            }
        },
        'grid-stage-timing': {
            id: 'grid-stage-timing',
            title: 'Grid controller stage timing',
            description: 'Record exclusive admission, early exit, second tick and decision durations in performance snapshots.',
            ownerPr: 328,
            default: false,
            createdAt: '2026-12-16T19:00:00Z',
            checks: [
                { metric: 'OFF baseline', criterion: 'Verify 24 h of healthy performance logs, revision, flags, cadence and feedback before activation.' },
                { metric: 'ON trial', criterion: 'Collect 24 h of exclusive counters. Stop on cadence regression, new feedback failures or sustained RSS growth.' }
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
        },
        'h9-history-gaps': {
            id: 'h9-history-gaps',
            title: 'Record additional DHW history',
            description: 'Record DHW blocked and restore status in the existing heat pump history.',
            ownerPr: null,
            default: false,
            createdAt: '2026-12-15T02:20:25Z',
            checks: [
                { metric: 'Daily history bytes', criterion: 'At most 10% growth versus a matched 24 h OFF window, including the current plain file.' },
                { metric: 'History write errors', criterion: 'Zero write errors over 24 h.' },
                { metric: 'OFF output', criterion: 'Byte-identical to master goldens with the flag OFF.' }
            ]
        },
        'dhw-restore-status': {
            id: 'dhw-restore-status',
            title: 'DHW restore status',
            description: 'Show independent read-back status for the heating valve, curve and DP 2 after DHW.',
            ownerPr: null,
            default: false,
            createdAt: '2026-12-15T00:24:21Z',
            checks: [
                { metric: 'Heat-pump writes', criterion: 'Verify no change against the OFF baseline over 24 h.' },
                { metric: 'DHW restore status', criterion: 'Over 24 h verify valve, heating curve and DP 2 statuses against device feedback.' }
            ]
        },
        'omarchy-payback-history': {
            id: 'omarchy-payback-history',
            title: 'Omarchy Payback history',
            description: 'Read fresh Payback aggregates from Omarchy, with local history as fallback.',
            ownerPr: null,
            default: false,
            createdAt: '2026-12-15T02:04:11Z',
            checks: [
                { metric: 'GX artifact readability', criterion: 'Before enabling, open the final published artifact for reading as the GX Node-RED service user and require success.' },
                { metric: 'Payback parity', criterion: 'Over 24 h, compare identical history/settings snapshots: at most one displayed rounding unit of numeric difference and exact nonnumeric agreement.' },
                { metric: 'Payback GX CPU', criterion: 'Over matched 24 h windows, require lower GX Payback CPU with artifact hits than with the flag OFF.' },
                { metric: 'Control tick delay', criterion: 'Require zero added control tick delays over 24 h, including a simulated LAN outage.' }
            ]
        },
        'hp-local-sensor-retry': {
            id: 'hp-local-sensor-retry',
            title: 'Retry local heat-pump sensor reads',
            description: 'Use bounded retries, strict raw-DP/cache validation, and per-sensor warning recovery for local sensor reads.',
            ownerPr: null,
            default: false,
            createdAt: '2026-12-18T00:00:00Z',
            checks: [
                { metric: 'OFF baseline', criterion: 'Before enabling, compare a matched 24 h OFF window of local sensor readings, freshness, warnings, and heat-pump writes; require no unexplained regression.' },
                { metric: 'Read lifecycle', criterion: 'Verify a transient connection error can recover within the wake retry budget, collection remains bounded to 6 s, and sockets and locks are cleaned up.' },
                { metric: 'Battery-only PIR report', criterion: 'Verify valid battery DPs remain cached without advancing PIR freshness or clearing a PIR warning.' }
            ]
        },
        'hp-external-curves': {
            id: 'hp-external-curves',
            title: 'External heating and boiler curves (locked)',
            description: 'Reserved for verified external control. The original controller remains in charge.',
            ownerPr: null,
            default: false,
            enableBlocked: 'External curves require verified pump handover and independent recovery.',
            createdAt: '2026-12-31T19:00:00Z',
            checks: [
                { metric: 'OFF baseline', criterion: '24 h healthy OFF plus representative heating, boiler and defrost cycles.' },
                { metric: 'Handover', criterion: 'Prove fixed target staging, physical read-back and restart recovery.' },
                { metric: 'Rollback', criterion: 'Verify local lease expiry, Omarchy disable and restoration of the saved settings.' }
            ]
        }
    };
}

function featureEnabled(id) {
    return (id === 'grid-stage-timing' || id === 'perf-grid-hour-window' || id === 'perf-output-stage-reuse' || id === 'dhw-blocked-state' || id === 'dhw-restore-status' ||
        id === 'omarchy-payback-history' || id === 'h9-history-gaps' || id === 'hp-local-sensor-retry') &&
        global.get('featureFlags')?.[id]?.enabled === true;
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
