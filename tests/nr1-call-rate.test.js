'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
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

test('NR1 reports sync time separately without changing the historical elapsed comparison', () => {
    const first = point(0, 100, 1000), last = point(10, 200, 7000);
    assert.equal(compare([first, last], at, last.at).sync, undefined);
    first.nodes[0].syncMs = 10;
    last.nodes[0].syncMs = 40;
    const result = compare([first, last], at, last.at);
    assert.deepEqual(result.sync, { totalMs: 30, msPerCall: 0.3, coreTimePct: 0.005 });
    assert.equal(result.measured.msPerCall, 60);
    last.nodes[0].syncMs = 5;
    assert.throws(() => compare([first, last], at, last.at), /reset sync counters/);
});

test('NR1 CLI combines two UTC daily files into one measurement across midnight', t => {
    const dir = mkdtempSync(join(tmpdir(), 'nr1-call-rate-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const midnight = Date.UTC(2026, 11, 7);
    const source = [join(dir, 'before.jsonl'), join(dir, 'after.jsonl')];
    for (let i = 0; i < source.length; i++) {
        const row = { ...point(0, 1000 + 1800 * i, 5000 + 9000 * i, midnight - 600000),
            at: midnight + (i * 2 - 1) * 300000 };
        writeFileSync(source[i], JSON.stringify(row) + '\n');
    }
    const output = JSON.parse(execFileSync(process.execPath, [require.resolve('../tools/gx/nr1-call-rate.js'),
        '2026-12-06T23:50:00Z', '2026-12-07T00:10:00Z', ...source], { encoding: 'utf8' }));
    assert.equal(output.samples, 2);
    assert.deepEqual(output.measured, { callsPerSecond: 3, msPerCall: 5, functionCorePct: 1.5 });
});
