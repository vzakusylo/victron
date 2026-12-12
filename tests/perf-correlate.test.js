'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { correlate } = require('../tools/perf/correlate');

const at = Date.UTC(2026, 11, 12);
const stamp = sec => new Date(at + sec * 1000).toISOString();
const sample = (atS, cpuTicks, rssKiB) => ({ at: at + atS * 1000, atS, pid: 12, cpuTicks, rssKiB });
const points = [{ hz: 100 }, sample(0, 100, 40), sample(60, 700, 41), sample(120, 3100, 50), sample(180, 3700, 45)];
const point = (sec, syncMs, extra = {}) => ({ at: at + sec * 1000, since: at, pid: 12,
    nodes: [{ name: 'Grid', syncMs, totalMs: 50000 }], ...extra });

test('correlation ranks interval sync deltas and aligns CPU and RSS peaks inside each window', () => {
    const snapshots = [point(0, 100), point(120, 800, { nodes: [
        { name: 'Grid', syncMs: 800, totalMs: 100000 }, { name: 'SolaX', syncMs: 5, totalMs: 90000 }
    ] }), point(180, 2, { since: at + 130000 })];
    const [window, reset] = correlate(points, snapshots.reverse());
    assert.deepEqual(window.nodes, [{ name: 'Grid', syncMs: 700 }, { name: 'SolaX', syncMs: 5 }]);
    assert.deepEqual(window.process, { samples: 3, from: stamp(0), to: stamp(120), cpuPct: 25,
        cpuPeak: { pct: 40, from: stamp(60), to: stamp(120) },
        rssPeak: { at: stamp(120), kib: 50 }, rssDeltaKiB: 10 });
    assert.match(reset.skipped, /epoch/);
});

test('correlation does not guess legacy clocks, match a different PID or use elapsed time in place of sync time', () => {
    assert.throws(() => correlate([points[0], { ...points[1], at: undefined }, points[2]], []), /updated sampler/);
    assert.throws(() => correlate(points, [point(0, 1), point(120, 4, { pid: 42 })]), /process does not match/);
    assert.throws(() => correlate(points, [point(0, 1), point(120)]), /Missing or reset/);
    assert.throws(() => correlate(points, [point(1, 1), point(119, 5)]), /fewer than two/);
    assert.throws(() => correlate([points[0], points[1], { ...points[2], at: points[2].at + 5000 }], []), /clock change/);
});
