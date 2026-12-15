'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateChecks, gridLiveChecks } = require('../tools/gx/acceptance-checks');

const day = 86400000;
function window(start, sync, overrides = {}) {
    return {
        start, end: start + day,
        sampleTimes: Array.from({ length: 143 }, (_, i) => start + (i + 1) * 600000),
        callsPerSecond: 0.5, overTierFraction: 0.25,
        metrics: { node01SyncMsPerSecond: sync, cadenceP95Ms: 2000, sustainedRssGrowthBytes: 0 },
        coverage: Object.fromEntries(gridLiveChecks.map(({ metric }) => [metric, { valid: true }])),
        ...overrides
    };
}

test('requires a ten percent saving without cadence or RSS regression', () => {
    const baseline = window(0, 100);
    assert.equal(evaluateChecks(gridLiveChecks, window(day, 90), baseline).status, 'PASS');
    assert.equal(evaluateChecks(gridLiveChecks, window(day, 91), baseline).status, 'FAIL');
    const growing = window(day, 90);
    growing.metrics.sustainedRssGrowthBytes = 1;
    assert.equal(evaluateChecks(gridLiveChecks, growing, baseline).status, 'FAIL');
    assert.equal(evaluateChecks(gridLiveChecks, growing, null).status, 'FAIL');
    assert.equal(evaluateChecks(gridLiveChecks, { ...growing, sampleTimes: [] }, null).status, 'FAIL');
});

test('cannot pass with a coverage gap, missing metric or mismatched workload', () => {
    const baseline = window(0, 100);
    for (const observation of [window(day, 90, { sampleTimes: [] }),
        window(day, undefined), window(day, 90, { overTierFraction: 0 })]) {
        assert.equal(evaluateChecks(gridLiveChecks, observation, baseline).status, 'INCONCLUSIVE');
    }
    assert.equal(evaluateChecks(gridLiveChecks, window(day, 90)).status, 'INCONCLUSIVE');
    baseline.coverage.cadenceP95Ms = { valid: false };
    assert.equal(evaluateChecks(gridLiveChecks, window(day, 90), baseline).status, 'INCONCLUSIVE');
});

test('a percentage reduction requires a strictly positive baseline sync cost', () => {
    for (const reference of [0, -1]) {
        const result = evaluateChecks(gridLiveChecks, window(day, 0), window(0, reference));
        assert.equal(result.checks.find(check => check.metric === 'node01SyncMsPerSecond').status, 'INCONCLUSIVE');
        assert.equal(result.status, 'INCONCLUSIVE');
    }
});
