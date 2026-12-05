'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze } = require('../tools/gx/memory-trend');

const sample = (atS, mib, cpuTicks = 20 * atS) => ({
    atS, rssKiB: mib * 1024, cpuTicks, memoryKiB: { RssAnon: (mib - 20) * 1024 }, adminTtfbMs: 10
});
const run = samples => analyze([{ hz: 100, durationS: 86400 }, ...samples]);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test('flat 24h series keeps only the last 12h and reports CPU, latency and sparse state files', () => {
    const samples = Array.from({ length: 145 }, (_, i) => sample(i * 600, 200));
    samples[0].rssKiB *= 4;
    samples[72].stateBytes = { 'context/keep.json': 1024 ** 2, 'context/removed.json': 20 };
    samples[144].stateBytes = { 'context/keep.json': 37 * 1024 ** 2 };
    const trend = run(samples);
    assert.equal(trend.observedHours, 24);
    assert.equal(trend.windowStartS, 43200);
    assert.equal(trend.rssMiB.slopePerHour, 0);
    assert.equal(trend.rssAnonMiB.growth, false);
    assert.equal(trend.cpuPctOfOneCore, 20);
    assert.deepEqual(trend.adminTtfbMs, { p50: 10, p95: 10 });
    assert.equal(trend.stateMiBByFile['context/keep.json'].slopePerHour, 3);
    assert.equal(trend.stateMiBByFile['context/removed.json'].slopePerHour, null);
});

test('linear leak above 2 MiB/h raises raw and baseline flags', () => {
    const trend = run(Array.from({ length: 49 }, (_, i) => sample(i * 1800, 200 + 1.5 * i)));
    near(trend.rssMiB.slopePerHour, 3);
    near(trend.rssAnonMiB.baselineTrend.slopePerHour, 3);
    assert.equal(trend.rssMiB.growth, true);
    assert.equal(trend.rssAnonMiB.baselineTrend.growth, true);
});

test('saw-tooth baseline is flat despite recurring allocation peaks', () => {
    const trend = run(Array.from({ length: 144 }, (_, i) => sample(i * 600, 180 + 20 * (i % 3))));
    assert.ok(trend.rssMiB.baseline.length >= 24);
    assert.ok(trend.rssMiB.baseline.every(p => p.value === 180));
    assert.equal(trend.rssMiB.baselineTrend.slopePerHour, 0);
});

test('CPU counter reset excludes the earlier process and the new warm-up hour', () => {
    const trend = run(Array.from({ length: 49 }, (_, i) =>
        i < 30 ? sample(i * 1800, 450) : sample(i * 1800, i < 32 ? 100 : 200, (i - 30) * 36000)));
    assert.equal(trend.restarts, 1);
    assert.equal(trend.windowStartS, 16 * 3600);
    assert.equal(trend.rssMiB.slopePerHour, 0);
    assert.equal(trend.cpuPctOfOneCore, 20);
});

test('F6 snapshots use their own clock, and a short sampler run has no trend', () => {
    const at = Date.UTC(2026, 11, 6);
    const snapshots = [0, 1, 2].map(i => ({ at: at + i * 3600000,
        memoryUsage: { heapUsed: (20 + i * 3) * 1024 ** 2 },
        contextSizes: [{ scope: 'flow', approxChars: i * 100 }, { scope: 'flow', approxChars: 10 }],
        nodes: [{ name: `node ${i}` }] }));
    const trend = analyze([{ hz: 100 }, sample(0, 100)], snapshots.reverse());
    assert.equal(trend.rssMiB.growth, null);
    assert.equal(trend.perf.memoryMiB.heapUsed.slopePerHour, 3);
    assert.equal(trend.perf.largestContextCharsByScope.flow.count, 2);
    assert.equal(trend.perf.largestContextCharsByScope.flow.slopePerHour, 100);
    assert.deepEqual(trend.perf.latestTopNodes, [{ name: 'node 2' }]);
});
