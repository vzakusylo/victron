'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { compare } = require('../tools/gx/nr1-call-rate.js');

const at = 1800000000000;
const point = (minutes, calls, totalMs, since = at - 60000) => ({
    at: at + minutes * 60000, since, nodes: [{ name: 'Battery + Grid Controller', calls, totalMs }]
});

test('NR1 subtracts counters at the actual sampled endpoints rather than from reset or requested times', () => {
    const result = compare([point(0, 20, 4), point(20, 2900, 15000), point(10, 1100, 6000), point(30, 3200, 16000)],
        at + 60000, at + 21 * 60000);
    assert.equal(result.from, new Date(at + 10 * 60000).toISOString());
    assert.equal(result.to, new Date(at + 20 * 60000).toISOString());
    assert.deepEqual(result.measured, { callsPerSecond: 3, msPerCall: 5, functionCorePct: 1.5 });
    assert.ok(result.delta.functionCorePct < 0);
});

test('NR1 rejects an interior reset even when final totals exceed initial totals', () => {
    assert.throws(() => compare([point(0, 1000, 5000), point(10, 100, 500), point(20, 10000, 17000)],
        at, at + 20 * 60000), /reset perf counters/);
    assert.throws(() => compare([point(0, 1000, 5000), point(10, 1100, 5500, at), point(20, 10000, 17000)],
        at, at + 20 * 60000), /epoch changed/);
    assert.throws(() => compare([point(0, 1000, 5000), { ...point(10, 1500, 6500), nodes: [] }],
        at, at + 20 * 60000), /Missing or invalid/);
    assert.throws(() => compare([point(0, 1000, 5000), point(20, 10000, 17000)],
        at, at + 20 * 60000), /gap exceeds/);
});
