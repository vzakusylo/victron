'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
process.env.TZ = 'Europe/Oslo';
const { verifyRun, benchmark, attribution, compareWindowOptimization } = require('../tools/perf/bench-grid-replay');

test('fixed replay excludes warm-up and counts each timed block once', () => {
    const [report, second] = benchmark('fixed', 2);
    assert.equal(report.trace, second.trace);
    assert.deepEqual(report.inputs, {
        'grid-power': 2400, 'ac-load-power': 600, 'grid-live-second': 600, 'grid-control-tick': 300
    });
    assert.equal(report.calls, 3900);
    assert.equal(report.blocks.planGridHour.calls, 600);
    assert.equal(report.blocks.gridLiveAppend.calls, 600);
    assert.equal(report.blocks.gridOutputStage.calls, 300);
    assert.equal(report.blocks.advanceGridTracking.calls, 300);
    assert.equal(report.blocks.gridLiveHourClose.calls, 0);
    const accounted = Object.values(report.blocks).reduce((ms, b) => ms + b.syncMs, report.residualMs);
    assert.ok(Math.abs(accounted - report.syncMs) < 1e-8);
    assert.equal(report.syncMsPerSecond, report.syncMs / 600);
});

test('mixed replay exercises stale CT recovery, the tier and hour close reproducibly', () => {
    const [first, second] = benchmark('mixed', 2);
    assert.equal(first.inputs['battery-voltage'], 60);
    assert.equal(first.inputs['battery-consumed-ah'], 60);
    assert.equal(first.inputs['grid-control-tick'], 300);
    assert.equal(first.inputs['grid-power'], 940);
    assert.equal(first.calls, 2560);
    assert.ok(first.overTierSeconds > 0);
    assert.equal(first.staleSeconds, 15);
    assert.equal(first.blocks.gridLiveHourClose.calls, 1);
    assert.ok(first.commands > 0 && first.transitions > 1);
    assert.equal(first.trace, second.trace);
    first.blocks.gridLiveHourClose.calls = 0;
    assert.throws(() => verifyRun(first), /hour close/);
});

test('hour-window optimization preserves commands and retained samples in fixed and mixed replays', () => {
    for (const workload of ['fixed', 'mixed']) {
        const report = compareWindowOptimization(workload, 2);
        assert.equal(report.pairs.length, 2);
        assert.ok(Number.isFinite(report.medianDeltaMsPerCall));
        assert.ok(Number.isFinite(report.madDeltaMsPerCall));
    }
});

test('attribution reconciles exclusive costs and reports paired overhead for both workloads', () => {
    for (const workload of ['fixed', 'mixed']) {
        const [r] = attribution(workload, 1);
        assert.equal(r.blocks.gridSecondStage.calls, 600);
        assert.equal(r.blocks.gridDecisionStage.calls, workload === 'fixed' ? 300 : 304);
        assert.equal(r.syncMsPerSecond - r.baselineMsPerSecond, r.overheadMsPerSecond);
        const costs = r.ranking.map(k => r.blocks[k].syncMsPerSecond);
        assert.deepEqual(costs, [...costs].sort((a, b) => b - a));
        assert.ok(Math.abs(costs.reduce((a, b) => a + b, r.residualMsPerSecond) - r.syncMsPerSecond) < 1e-8);
    }
});

test('24 h collection rejects gaps, resets, partial coverage and stale OFF counters', () => {
    const { summarize } = require('../tools/perf/grid-replay-timing');
    const sample = i => ({
        at: 1800000000000 + i * 600000, since: 1799999999000, pid: 123,
        nodes: [{ name: 'Battery + Grid Controller', calls: i * 3, syncMs: i * 12 }],
        gridBlocks: { gridAdmission: { calls: i * 2, syncMs: i },
            gridEarlyReturn: { calls: i, syncMs: i }, gridSecondStage: { calls: i, syncMs: i },
            gridDecisionStage: { calls: i, syncMs: i } }
    });
    const rows = Array.from({ length: 145 }, (_, i) => sample(i));
    assert.equal(summarize([...rows, sample(3)]).seconds, 86400);
    assert.equal(summarize(rows).collected24h, true);
    assert.equal(summarize(rows.slice(1)).collected24h, false);
    const partial = sample(2);
    partial.gridBlocks.gridAdmission.calls--;
    assert.deepEqual(summarize([sample(1), partial, sample(5)]).reasons, { stageCoverage: 1, gap: 1 });
    for (const last of [sample(4), { ...sample(2), pid: 1 }, { ...sample(2), since: 1 },
        { ...sample(2), gridBlocks: sample(1).gridBlocks }, { ...sample(2), gridBlocks: sample(0).gridBlocks }]) {
        assert.equal(summarize([sample(1), last]).seconds, 0);
    }
});
