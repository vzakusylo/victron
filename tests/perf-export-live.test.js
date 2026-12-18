'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { compare } = require('../tools/perf/compare-live');
const { candidateWindows, createCapture, readInputs, splitEpochs, snapshotRows, suggest } = require('../tools/perf/export-live');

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

function withTempDirectory(callback) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-export-live-'));
    try { return callback(directory); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

function withTempFile(contents, callback) {
    return withTempDirectory(directory => {
        const file = path.join(directory, 'snapshots.jsonl');
        fs.writeFileSync(file, contents);
        return callback(file);
    });
}

function attestation() {
    const to = start + 2 * 60 * 60 * 1000;
    return {
        revision: { sha: 'a'.repeat(40), d: 'd#312', i: 'i#193', verified: true },
        revisionVerified: true, revisionSamples: 13,
        flagsVerified: true, flagSamples: 13,
        flags: { 'grid-stage-timing': false, 'perf-output-stage-reuse': false },
        expectedSampleIntervalSeconds: 600,
        workloadFrom: new Date(start).toISOString(), workloadTo: new Date(to).toISOString(),
        viewerSeconds: 0, hourBudgetMode: 'enabled', overTierSeconds: 0, overTierCoverageSeconds: 7200,
        interveningRevisions: [], confounders: []
    };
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

test('rejects an explicit window crossing a restart before the first new sample', () => {
    const oldProcess = snapshots({ count: 12, step: 10 * 60000 });
    const restartAt = start + 118 * 60000;
    const firstNewSample = start + 125 * 60000;
    const newProcess = snapshots({ at: firstNewSample, since: restartAt, pid: 768, count: 2, step: 10 * 60000 });
    assert.throws(() => createCapture({ rows: [...oldProcess, ...newProcess],
        from: new Date(start).toISOString(), to: new Date(start + 120 * 60000).toISOString() }),
    /PID or process-start change/);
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

test('attestation is comparator-validated and only validated allowlisted metadata is exported', () => {
    const rows = snapshots();
    const from = new Date(start).toISOString(), to = new Date(start + 2 * 60 * 60 * 1000).toISOString();
    const valid = createCapture({ rows, from, to, attestation: attestation() }).capture;
    assert.deepEqual(Object.keys(valid.window).sort(), [
        'from', 'to', 'revision', 'revisionVerified', 'revisionSamples', 'flagsVerified', 'flagSamples',
        'flags', 'expectedSampleIntervalSeconds', 'workloadFrom', 'workloadTo', 'viewerSeconds',
        'hourBudgetMode', 'overTierSeconds', 'overTierCoverageSeconds', 'interveningRevisions', 'confounders'
    ].sort());

    const invalid = [
        data => { data.viewerSeconds = { host: 'private-host' }; },
        data => { data.flags['private-host'] = true; },
        data => { data.revision.sha = 'private-host'; },
        data => { data.revision.privateHost = 'private-host'; },
        data => { data.revision.post298Verified = true; data.revision.post298EvidenceSha = 'private-host'; },
        data => { data.hourBudgetMode = 'private-host'; },
        data => { data.confounders = ['private-host']; },
        data => { data.privateHost = 'private-host'; }
    ];
    for (const mutate of invalid) {
        const candidate = attestation();
        mutate(candidate);
        assert.throws(() => createCapture({ rows, from, to, attestation: candidate }), error =>
            error instanceof Error && !error.message.includes('private-host'));
    }
});

test('does not echo unsupported attestation keys to stderr', () => {
    withTempDirectory(directory => {
        const input = path.join(directory, 'snapshots.jsonl');
        const attestFile = path.join(directory, 'attestation.json');
        const output = path.join(directory, 'capture.json');
        fs.writeFileSync(input, snapshots().map(row => JSON.stringify(row)).join('\n') + '\n');
        fs.writeFileSync(attestFile, JSON.stringify({ ...attestation(), 'private-host.invalid': 'private-host' }));
        const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'perf', 'export-live.js'),
            '--in', input, '--from', new Date(start).toISOString(), '--to', new Date(start + 2 * 60 * 60 * 1000).toISOString(),
            '--attest', attestFile, '--out', output], { encoding: 'utf8' });
        assert.equal(result.status, 1);
        assert.equal(result.stderr.trim(), 'Live performance export failed: Unsupported or undefined attestation field');
        assert.doesNotMatch(result.stderr, /private-host/);
    });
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
        for (const pair of report.candidates) for (const window of [pair.before, pair.after]) {
            const exported = createCapture({ rows, from: window.from, to: window.to }).capture;
            assert.equal(exported.samples.length, window.samples);
        }
    });
});

test('bounds suggested windows by the next process start despite delayed sampling', () => {
    const first = snapshots({ at: start + 10 * 60 * 60000, count: 23, step: 5 * 60000 });
    const restartAt = start + 11 * 60 * 60000 + 58 * 60000;
    const firstAfterRestart = start + 12 * 60 * 60000 + 5 * 60000;
    const second = snapshots({ at: firstAfterRestart, since: restartAt, pid: 768, count: 49, step: 5 * 60000 });
    const rows = [...first, ...second];
    const groups = splitEpochs(snapshotRows(rows)).groups;
    assert.equal(groups.length, 2);
    const bounded = candidateWindows(groups[0], 0, groups[1].since);
    assert.equal(bounded.some(window => window.from === start + 11 * 60 * 60000 && window.to === start + 12 * 60 * 60000), false);

    withTempFile(rows.map(row => JSON.stringify(row)).join('\n') + '\n', file => {
        const report = suggest([file]);
        assert.ok(report.candidates.length > 0);
        for (const pair of report.candidates) for (const window of [pair.before, pair.after]) {
            const exported = createCapture({ rows, from: window.from, to: window.to }).capture;
            assert.equal(exported.samples.length, window.samples);
        }
    });
});

test('does not report matched short epochs as rejected when edge gaps complete an hour', () => {
    const first = snapshots({ count: 11, step: 5 * 60000 });
    const second = snapshots({ at: start + 2 * 60 * 60000, since: start - 60000, count: 11, step: 5 * 60000 });
    const rows = [...first, ...second];
    withTempFile(rows.map(row => JSON.stringify(row)).join('\n') + '\n', file => {
        const report = suggest([file]);
        assert.ok(report.candidates.some(pair => pair.durationMinutes === 60));
        assert.equal(report.rejected.some(item => item.reason === 'epoch is shorter than 60 minutes'), false);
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

test('parses each nonblank JSONL line as exactly one complete object', () => {
    for (const contents of ['{"at":1,\n"since":2}\n', '{"at":1} {"at":2}\n']) {
        withTempFile(contents, file => assert.throws(() => readInputs([file]), /Malformed capture JSON/));
    }
});
