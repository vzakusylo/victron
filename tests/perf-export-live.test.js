'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { compare } = require('../tools/perf/compare-live');
const { createCapture, readInputs, suggest } = require('../tools/perf/export-live');

const start = Date.parse('2026-12-15T00:00:00Z');
const snapshots = ({ at = start, count = 13, step = 10 * 60000, pid = 767, since = at - 60000 } = {}) =>
    Array.from({ length: count }, (_, index) => ({
        at: at + index * step,
        since,
        pid,
        memoryUsage: { rss: 52428800 + index * 1024, heapUsed: 123456, privateContext: 'not exported' },
        maxRSSKiB: 999999999,
        stallCount: index,
        stalls: [{ at: at + Math.max(0, index - 1) * step, delayMs: 17, node: 'private node name', nodes: ['private'] }],
        cpu: { at: at + index * step, idlePct: 92, samples: [1, 2], top: [{ name: 'private' }] },
        nodes: [{ name: 'Battery + Grid Controller', calls: 100 + index * 10, syncMs: 200 + index * 20,
            totalMs: 400, private: 'not exported' }, { name: 'private node name', calls: 5 }],
        gridBlocks: { gridLiveHighResolution: { calls: 20 + index, syncMs: 80 + index * 2 }, private: { calls: 8 } },
        contextSizes: { secretLike: 'not exported' }, heapHistory: [{ heapUsed: 3 }], logText: 'not exported'
    }));

function withTempFile(contents, callback) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-export-live-'));
    const file = path.join(directory, 'snapshots.jsonl');
    try {
        fs.writeFileSync(file, contents);
        return callback(file);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

test('maps only allowlisted snapshot fields and uses memoryUsage.rss, never maxRSSKiB', () => {
    const rows = snapshots();
    const { capture } = createCapture({ rows, from: new Date(start).toISOString(),
        to: new Date(start + 2 * 60 * 60 * 1000).toISOString() });
    const [sample] = capture.samples;
    assert.deepEqual(Object.keys(sample).sort(), ['at', 'controller', 'encoder', 'pid', 'rssBytes', 'since', 'stallCount', 'stalls'].sort());
    assert.equal(sample.rssBytes, rows[0].memoryUsage.rss);
    assert.equal(sample.rssBytes, 52428800);
    assert.deepEqual(sample.controller, { calls: 100, syncMs: 200 });
    assert.deepEqual(sample.encoder, { publications: 20, syncMs: 80 });
    assert.deepEqual(sample.stalls, [{ at: new Date(start).toISOString(), delayMs: 17 }]);
    assert.equal('cpu' in sample, false, 'cpu percentages and sample lists are not cumulative host ticks');
    assert.equal(JSON.stringify(capture).includes('private'), false);
    assert.deepEqual(Object.keys(capture.window).sort(), ['from', 'to']);
});

test('rejects PID and process-start changes inside a requested window', () => {
    for (const changed of ['pid', 'since']) {
        const rows = snapshots({ count: 3 });
        rows[1][changed] += 1;
        assert.throws(() => createCapture({ rows, from: new Date(start).toISOString(),
            to: new Date(start + 20 * 60000).toISOString() }), /PID or process-start change/);
    }
});

test('rejects gaps longer than 15 minutes and missing RSS instead of substituting maxRSSKiB', () => {
    const rows = snapshots({ count: 2, step: 16 * 60000 });
    assert.throws(() => createCapture({ rows, from: new Date(start).toISOString(),
        to: new Date(start + 16 * 60000).toISOString() }), /gap over 15 minutes/);
    const missingRss = snapshots({ count: 2 });
    delete missingRss[0].memoryUsage.rss;
    assert.throws(() => createCapture({ rows: missingRss, from: new Date(start).toISOString(),
        to: new Date(start + 10 * 60000).toISOString() }), /memoryUsage\.rss/);
});

test('unattested exports round-trip through compare-live as INCONCLUSIVE with missing evidence', () => {
    const before = createCapture({ rows: snapshots(), from: new Date(start).toISOString(),
        to: new Date(start + 2 * 60 * 60 * 1000).toISOString() }).capture;
    const afterStart = start + 24 * 60 * 60 * 1000;
    const after = createCapture({ rows: snapshots({ at: afterStart, since: afterStart - 60000 }),
        from: new Date(afterStart).toISOString(), to: new Date(afterStart + 2 * 60 * 60 * 1000).toISOString() }).capture;
    const report = compare(before, after);
    assert.equal(report.verdict, 'INCONCLUSIVE');
    assert.deepEqual(report.missingEvidence, [
        'after window rejected: Invalid or unverified revision stamp',
        'before window rejected: Invalid or unverified revision stamp'
    ]);
    assert.equal(report.windows.before, null);
    assert.equal(report.windows.after, null);
});

test('suggests equal-length windows from one stable PID/process epoch', () => {
    const rows = snapshots({ count: 49, step: 5 * 60000 });
    withTempFile(rows.map(row => JSON.stringify(row)).join('\n') + '\n', file => {
        const report = suggest([file]);
        assert.ok(report.candidatePairCount > 0);
        assert.ok(report.candidates.some(pair => pair.durationMinutes === 120));
        assert.ok(report.candidates.every(pair => pair.durationMinutes >= 60 &&
            Date.parse(pair.before.to) - Date.parse(pair.before.from) ===
                Date.parse(pair.after.to) - Date.parse(pair.after.from)));
    });
});

test('does not match windows across different process starts', () => {
    const first = snapshots({ count: 25, step: 5 * 60000 });
    const nextDay = start + 24 * 60 * 60 * 1000;
    const second = snapshots({ at: nextDay, since: nextDay - 60000, count: 25, step: 5 * 60000 });
    withTempFile([...first, ...second].map(row => JSON.stringify(row)).join('\n') + '\n', file => {
        const report = suggest([file]);
        assert.ok(report.candidatePairCount > 0);
        assert.ok(report.candidates.every(pair => pair.before.from.slice(0, 10) === pair.after.from.slice(0, 10)));
    });
});

test('rejects duplicate JSON object keys in JSONL input', () => {
    withTempFile('{"at":1,"at":2}\n', file => {
        assert.throws(() => readInputs([file]), /Duplicate JSON object key/);
    });
});
