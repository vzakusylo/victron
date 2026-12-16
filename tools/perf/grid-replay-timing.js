'use strict';

// Supply one verified deployment's performance JSONL on stdin, starting after flag activation.
// Output aggregates only. This never connects to a device or changes a flag.
const assert = require('node:assert/strict');
const keys = ['gridAdmission', 'gridEarlyReturn', 'gridDecisionStage', 'gridSecondStage',
    'planGridHour', 'gridOutputStage', 'advanceGridTracking', 'gridLiveAppend',
    'gridLiveHighResolution', 'gridLiveHourClose'];

function delta(a, b) {
    if (![a, b].every(x => Number.isSafeInteger(x?.calls) && x.calls >= 0 &&
        Number.isFinite(x.syncMs) && x.syncMs >= 0)) return null;
    if (a.calls > b.calls || a.syncMs > b.syncMs) return null;
    return { calls: b.calls - a.calls, ms: b.syncMs - a.syncMs };
}

function interval(a, b) {
    const seconds = (b.at - a.at) / 1000;
    if (!(seconds > 0 && seconds <= 900)) return { reason: 'gap' };
    if (!Number.isInteger(a.pid) || a.pid !== b.pid ||
        !Number.isFinite(a.since) || a.since !== b.since || a.since > a.at) return { reason: 'epoch' };
    const node = r => r.nodes?.find(n => n.name === 'Battery + Grid Controller');
    const total = delta(node(a), node(b));
    if (!total?.calls) return { reason: 'nodeCounter' };
    const blocks = {};
    for (const key of keys) {
        // Optional chart events can first appear part way through an epoch.
        const read = r => r.gridBlocks?.[key] ?? { calls: 0, syncMs: 0 };
        const d = delta(read(a), read(b));
        if (!d) return { reason: 'blockCounter' };
        blocks[key] = d;
    }
    // OFF snapshots can retain old counters. Require full coverage of new invocations.
    const { gridAdmission: admitted, gridEarlyReturn: early, gridDecisionStage: decisions,
        gridSecondStage: secondsOnly } = blocks;
    if (!decisions.calls || admitted.calls + early.calls !== total.calls ||
        decisions.calls + secondsOnly.calls !== admitted.calls) return { reason: 'stageCoverage' };
    const residual = total.ms - Object.values(blocks).reduce((sum, d) => sum + d.ms, 0);
    if (residual < -0.02) return { reason: 'overlap' }; // counters are rounded to 0.001 ms at each endpoint
    return { seconds, total, blocks };
}

function summarize(rows) {
    const unique = new Map();
    for (const row of rows) {
        assert.ok(Number.isSafeInteger(row.at) && row.at > 0, 'invalid timestamp');
        if (unique.has(row.at)) assert.deepEqual(row, unique.get(row.at), 'conflicting samples');
        unique.set(row.at, row);
    }
    const samples = [...unique.values()].sort((a, b) => a.at - b.at);
    let seconds = 0, calls = 0, syncMs = 0, rejected = 0;
    const reasons = {};
    const totals = Object.fromEntries(keys.map(k => [k, 0]));
    for (let i = 1; i < samples.length; i++) {
        const part = interval(samples[i - 1], samples[i]);
        if (part.reason) {
            rejected++;
            reasons[part.reason] = (reasons[part.reason] ?? 0) + 1;
            continue;
        }
        seconds += part.seconds;
        calls += part.total.calls;
        syncMs += part.total.ms;
        for (const key of keys) totals[key] += part.blocks[key].ms;
    }
    const rate = ms => seconds ? ms / seconds : null;
    const residual = syncMs - Object.values(totals).reduce((sum, n) => sum + n, 0);
    return { samples: samples.length, rejected, reasons, seconds, collected24h: seconds >= 86400, calls,
        syncMsPerSecond: rate(syncMs), residualMsPerSecond: rate(residual),
        blocksMsPerSecond: Object.fromEntries(keys.map(k => [k, rate(totals[k])])) };
}

if (require.main === module) {
    const lines = require('node:fs').readFileSync(0, 'utf8').split(/\r?\n/).filter(s => s.trim());
    console.log(JSON.stringify(summarize(lines.map(line => JSON.parse(line))), null, 2));
}
module.exports = { summarize };
