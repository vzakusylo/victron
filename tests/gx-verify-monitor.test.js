'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { test } = require('node:test');
const { monitor } = require('../tools/gx/verify-monitor');
const { makeLedger } = require('../tools/gx/verify-ledger');
const { quickReport, featureRegistry } = require('../tools/gx/verify-24h');
const { latestApply } = require('../tools/gx/verify-deploy-run');
const { copyNodeRedLogs } = require('../tools/gx/verify-remote');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const MIN = 60000;
const end = Date.parse('2026-12-15T00:00:00Z');
const start = end - DAY;
const at = end + 25 * MIN;
const sha = 'a'.repeat(40);
const deploy = { id: 20, at: start - HOUR, sha, d: 'd#322', i: 'i#170' };
const flag = 'perf-output-stage-reuse';
const flagIds = Object.keys(featureRegistry());
const iso = new Date(at).toISOString();
const flagStart = deploy.at;
const flagChange = start - 1000;
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const log = (when, message) => '@' + (BigInt(when / 1000) + (1n << 62n) + 10n).toString(16) + '00000000 ' + message + '\n';
const encode = value => Buffer.from(value).toString('base64');
const f = (name, value) => fs.writeFileSync(name, JSON.stringify(value));

function fixture(enabled = false) {
    const journal = flagIds.map(id => ({ id, deployedAt: flagStart, enabled: false }));
    if (enabled) journal.push({ id: flag, deployedAt: flagStart, enabled: true, changedBy: 'owner',
        changedAt: flagChange, overrideEarly: true, reason: 'Reviewed measurement trial' });
    const perf = Array.from({ length: 145 }, (_, n) => ({
        at: start + n * 10 * MIN, pid: 7, since: start - HOUR, memoryUsage: { rss: 40 * 1048576 },
        nodes: [{ name: 'Battery + Grid Controller', calls: n * 300, syncMs: n * 54000 }],
        gridBlocks: { gridOutputStage: { calls: n * 300, syncMs: n * 3000 } }
    }));
    const grid = Array.from({ length: 289 }, (_, n) =>
        ({ at: start + n * 5 * MIN, maxGridW: n % 2 ? 6000 : 2000, maxLoadW: 4000, tierW: 5000 }));
    const latest = { ...perf.at(-1), at, cpu: { at, idlePct: 20, samples: 5, low: 0 } };
    return {
        at, startedAt: at - 1000, perfPresent: true, unavailable: [],
        runtime: { identity: { label: 'd#322 Day / Night Grid Control [i#170]', sha, disabled: false },
            sampledAt: { bms: at, inputs: at, mqtt: at, setpoint: at },
            flags: Object.fromEntries(flagIds.map(id => [id, id === flag && enabled])), journalHealth: 'healthy',
            loop: { silent: false, ageMs: 200, intervalP95Ms: 2000 },
            write: { phase: 'verified', value: 1200, sent: 50000 }, monotonicMs: 60000, monotonicAt: at, setpoint: 1200,
            inputs: { gridPowerW: at, acLoadPowerW: at }, mqtt: { receivedAt: at }, connected: [1],
            bms: { status: 'ok', checkedAt: iso }, disk: { bytes: 1000 * 1048576, fraction: 0.3 }, loadPerCore: 0.4 },
        files: {
            'node-red/current': encode(log(deploy.at, '[info] Started flows') + log(at - MIN, '[info] Runtime marker')),
            'feature-flags.jsonl': encode(jsonl(journal)),
            'post-deploy-health.json': encode(JSON.stringify({ deploys: [{ commit: sha, startedAt: deploy.at,
                finishedAt: start, samples: [{ at: start, status: 'OK' }] }] })),
            'perf-2026-12-14.jsonl': encode(jsonl(perf)),
            'perf-2026-12-15.jsonl': encode(jsonl([latest])),
            'grid-summary/2026-12-14.jsonl': encode(jsonl(grid)),
            'grid-summary/2026-12-15.jsonl': encode(jsonl([{ ...grid.at(-1), at: at - MIN }]))
        }
    };
}

test('fake SSH and GitHub artifacts: read-only quick checks, daily archive and state-change mail', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-verifier-test-'));
    t.after(() => {
        function clean(parent) {
            for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
                const name = path.join(parent, entry.name);
                if (entry.isDirectory()) { clean(name); fs.rmdirSync(name); } else fs.unlinkSync(name);
            }
        }
        clean(dir);
        fs.rmdirSync(dir);
    });
    const config = { enabled: true, repo: 'example/example', sshHost: 'gx-test', stateDir: dir,
        mailConfig: path.join(dir, 'mail.json') };
    const messages = [];
    let download = 0;
    let capture = fixture();
    let runs = [21, 20];
    let apiUnavailable = false;
    let sshUnavailable = false;
    let artifactHealth = { status: 'OK', finishedAt: deploy.at + HOUR };
    const run = (tool, args, options) => {
        if (tool === 'ssh') {
            if (sshUnavailable) throw new Error('fake SSH outage');
            assert.ok(args.includes('StrictHostKeyChecking=yes'));
            assert.match(args.at(-1), /^node -(?: archive)?$/);
            assert.match(options.input, /api\('GET', '\/flows'\)/);
            assert.doesNotMatch(options.input, /writeFile|renameSync|unlinkSync/);
            return JSON.stringify(capture);
        }
        if (tool === process.execPath) {
            messages.push(JSON.parse(options.input));
            return '{"ok":true}';
        }
        assert.equal(tool, 'gh');
        if (args[0] === 'api') {
            if (apiUnavailable) throw new Error('fake GitHub outage');
            return JSON.stringify(runs.map(id => ({ id, updated_at: iso })));
        }
        switch (args[1]) {
        case 'view': return JSON.stringify({ jobs: [{ name: 'deploy', conclusion: 'success', steps: [
            { name: 'Monitor post-deploy health', conclusion: args[2] === '21' ? 'skipped' : 'success' }
        ] }] });
        case 'download': {
            assert.equal(args[2], '20');
            download++;
            const artifact = args.at(-1);
            f(path.join(artifact, 'gx-deploy-public-summary.json'), { mode: 'apply', outcome: 'success',
                commit: sha, repositoryVersion: { d: deploy.d, i: deploy.i } });
            f(path.join(artifact, 'gx-post-deploy-health.json'), { id: '20-1', commit: sha, version: deploy.d,
                startedAt: deploy.at, ...artifactHealth });
            return '';
        }
        default: throw new Error('unexpected command');
        }
    };
    assert.equal(monitor('quick', { ...config, enabled: false }, () => assert.fail('disabled monitor used network')).code, 0);
    assert.equal(monitor('quick', config, run, at).code, 0);
    assert.equal(monitor('quick', config, run, at).code, 0);
    assert.equal(download, 1, 'cached apply artifact');
    assert.equal(messages.length, 1, 'stable health does not send mail again');
    const daily = monitor('daily', config, run, at);
    assert.equal(daily.code, 2);
    assert.equal(daily.report.health.status, 'PASS');
    assert.equal(daily.report.acceptance.status, 'INCONCLUSIVE');
    assert.equal(daily.report.status, 'INCONCLUSIVE');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'daily.json'))).exitCode, 2);
    assert.equal(daily.ledger.flagRows[0].merged, true);
    assert.equal(daily.ledger.flagRows[0].deployedOff, true);
    assert.equal(daily.ledger.flagRows[0].checks.status, 'INCONCLUSIVE');
    assert.ok(fs.existsSync(path.join(dir, daily.ledger.flagRows[0].evidence.archive, 'feature-flags.jsonl')));
    assert.match(messages.at(-1).text, /Node-RED errors:/);
    assert.match(messages.at(-1).text, /Health: PASS\nAcceptance: INCONCLUSIVE/);
    assert.match(messages.at(-1).subject, /INCONCLUSIVE$/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'))).deploy.id, 20);
    capture = fixture(true);
    capture.at++;
    capture.files['automations/2026-12-14.jsonl'] = encode(JSON.stringify({ t: start + HOUR, rule: 'grid_feedback' }));
    capture.files['perf-2026-12-14.jsonl'] = encode('{"at":');
    const acceptanceFail = monitor('daily', config, run, at);
    assert.equal(acceptanceFail.code, 1);
    assert.equal(acceptanceFail.report.health.status, 'WARN');
    assert.equal(acceptanceFail.report.acceptance.status, 'FAIL');
    assert.equal(acceptanceFail.report.status, 'FAIL');
    assert.match(messages.at(-1).text, /Health: WARN\nAcceptance: FAIL/);
    assert.match(messages.at(-1).subject, /FAIL$/);
    capture = fixture(true);
    capture.at += 2;
    capture.files['perf-2026-12-14.jsonl'] = encode('{"at":');
    const malformedOnly = monitor('daily', config, run, at);
    assert.equal(malformedOnly.code, 2);
    assert.equal(malformedOnly.report.acceptance.status, 'INCONCLUSIVE');
    const failingCapture = fixture(true);
    failingCapture.runtime.setpoint = 1300;
    const setpointFailure = quickReport(failingCapture, deploy);
    setpointFailure.at = end - HOUR;
    const failingPoll = path.join(dir, 'quick', `${setpointFailure.at}.json`);
    f(failingPoll, setpointFailure);
    const oldPoll = path.join(dir, 'quick', `${start - MIN}.json`);
    fs.writeFileSync(oldPoll, '{"checks":');
    const badBaseline = path.join(dir, 'malformed-baseline.json');
    fs.writeFileSync(badBaseline, '{"flagRows":');
    for (const [i, baselineFile] of [badBaseline, path.join(dir, 'missing-baseline.json')].entries()) {
        capture = fixture(true);
        capture.at += i + 3;
        const result = monitor('daily', { ...config, baselineReports: { [flag]: baselineFile } }, run, at);
        assert.equal(result.code, 1);
        assert.equal(result.report.acceptance.status, 'FAIL');
        assert.equal(result.ledger.flagRows[0].checks.status, 'FAIL');
        assert.match(result.ledger.flagRows[0].evidence.baselinesUnavailable[flag], /Baseline unavailable/);
    }
    fs.unlinkSync(failingPoll);
    capture = fixture(true);
    capture.at += 5;
    const unavailableBaseline = monitor('daily', { ...config, baselineReports: { [flag]: badBaseline } }, run, at);
    assert.equal(unavailableBaseline.code, 2);
    assert.equal(unavailableBaseline.report.health.status, 'PASS');
    assert.equal(unavailableBaseline.report.acceptance.status, 'INCONCLUSIVE');
    const lateApply = start + HOUR;
    const cache = path.join(dir, 'applied-run.json');
    const originalApply = JSON.parse(fs.readFileSync(cache));
    f(cache, { ...originalApply, at: lateApply });
    capture = fixture();
    capture.at += 6;
    capture.files['automations/2026-12-14.jsonl'] = encode(JSON.stringify({ t: lateApply + MIN, rule: 'grid_feedback' }));
    const partial = monitor('daily', config, run, at);
    assert.equal(partial.ledger.flagRows[0].window, null);
    assert.equal(partial.ledger.feedbackFailures, 1);
    assert.equal(partial.report.acceptance.status, 'FAIL');
    assert.equal(partial.code, 1);
    assert.match(messages.at(-1).subject, /FAIL$/);
    f(cache, originalApply);
    capture = fixture();
    capture.runtime.identity.sha = 'b'.repeat(40);
    assert.equal(monitor('quick', config, run, at).code, 1);
    assert.match(messages.at(-1).text, /FAIL revision/);
    apiUnavailable = true;
    capture = fixture();
    capture.runtime.write.fault = true;
    const outage = monitor('quick', config, run, at);
    assert.equal(outage.code, 1);
    assert.equal(outage.report.error.phase, 'GitHub apply poll');
    assert.match(outage.text, /FAIL setpoint/);
    apiUnavailable = false;
    capture = fixture();
    for (const [health, code] of [
        [{ status: 'FAIL' }, 1], [{ status: 'WARN', finishedAt: deploy.at + HOUR }, 2],
        [{ finishedAt: deploy.at + HOUR }, 2], [{ status: 'OK', finishedAt: -1 }, 2]
    ]) {
        fs.unlinkSync(cache);
        artifactHealth = health;
        const result = monitor('quick', config, run, at);
        assert.equal(result.code, code);
        assert.equal(result.report.checks.find(check => check.id === 'deploy-health').level, code === 1 ? 'FAIL' : 'WARN');
        if (health.status === 'WARN') {
            assert.equal(result.report.status, 'INCONCLUSIVE');
            assert.equal(result.report.checks.filter(check => check.level !== 'PASS').length, 1);
        }
        if (code === 2) f(cache, originalApply);
    }
    sshUnavailable = true;
    const failedCapture = monitor('quick', config, run, at + MIN);
    assert.equal(failedCapture.code, 1);
    const archivedFailure = JSON.parse(fs.readFileSync(path.join(dir, 'quick', `${at + MIN}.json`)));
    assert.equal(archivedFailure.status, 'FAIL');
    assert.equal(archivedFailure.error.phase, 'read-only GX capture');
    sshUnavailable = false;
    runs = [21];
    capture = fixture();
    const unknown = monitor('quick', config, run, at);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.report.deploy, null);
    assert.match(unknown.text, /WARN revision: Latest apply unknown/);
});

test('quick verification does not pass on stale telemetry, bad journal or new runtime errors', () => {
    const capture = fixture();
    capture.runtime.inputs.gridPowerW = at - 20000;
    capture.runtime.setpoint = 1300;
    capture.runtime.journalPending = true;
    capture.files['node-red/current'] = encode(log(deploy.at, '[info] Started flows') + log(at, '[error] controller'));
    const report = quickReport(capture, deploy);
    for (const id of ['node-log', 'dbus-grid', 'flags', 'setpoint']) {
        assert.equal(report.checks.find(check => check.id === id).level, 'FAIL');
    }
});

test('node-log ignores configured error patterns as warnings only', () => {
    const tuya = '[error] [tuya-smart-device:SA1 power meter (heat pump)] Error: connection timed out';
    const nodeLogIgnore = ['tuya-smart-device:SA1 power meter \\(heat pump\\)'];
    const nodeLog = (lines, options) => {
        const capture = fixture();
        capture.files['node-red/current'] = encode(log(deploy.at, '[info] Started flows') + lines.map(line => log(at, line)).join(''));
        return quickReport(capture, deploy, options).checks.find(check => check.id === 'node-log');
    };
    const ignored = nodeLog([tuya], { nodeLogIgnore });
    assert.equal(ignored.level, 'WARN');
    assert.match(ignored.detail, /^0 errors, 1 ignored errors, 0 warnings/);
    assert.equal(nodeLog([tuya, '[error] controller'], { nodeLogIgnore }).level, 'FAIL');
    const unchanged = nodeLog([tuya]);
    assert.equal(unchanged.level, 'FAIL');
    assert.match(unchanged.detail, /^1 errors, 0 warnings/);
    for (const bad of ['(', [42], 'x', Array(21).fill('x')]) {
        assert.throws(() => nodeLog([tuya], { nodeLogIgnore: bad === 'x' ? 'x' : (typeof bad === 'string' ? [bad] : bad) }), /Invalid nodeLogIgnore pattern/);
    }
});

test('ledger evaluates an ON window only against matching measured OFF evidence', () => {
    const capture = fixture(true);
    const report = quickReport(capture, deploy);
    const files = Object.fromEntries(Object.entries(capture.files).map(([name, value]) => [name, Buffer.from(value, 'base64')]));
    const quick = Array.from({ length: 97 }, (_, n) => ({ ...report, at: start + n * 15 * MIN }));
    const args = { files, report, quick, registry: featureRegistry(), evidence: { archive: 'evidence/test' }, end };
    const first = makeLedger({ ...args, baselines: {} });
    const observed = first.flagRows[0].window;
    assert.equal(first.flagRows[0].checks.status, 'INCONCLUSIVE');
    assert.equal(observed.metrics.node01SyncMsPerSecond, 90);
    assert.equal(observed.metrics.gridOutputStageSyncMsPerCall, 10);
    const offCapture = fixture();
    const offReport = quickReport(offCapture, deploy);
    const offQuick = quick.map(row => ({ ...offReport, at: row.at }));
    const offFiles = { ...files, 'feature-flags.jsonl': Buffer.from(offCapture.files['feature-flags.jsonl'], 'base64') };
    const offArgs = { ...args, report: offReport, files: offFiles, quick: offQuick, baselines: {} };
    const offWindow = makeLedger(offArgs).flagRows[0].window;
    assert.deepEqual(offWindow.coverage.flagStateEvidence, { valid: true, cohort: 'OFF' });
    const baseline = { ...observed, cohort: 'OFF', start: start - DAY, end: start,
        sampleTimes: observed.sampleTimes.map(time => time - DAY),
        metrics: { ...observed.metrics, node01SyncMsPerSecond: 100 },
        coverage: offWindow.coverage,
        applied: { sha, d: deploy.d, i: deploy.i },
        deployment: { ...deploy, at: start - 2 * DAY } };
    const old = { ...baseline, d: 'd#312', sha: 'b'.repeat(40) };
    old.applied = { sha: old.sha, d: old.d, i: old.i };
    old.deployment = { ...baseline.deployment, ...old.applied };
    const baselines = { [flag]: baseline, 'PERF-GRIDLIVE-ENCODE': old };
    const ledger = makeLedger({ ...args, baselines });
    assert.equal(ledger.flagRows[0].checks.status, 'PASS');
    assert.equal(ledger.gridLiveEncode.checks.status, 'PASS');
    assert.equal(ledger.gridLiveEncode.window.revisionPollCount, quick.length);
    assert.equal(ledger.gridLiveEncode.window.flagCheckFailures, 0);
    for (const overrides of [{ flagCheckFailures: undefined }, { revisionPollCount: undefined },
        { revisionPollCount: 0 }, { revisionPollEvidenceValid: false }]) {
        const missingProof = { ...old, ...overrides };
        assert.equal(makeLedger({ ...args, baselines: {
            ...baselines, 'PERF-GRIDLIVE-ENCODE': missingProof
        } }).gridLiveEncode.checks.status, 'INCONCLUSIVE');
    }
    const unrelatedPoll = { ...quick[42], applied: { sha: 'c'.repeat(40) }, checks: quick[42].checks.map(check =>
        check.id === 'flags' ? { ...check, level: 'FAIL' } : check) };
    const unrelatedOnly = makeLedger({ ...args, quick: [unrelatedPoll], baselines }).gridLiveEncode;
    assert.equal(unrelatedOnly.window.revisionPollCount, 0);
    assert.equal(unrelatedOnly.window.flagCheckFailures, null);
    assert.equal(unrelatedOnly.checks.status, 'INCONCLUSIVE');
    const mixed = makeLedger({ ...args, quick: [...quick.slice(0, 42), unrelatedPoll, ...quick.slice(42)], baselines }).gridLiveEncode;
    assert.equal(mixed.window.revisionPollCount, quick.length);
    assert.equal(mixed.window.flagCheckFailures, 0);
    assert.equal(mixed.window.revisionPollEvidenceValid, false);
    assert.equal(mixed.checks.status, 'INCONCLUSIVE');
    assert.equal(ledger.flagRows[0].enabled, true);
    const broken = makeLedger({ ...args, quick: quick.slice(10), baselines: { [flag]: baseline } });
    assert.equal(broken.flagRows[0].checks.status, 'INCONCLUSIVE');
    const bustedFlags = quick.map((row, i) => i !== 42 ? row : { ...row, checks: row.checks.map(check =>
        check.id === 'flags' ? { ...check, level: 'FAIL' } : check) });
    const noFlagPoll = quick.map((row, i) => i !== 42 ? row : { ...row, flags: {} });
    const wrongState = quick.map((row, i) => i !== 42 ? row : { ...row, flags: { [flag]: { enabled: false } } });
    for (const revisedPolls of [bustedFlags, noFlagPoll, wrongState]) {
        assert.equal(makeLedger({ ...args, quick: revisedPolls, baselines }).flagRows[0].checks.status, 'INCONCLUSIVE');
    }
    assert.equal(makeLedger({ ...args, quick: bustedFlags, baselines }).gridLiveEncode.checks.status, 'INCONCLUSIVE');
    const absentCheck = quick.map((row, i) => i !== 42 ? row : { ...row,
        checks: row.checks.filter(check => check.id !== 'flags') });
    const absentCheckEncode = makeLedger({ ...args, quick: absentCheck, baselines }).gridLiveEncode;
    assert.equal(absentCheckEncode.window.flagCheckFailures, null);
    assert.equal(absentCheckEncode.checks.status, 'INCONCLUSIVE');
    const offMismatch = offQuick.map((row, i) => i !== 42 ? row : { ...row, checks: bustedFlags[i].checks });
    const offMismatchEvidence = makeLedger({ ...offArgs, quick: offMismatch }).flagRows[0].window.coverage.flagStateEvidence;
    assert.deepEqual(offMismatchEvidence, { valid: false, cohort: 'OFF' });
    for (const flagStateEvidence of [offMismatchEvidence, { valid: true, cohort: 'ON' }]) {
        const mismatch = { ...baseline, coverage: { ...baseline.coverage, flagStateEvidence } };
        assert.equal(makeLedger({ ...args, baselines: { [flag]: mismatch } }).flagRows[0].checks.status, 'INCONCLUSIVE');
    }
    for (const deployment of [undefined, { ...old.deployment, sha }, ...[0, -1, 1.1, '20'].map(id =>
        ({ ...old.deployment, id })), ...[0, -1, Date.UTC(2025, 11, 31), at + DAY, '2026'].map(at =>
        ({ ...old.deployment, at }))]) {
        const unverified = makeLedger({ ...args, baselines: {
            ...baselines, 'PERF-GRIDLIVE-ENCODE': { ...old, deployment }
        } });
        assert.equal(unverified.gridLiveEncode.checks.status, 'INCONCLUSIVE');
    }
    for (const field of ['d', 'i']) for (const part of ['window', 'applied', 'deployment']) {
        const unstamped = part === 'window' ? { ...old, [field]: undefined } :
            { ...old, [part]: { ...old[part], [field]: undefined } };
        assert.equal(makeLedger({ ...args, baselines: { ...baselines, 'PERF-GRIDLIVE-ENCODE': unstamped } })
            .gridLiveEncode.checks.status, 'INCONCLUSIVE');
    }
    const wrongInfra = { ...old, deployment: { ...old.deployment, i: 'i#1' } };
    assert.equal(makeLedger({ ...args, baselines: { ...baselines, 'PERF-GRIDLIVE-ENCODE': wrongInfra } })
        .gridLiveEncode.checks.status, 'INCONCLUSIVE');
    const badVersion = quick.map((row, i) => i === 42 ? { ...row, applied: { ...row.applied, i: 'i#1' } } : row);
    assert.equal(makeLedger({ ...args, quick: badVersion, baselines }).gridLiveEncode.checks.status, 'INCONCLUSIVE');
    for (const missing of [['perf-2026-12-14.jsonl: EIO'], ['grid-summary/2026-12-14.jsonl: EIO']]) {
        assert.equal(makeLedger({ ...args, baselines, evidence: { missing } }).gridLiveEncode.checks.status, 'INCONCLUSIVE');
    }

    const changed = level => quick.map((row, i) => i !== 42 ? row : { ...row,
        checks: row.checks.filter(check => check.id !== 'setpoint').concat(level ? [{ id: 'setpoint', level }] : []) });
    for (const [level, expected] of [['FAIL', 'FAIL'], ['WARN', 'INCONCLUSIVE'], [null, 'INCONCLUSIVE']]) {
        const result = makeLedger({ ...args, quick: changed(level), baselines });
        assert.equal(result.flagRows[0].checks.status, expected);
    }
    const truncated = { ...files, 'perf-2026-12-14.jsonl': Buffer.from('{"at":') };
    const knownFailure = makeLedger({ ...args, quick: changed('FAIL'), files: truncated, baselines });
    assert.equal(knownFailure.flagRows[0].checks.status, 'FAIL');
    const logged = makeLedger({ ...args, baselines, files: { ...truncated,
        'automations/2026-12-14.jsonl': Buffer.from(JSON.stringify({ t: start + HOUR, rule: 'grid_feedback' })) } });
    assert.equal(logged.flagRows[0].checks.status, 'FAIL');
    for (const cadenceP95Ms of [0, -1, 10001, undefined, '2000']) {
        const invalid = quick.map((row, i) => i === 42 ? { ...row, cadenceP95Ms } : row);
        const result = makeLedger({ ...args, quick: invalid, baselines });
        assert.equal(result.flagRows[0].window.coverage.cadenceP95Ms.valid, false);
        assert.equal(result.gridLiveEncode.checks.status, 'INCONCLUSIVE');
    }
    const unreadable = makeLedger({ ...args, baselines, evidence: { missing: ['automations: EACCES'] } });
    assert.equal(unreadable.flagRows[0].checks.status, 'INCONCLUSIVE');

    const perf = files['perf-2026-12-14.jsonl'].toString().trimEnd().split('\n').map(line => JSON.parse(line));
    delete perf[40].gridBlocks;
    const gapped = makeLedger({ ...args, baselines, files: { ...files,
        'perf-2026-12-14.jsonl': Buffer.from(jsonl(perf)) } });
    assert.equal(gapped.flagRows[0].window.coverage.gridOutputStageSyncMsPerCall.largestGapMs, 20 * MIN);
    assert.equal(gapped.flagRows[0].checks.status, 'INCONCLUSIVE');
    const gappedBaseline = { ...baseline, coverage: { ...gapped.flagRows[0].window.coverage,
        flagStateEvidence: baseline.coverage.flagStateEvidence } };
    assert.equal(makeLedger({ ...args, baselines: { [flag]: gappedBaseline } }).flagRows[0].checks.status, 'INCONCLUSIVE');
    for (const growth of [0, 1000000]) {
        const source = fixture(true);
        const names = ['perf-2026-12-14.jsonl', 'perf-2026-12-15.jsonl'];
        const restarted = Object.fromEntries(names.map(name => {
            const rows = Buffer.from(source.files[name], 'base64').toString().trimEnd().split('\n').map(JSON.parse);
            for (const row of rows) if (row.at >= start + 12 * HOUR) {
                row.since = start + 12 * HOUR;
                row.memoryUsage.rss += 10000000 + (row.at >= start + 18 * HOUR ? growth : 0);
            }
            return [name, Buffer.from(jsonl(rows))];
        }));
        const result = makeLedger({ ...args, files: { ...files, ...restarted }, baselines: {} }).gridLiveEncode;
        assert.equal(result.window.coverage.sustainedRssGrowthBytes.valid, true);
        assert.equal(result.window.metrics.sustainedRssGrowthBytes, growth);
        assert.equal(result.checks.status, growth ? 'FAIL' : 'INCONCLUSIVE');
    }
});

test('rotated coverage cannot hide a missing recent record in the current log', () => {
    for (const current of ['', 'not a timestamped log\n', log(at - 16 * MIN, '[info] Last marker')]) {
        const capture = fixture();
        capture.files['node-red/@400000000000000000000000.s'] = capture.files['node-red/current'];
        capture.files['node-red/current'] = encode(current);
        const report = quickReport(capture, deploy);
        assert.equal(report.status, 'WARN');
        const logs = report.checks.find(check => check.id === 'node-log');
        assert.equal(logs.level, 'WARN');
        assert.match(logs.detail, /coverage unknown/);
    }
});

test('a rotated listing or replaced current inode during collection invalidates log coverage', () => {
    const rotated = '@400000000000000000000000.s';
    for (const change of ['listing', 'inode', null]) {
        const capture = fixture();
        let currentRead = false;
        copyNodeRedLogs('/synthetic', {
            lstatSync: () => ({ isFile: () => true, dev: 1, ino: currentRead && change === 'inode' ? 3 : 2 })
        }, () => currentRead && change === 'listing' ? ['current', rotated] : ['current'],
        (_dir, name) => { if (name === 'current') currentRead = true; }, capture.unavailable);
        const check = quickReport(capture, deploy).checks.find(row => row.id === 'node-log');
        assert.equal(check.level, change ? 'WARN' : 'PASS');
        if (change) assert.match(check.detail, /coverage unknown/);
    }
});

test('cadence requires an observed numeric heartbeat age', () => {
    for (const age of [null, undefined, '200', NaN, 0]) {
        const capture = fixture();
        capture.runtime.loop.ageMs = age;
        assert.equal(quickReport(capture, deploy).checks.find(row => row.id === 'cadence').level, age === 0 ? 'PASS' : 'WARN');
    }
});

test('cadence cannot pass with a non-positive or impossible interval p95', () => {
    for (const interval of [-1, 0, 10001, Infinity, 2000]) {
        const capture = fixture();
        capture.runtime.loop.intervalP95Ms = interval;
        assert.equal(quickReport(capture, deploy).checks.find(row => row.id === 'cadence').level,
            interval === 2000 ? 'PASS' : 'WARN');
    }
});

test('quick verification rejects invalid evidence without masking a setpoint fault', () => {
    for (const [object, field, id, valid, invalid] of [
        ['loop', 'ageMs', 'cadence', 0, [-1, 10001, undefined, '0']],
        ['loop', 'silent', 'cadence', false, [true, 0, undefined, 'false']],
        ['write', 'sent', 'setpoint', 30000, [0, -1, 60001, undefined, '50000']],
        ['write', 'value', 'setpoint', 1200, [0, -1, Infinity, undefined, '1200']],
        ['disk', 'fraction', 'disk', 1, [0, -1, 1.01, undefined, '0.5']],
        ['disk', 'bytes', 'disk', 104857600, [0, -1, Infinity, undefined, '104857600']],
        [null, 'loadPerCore', 'cpu-load', 0, [-1, 1, Infinity, undefined, '0.2']]
    ]) {
        for (const value of [valid, ...invalid]) {
            const capture = fixture();
            (object ? capture.runtime[object] : capture.runtime)[field] = value;
            assert.equal(quickReport(capture, deploy).checks.find(check => check.id === id).level === 'PASS',
                value === valid, `${object}.${field}: ${value}`);
        }
    }
    for (const [idlePct, expected] of [[100, 'PASS'], [0, 'WARN'], [-1, 'WARN'], [101, 'WARN'],
        [undefined, 'WARN'], ['20', 'WARN']]) {
        const capture = fixture();
        const name = 'perf-2026-12-15.jsonl';
        const row = JSON.parse(Buffer.from(capture.files[name], 'base64').toString());
        Object.assign(row.cpu, { idlePct, low: idlePct === 0 ? 1 : 0 });
        capture.files[name] = encode(JSON.stringify(row));
        capture.runtime.write.fault = true;
        const report = quickReport(capture, deploy);
        assert.equal(report.checks.find(check => check.id === 'cpu').level, expected);
        assert.equal(report.checks.find(check => check.id === 'setpoint').level, 'FAIL');
        assert.equal(report.status, 'FAIL');
    }
    for (const [fault, expected] of [[false, 'PASS'], [undefined, 'PASS'], [true, 'FAIL'], ['read-back mismatch', 'FAIL'],
        [0, 'WARN'], [-1, 'WARN'], [null, 'WARN']]) {
        const capture = fixture();
        capture.runtime.write.fault = fault;
        assert.equal(quickReport(capture, deploy).checks.find(check => check.id === 'setpoint').level, expected);
    }
});

test('deploy health needs an in-apply successful sample and preserves recorded failures', () => {
    for (const [samples, expected, status] of [
        [[null], 'WARN'],
        [[{}, { at: deploy.at, status: 'invalid' }, { at: deploy.at - 1, status: 'OK' }], 'WARN'],
        [[{ at: start + 1, status: 'OK' }], 'WARN'],
        [[null, { at: start, status: 'OK' }], 'PASS'],
        [[{ at: start, status: 'OK' }, { at: start - 1, status: 'FAIL' }], 'FAIL'],
        [undefined, 'FAIL', 'FAIL'],
        [[{ at: start, status: 'OK' }], 'FAIL', 'FAIL'],
        [[{ at: start, status: 'OK' }], 'WARN', 'WARN']
    ]) {
        const capture = fixture();
        capture.files['post-deploy-health.json'] = encode(JSON.stringify({
            deploys: [{ commit: sha, startedAt: deploy.at, finishedAt: start, status, samples }]
        }));
        const report = quickReport(capture, { ...deploy, healthStatus: status === 'FAIL' ? 'WARN' : 'OK' });
        assert.equal(report.checks.find(check => check.id === 'deploy-health').level, expected);
    }
});

test('corrupt grid gzip blocks freshness even alongside a fresh summary', () => {
    const capture = fixture();
    capture.files['grid-summary/2026-12-13.jsonl.gz'] = encode('corrupt gzip');
    assert.equal(quickReport(capture, deploy).checks.find(check => check.id === 'grid-log').level, 'WARN');
});

test('setpoint evidence needs a fresh post-apply write and a later sampled read-back', () => {
    for (const [appliedAt, readAt, expected] of [
        [at - 11000, at, 'PASS'], [at - 9000, at, 'WARN'], [at - 10000, at, 'WARN'],
        [at - 11000, at - 10500, 'WARN'], [at - HOUR, undefined, 'WARN']
    ]) {
        const capture = fixture();
        capture.runtime.sampledAt.setpoint = readAt;
        const result = quickReport(capture, { ...deploy, at: appliedAt });
        assert.equal(result.checks.find(check => check.id === 'setpoint').level, expected);
    }
});

test('an unknown deploy still reports recent runtime errors', () => {
    const capture = fixture();
    capture.files['node-red/current'] = encode(log(at - MIN, '[error] controller'));
    const report = quickReport(capture, { ...deploy, at: at + MIN });
    assert.equal(report.checks.find(check => check.id === 'revision').level, 'WARN');
    assert.equal(report.checks.find(check => check.id === 'node-log').level, 'FAIL');
});

test('grid freshness uses valid record time even when compressed or freshly touched', () => {
    for (const [content, expected] of [
        ['', 'WARN'],
        [jsonl([{ at, tierW: null }]), 'WARN'],
        [jsonl([{ at: at - 16 * MIN, tierW: 5000, gridW: 100 }]), 'WARN'],
        [jsonl([{ at: at - MIN, tierW: 5000, gridW: 100 }]), 'PASS']
    ]) {
        const capture = fixture();
        delete capture.files['grid-summary/2026-12-15.jsonl'];
        capture.gridNewestAt = at;
        capture.files['grid-summary/2026-12-15.jsonl.gz'] = gzipSync(content).toString('base64');
        assert.equal(quickReport(capture, deploy).checks.find(check => check.id === 'grid-log').level, expected);
    }
});

test('inputs arriving during capture are aged at each runtime sample, not the capture boundaries', () => {
    const capture = fixture();
    capture.runtime.sampledAt = { inputs: at - 15000, mqtt: at - 130000, bms: at - 140000 };
    capture.startedAt = at - 150000;
    capture.runtime.inputs.gridPowerW = at - 16000;
    capture.runtime.inputs.acLoadPowerW = at - 16000;
    capture.runtime.mqtt.receivedAt = at - 131000;
    capture.runtime.bms.checkedAt = new Date(at - 141000).toISOString();
    const report = quickReport(capture, deploy);
    for (const id of ['dbus-grid', 'dbus-load', 'mqtt', 'bms-driver']) {
        assert.equal(report.checks.find(check => check.id === id).level, 'PASS');
    }
});

test('poll looks past the first page for the cached apply and does not return it when absent', () => {
    const previous = { ...deploy, updatedAt: iso, healthStatus: 'OK' };
    for (const found of [true, false]) {
        const pages = [];
        const result = latestApply('example/example', previous, (tool, args) => {
            assert.equal(tool, 'gh');
            if (args[0] === 'api') {
                const page = Number(/&page=(\d+)$/.exec(args[1])[1]);
                pages.push(page);
                const ids = page === 1 ? Array.from({ length: 100 }, (_, i) => i + 21) : found ? [20] : [];
                return JSON.stringify(ids.map(id => ({ id, updated_at: iso })));
            }
            assert.equal(args[1], 'view');
            return '{"jobs":[]}';
        });
        assert.deepEqual(pages, [1, 2]);
        assert.equal(result, found ? previous : null);
    }
});
