'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { loadNode } = require('./harness');
const { monitor, previousRotationEvidence, previousRotationManifest } = require('../tools/gx/verify-monitor');
const { makeLedger, missingQuickIntervals } = require('../tools/gx/verify-ledger');
const { captureGX, quickReport, featureRegistry } = require('../tools/gx/verify-24h');
const { latestApply } = require('../tools/gx/verify-deploy-run');
const { capture: collect, copyNodeRedLogs } = require('../tools/gx/verify-remote');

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
const logFraction = (when, nanoseconds, message) => '@' +
    (BigInt(Math.floor(when / 1000)) + (1n << 62n) + 10n).toString(16) +
    nanoseconds.toString(16).padStart(8, '0') + ' ' + message + '\n';
const rotationName = (when, nanoseconds = 0) => 'node-red/@' +
    (BigInt(Math.floor(when / 1000)) + (1n << 62n) + 10n).toString(16).padStart(16, '0') +
    nanoseconds.toString(16).padStart(8, '0') + '.s';
const rotationManifest = (at, files, valid = true) => ({ at, valid, files, capturedFiles: files });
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
            inputs: { gridPowerW: at, acLoadPowerW: at }, mqttConfigured: true, mqtt: { receivedAt: at }, connected: [1],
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

function collectorFs(performance = {}, readFileSync = () => '') {
    const empty = { data: Buffer.alloc(0) };
    const stat = size => ({ size, mtimeMs: Date.now(), isFile: () => true, dev: 1, ino: 1 });
    return {
        constants: fs.constants,
        readdirSync: dir => dir.endsWith('/perf') ? Object.keys(performance) : [],
        lstatSync: () => stat(0),
        openSync: filename => performance[path.basename(filename)] ?? empty,
        fstatSync: file => stat(file.size ?? file.data.length),
        readSync: (file, buffer, offset, length, position) =>
            file.data.copy(buffer, offset, Math.min(position, file.data.length), Math.min(position + length, file.data.length)),
        closeSync() {},
        readFileSync,
        statfsSync: () => ({ bavail: 100, blocks: 100, bsize: 1048576 }),
        existsSync: () => false
    };
}

function collectorApi(readFeedback = () => []) {
    return async (method, url) => {
        assert.equal(method, 'GET');
        if (url === '/flows') return JSON.stringify({ flows: [
            { type: 'tab', label: fixture().runtime.identity.label, id: 'tab' },
            { type: 'function', z: 'tab', id: 'controller', name: 'Battery + Grid Controller' }
        ] });
        if (url === '/context/node/controller/gridWriteFeedback') return JSON.stringify({ msg: JSON.stringify(readFeedback()) });
        return JSON.stringify({ msg: {} });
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
            if (args.at(-1) === 'node -') assert.ok(options.timeout <= 90000);
            assert.ok(args.includes('StrictHostKeyChecking=yes'));
            assert.match(args.at(-1), /^node -(?: archive)?$/);
            assert.match(options.input.toString(), /api\('GET', '\/flows'\)/);
            assert.doesNotMatch(options.input.toString(), /writeFile|renameSync|unlinkSync/);
            return gzipSync(JSON.stringify(capture));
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
    const storedQuick = JSON.parse(fs.readFileSync(path.join(dir, 'quick', `${at}.json`), 'utf8'));
    assert.deepEqual(storedQuick.rotationManifest, rotationManifest(at, []));
    assert.deepEqual(storedQuick.rotationInventory, rotationManifest(at, []));
    assert.deepEqual(storedQuick.rotationGaps, []);
    assert.equal(storedQuick.currentLogEvidence.verified, true);
    assert.deepEqual(previousRotationManifest(path.join(dir, 'quick'), at + 1), storedQuick.rotationManifest);
    assert.deepEqual(previousRotationEvidence(path.join(dir, 'quick'), at + 1), {
        manifest: storedQuick.rotationManifest,
        inventory: storedQuick.rotationInventory,
        gaps: storedQuick.rotationGaps,
        currentLogEvidence: storedQuick.currentLogEvidence
    });
    fs.writeFileSync(path.join(dir, 'quick', `${at + 1}.json`), '{malformed');
    assert.equal(previousRotationManifest(path.join(dir, 'quick'), at + 2), null,
        'do not skip a malformed latest report to reuse older rotation evidence');
    assert.equal(monitor('quick', config, run, at).code, 0);
    assert.equal(download, 1, 'cached apply artifact');
    assert.equal(messages.length, 1, 'stable health does not send mail again');
    capture.runtime.write.phase = 'reading';
    const pendingReason = monitor('quick', config, run, at);
    assert.equal(pendingReason.code, 2);
    assert.equal(pendingReason.report.checks.find(check => check.id === 'setpoint').reason, 'pending');
    assert.match(pendingReason.text, /WARN setpoint \[pending\]/);
    assert.equal(messages.length, 2);
    capture.runtime.write.phase = 'verified';
    capture.runtime.writeChanged = true;
    const supersededReason = monitor('quick', config, run, at);
    assert.equal(supersededReason.report.checks.find(check => check.id === 'setpoint').reason, 'superseded');
    assert.match(supersededReason.text, /WARN setpoint \[superseded\]/);
    assert.equal(messages.length, 2, 'reason changes do not resend mail when health is unchanged');
    capture = fixture();
    const daily = monitor('daily', config, run, at);
    assert.deepEqual(daily.ledger.flagRows[0].evidence.rotationManifest, rotationManifest(at, []));
    assert.deepEqual(daily.ledger.flagRows[0].evidence.rotationInventory, rotationManifest(at, []));
    assert.deepEqual(daily.ledger.flagRows[0].evidence.rotationGaps, []);
    assert.equal(daily.code, 2);
    assert.equal(daily.report.health.status, 'WARN');
    assert.equal(daily.report.acceptance.status, 'INCONCLUSIVE');
    assert.equal(daily.report.status, 'INCONCLUSIVE');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'daily.json'))).exitCode, 2);
    assert.equal(daily.ledger.flagRows[0].merged, true);
    assert.equal(daily.ledger.flagRows[0].deployedOff, true);
    assert.equal(daily.ledger.flagRows[0].checks.status, 'INCONCLUSIVE');
    assert.ok(fs.existsSync(path.join(dir, daily.ledger.flagRows[0].evidence.archive, 'feature-flags.jsonl')));
    assert.match(daily.text, /WARN archived-intervals: 96 quick capture intervals missing/);
    assert.match(messages.at(-1).text, /Node-RED errors:/);
    assert.match(messages.at(-1).text, /Health: WARN\nAcceptance: INCONCLUSIVE/);
    assert.match(messages.at(-1).text, /Setpoint warnings: none/);
    assert.match(messages.at(-1).subject, /INCONCLUSIVE$/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json'))).deploy.id, 20);
    const dailyPoll = quickReport(fixture(), deploy);
    const warningPoll = (timestamp, cpuReason = 'unavailable') => ({ ...dailyPoll, at: timestamp, status: 'WARN', checks: dailyPoll.checks.map(check =>
        check.id === 'setpoint' ? { ...check, level: 'WARN', detail: 'Setpoint read-back: pending verification', reason: 'pending' } :
            ['node-log', 'cpu', 'cpu-load', 'rss', 'grid-log', 'disk'].includes(check.id) ? { ...check, level: 'WARN',
                reason: ({ 'node-log': 'coverage-unknown', cpu: cpuReason, 'cpu-load': 'elevated',
                    rss: 'unavailable', 'grid-log': 'unavailable', disk: 'unavailable' })[check.id],
                ...(check.id === 'cpu' && cpuReason === 'stale' ? { detail: 'CPU counters stale' } : {}) } : check) });
    f(path.join(dir, 'quick', `${end - HOUR}.json`), warningPoll(end - HOUR));
    const firstWarningMailCount = messages.length;
    capture.at += 40;
    const oneWarning = monitor('daily', config, run, at);
    assert.match(oneWarning.text, /Setpoint warnings: pending=1/);
    const archived = oneWarning.report.checks.find(check => check.id === 'archived-evidence');
    assert.match(archived.detail, /cpu-load:elevated=1/);
    assert.match(archived.detail, /cpu:unavailable=1/);
    assert.match(archived.detail, /node-log:coverage-unknown=1/);
    assert.match(archived.detail, /rss:unavailable=1/);
    assert.match(archived.detail, /grid-log:unavailable=1/);
    assert.match(archived.detail, /disk:unavailable=1/);
    assert.equal(oneWarning.report.health.status, 'WARN', 'healthy final capture cannot erase earlier incomplete evidence');
    assert.equal(messages.length, firstWarningMailCount + 1, 'new archived warning category changes the digest');
    f(path.join(dir, 'quick', `${end - 30 * MIN}.json`), warningPoll(end - 30 * MIN, 'stale'));
    capture.at++;
    const twoWarnings = monitor('daily', config, run, at);
    assert.match(twoWarnings.text, /Setpoint warnings: pending=2/);
    assert.match(twoWarnings.report.checks.find(check => check.id === 'archived-evidence').detail, /cpu:stale=1/);
    assert.equal(messages.length, firstWarningMailCount + 1, 'warning count changes do not resend mail when health is unchanged');
    fs.unlinkSync(path.join(dir, 'quick', `${end - HOUR}.json`));
    fs.unlinkSync(path.join(dir, 'quick', `${end - 30 * MIN}.json`));
    const startupPoll = path.join(dir, 'quick', `${end - MIN}.json`);
    f(startupPoll, { at: end - MIN, status: 'FAIL', error: { phase: 'read-only GX capture' },
        checks: [{ id: 'monitor', level: 'FAIL', detail: 'read-only GX capture failed' }] });
    capture = fixture();
    capture.at += 20;
    const afterStartupOutage = monitor('daily', config, run, at);
    assert.equal(afterStartupOutage.code, 2);
    assert.match(afterStartupOutage.text, /WARN archived-capture: 1 quick captures unavailable/);
    assert.match(afterStartupOutage.text, /WARN archived-intervals: 96 quick capture intervals missing/);
    assert.doesNotMatch(afterStartupOutage.text, /FAIL archived-health/);
    f(startupPoll, { at: end - MIN, status: 'FAIL', error: { phase: 'read-only GX capture' }, checks: [
        { id: 'monitor', level: 'FAIL', detail: 'read-only GX capture failed' },
        { id: 'bms-driver', level: 'FAIL', detail: 'SerialBattery disconnected' }
    ] });
    capture.at++;
    const afterBmsFault = monitor('daily', config, run, at);
    assert.equal(afterBmsFault.code, 1);
    assert.match(afterBmsFault.text, /FAIL archived-health: Failed checks in the daily window: bms-driver/);
    const covered = fixture();
    const logFile = 'node-red/current';
    covered.files[logFile] = encode(log(at, '[error] controller lost state; coverage unknown'));
    const coveredReport = quickReport(covered, deploy);
    assert.match(coveredReport.checks.find(row => row.id === 'node-log').detail, /coverage unknown$/);
    const legacyPoll = path.join(dir, 'quick', `${end - 2 * MIN}.json`);
    f(legacyPoll, { at: end - 2 * MIN, status: 'FAIL', checks: [
        { id: 'node-log', level: 'FAIL', detail: '7 errors, 20 warnings; coverage unknown' }
    ] });
    f(startupPoll, { ...coveredReport, at: end - MIN });
    capture.at++;
    const afterLogFault = monitor('daily', config, run, at);
    assert.equal(afterLogFault.code, 1);
    assert.match(afterLogFault.text, /FAIL archived-health: Failed checks in the daily window: node-log/);
    fs.unlinkSync(startupPoll);
    capture.at++;
    const afterLegacyLog = monitor('daily', config, run, at);
    assert.equal(afterLegacyLog.code, 1);
    assert.match(afterLegacyLog.text, /FAIL archived-health: Failed checks in the daily window: node-log/);
    fs.unlinkSync(legacyPoll);
    for (let offset = 0; offset < 4; offset++) fs.unlinkSync(path.join(dir, 'quick', `${capture.at - offset}.json`));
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
    assert.equal(unavailableBaseline.report.health.status, 'WARN');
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
    const persistedGap = { name: rotationName(at - 7 * MIN).slice('node-red/'.length),
        before: rotationName(at - 12 * MIN).slice('node-red/'.length),
        after: rotationName(at - 2 * MIN).slice('node-red/'.length), detectedAt: at };
    f(path.join(dir, 'quick', `${at + MIN - 1}.json`), {
        at: at + MIN - 1, rotationManifest: rotationManifest(at + MIN - 1, []), rotationGaps: [persistedGap]
    });
    const failedCapture = monitor('quick', config, run, at + MIN);
    assert.equal(failedCapture.code, 2);
    const archivedFailure = JSON.parse(fs.readFileSync(path.join(dir, 'quick', `${at + MIN}.json`)));
    assert.equal(archivedFailure.status, 'INCONCLUSIVE');
    assert.equal(archivedFailure.error.phase, 'read-only GX capture');
    assert.deepEqual(archivedFailure.rotationGaps, [persistedGap]);
    sshUnavailable = false;
    runs = [21];
    capture = fixture();
    const unknown = monitor('quick', config, run, at);
    assert.equal(unknown.code, 2);
    assert.equal(unknown.report.deploy, null);
    assert.match(unknown.text, /WARN revision: Latest apply unknown/);
    runs = [21, 20];
    f(cache, originalApply);
    capture = fixture();
    capture.runtime.mqttConfigured = null;
    const freshMqtt = monitor('quick', config, run, at);
    assert.equal(freshMqtt.code, 0);
    assert.equal(freshMqtt.report.status, 'PASS');
    assert.equal(freshMqtt.report.checks.find(row => row.id === 'mqtt').level, 'PASS');
    capture.runtime.mqtt.receivedAt -= 3 * MIN;
    const staleMqtt = monitor('quick', config, run, at);
    assert.equal(staleMqtt.code, 0);
    assert.equal(staleMqtt.report.status, 'PASS');
    assert.deepEqual(staleMqtt.report.checks.filter(row => row.level !== 'PASS'),
        [{ id: 'mqtt', level: 'INFO', detail: 'configuration unknown: evidence missing or unreadable' }]);
    assert.match(staleMqtt.text, /^INFO mqtt: configuration unknown: evidence missing or unreadable$/m);
    for (const [configured, status, level] of [[true, 'INCONCLUSIVE', 'WARN'], [false, 'PASS', 'INFO']]) {
        capture.runtime.mqttConfigured = configured;
        const result = monitor('quick', config, run, at);
        assert.equal(result.report.status, status);
        assert.equal(result.report.checks.find(row => row.id === 'mqtt').level, level);
    }
    capture.runtime.mqttConfigured = null;
    capture.runtime.mqtt = { receivedAt: at, connected: false };
    const disconnectedMqtt = monitor('quick', config, run, at);
    assert.equal(disconnectedMqtt.code, 0);
    assert.equal(disconnectedMqtt.report.checks.find(row => row.id === 'mqtt').level, 'INFO');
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
    const tuya = '[error] [tuya-smart-device:SA1 power meter (heat pump)] site-specific diagnostic';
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
    const known = '[error] [tuya-smart-device:SA1 power meter (heat pump)] Error: connection timed out';
    const combined = nodeLog([tuya, known], { nodeLogIgnore });
    assert.equal(combined.level, 'WARN');
    assert.match(combined.detail, /^0 errors, 1 ignored errors, 0 warnings/);
    assert.match(combined.detail, /1× known: tracked by SA1-METER-HEALTH/);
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
    assert.equal(mixed.window.revisionPollCount, quick.length - 1);
    assert.equal(mixed.window.duplicateQuickPollCount, 1);
    assert.equal(mixed.window.flagCheckFailures, 0);
    assert.equal(mixed.window.revisionPollEvidenceValid, false);
    assert.equal(mixed.checks.status, 'INCONCLUSIVE');
    const duplicate = makeLedger({ ...args, quick: [...quick, quick[42]], baselines }).gridLiveEncode;
    assert.equal(duplicate.window.duplicateQuickPollCount, 1);
    assert.equal(duplicate.window.revisionPollEvidenceValid, false);
    assert.equal(duplicate.checks.status, 'INCONCLUSIVE');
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
    const mixedRevisionPerf = perf.map((row, index) => index === 40 ?
        { ...row, sha: 'c'.repeat(40), d: deploy.d, i: deploy.i } : row);
    const mixedRevision = makeLedger({ ...args, baselines, files: { ...files,
        'perf-2026-12-14.jsonl': Buffer.from(jsonl(mixedRevisionPerf)) } }).gridLiveEncode;
    assert.equal(mixedRevision.window.coverage.performanceRevision.valid, false);
    assert.equal(mixedRevision.checks.status, 'INCONCLUSIVE');
    const duplicatePerf = makeLedger({ ...args, baselines, files: { ...files,
        'perf-2026-12-14.jsonl': Buffer.from(jsonl([...perf, perf[40]])) } }).gridLiveEncode;
    assert.equal(duplicatePerf.window.coverage.performanceDuplicates.valid, false);
    assert.equal(duplicatePerf.checks.status, 'INCONCLUSIVE');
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

test('overlapping rotation evidence is deduplicated while observed errors remain failures', () => {
    let capture = fixture();
    const repeated = log(deploy.at, '[info] Started flows') + log(at - MIN, '[error] synthetic controller failure');
    capture.files['node-red/@400000000000000000000000.s'] = encode(repeated);
    capture.files['node-red/current'] = encode(repeated);
    const oldDuplicateCount = repeated.split('\n').filter(line => /\[error\]/.test(line)).length * 2;
    const report = quickReport(capture, deploy);
    const check = report.checks.find(row => row.id === 'node-log');
    assert.equal(oldDuplicateCount, 2, 'old replay counted the overlapping error twice');
    assert.equal(check.level, 'FAIL');
    assert.match(check.detail, /^1 errors,/);
    assert.match(check.detail, /2 duplicate log lines removed/);

    capture.files = { 'node-red/current': encode(log(at - MIN, '[error] synthetic controller failure')) };
    const oldCoverage = at - MIN <= deploy.at;
    const oldLevel = oldCoverage && oldDuplicateCount ? 'FAIL' : 'WARN';
    const partial = quickReport(capture, deploy).checks.find(row => row.id === 'node-log');
    assert.equal(oldLevel, 'WARN', 'previous verdict discounted errors when coverage was unknown');
    assert.equal(partial.level, 'FAIL', 'new verdict preserves a genuine error despite unknown coverage');
    assert.match(partial.detail, /coverage unknown/);

    capture = fixture();
    const sameFile = log(at - MIN, '[error] repeated synthetic failure');
    capture.files['node-red/@400000000000000000000000.s'] = encode(sameFile + sameFile);
    capture.files['node-red/current'] = encode(sameFile);
    const sameFileCheck = quickReport(capture, deploy).checks.find(row => row.id === 'node-log');
    assert.equal(sameFileCheck.level, 'FAIL');
    assert.match(sameFileCheck.detail, /^2 errors,/);
    assert.match(sameFileCheck.detail, /1 duplicate log lines removed/);
});

test('a five-minute gap between rotated logs makes intact endpoints inconclusive', () => {
    const capture = fixture();
    capture.files['node-red/@400000000000000000000000.s'] =
        encode(log(deploy.at, '[info] Started flows') + log(at - 11 * MIN, '[info] early runtime'));
    capture.files['node-red/@500000000000000000000000.s'] = encode(log(at - 6 * MIN, '[info] late runtime'));
    capture.files['node-red/current'] = encode(log(at - MIN, '[info] current runtime'));
    const check = quickReport(capture, deploy).checks.find(row => row.id === 'node-log');
    assert.equal(check.level, 'WARN');
    assert.equal(check.reason, 'coverage-unknown');
    assert.match(check.detail, /5 minute gap between retained log files; rotation continuity unproven/);
});

test('a prior complete rotation manifest proves an unchanged healthy sequence', () => {
    const capture = fixture();
    const names = [rotationName(at - 12 * MIN), rotationName(at - 7 * MIN), rotationName(at - 2 * MIN)];
    capture.rotationManifest = names.map(name => name.slice('node-red/'.length));
    for (const [index, name] of names.entries()) {
        capture.files[name] = encode((index === 0 ? log(deploy.at, '[info] Started flows') : '') +
            log(at - (12 - index * 5) * MIN, `[info] rotated runtime ${index}`));
    }
    capture.files['node-red/current'] = encode(log(at - MIN, '[info] current runtime'));
    const previousRotationManifest = rotationManifest(at - MIN, capture.rotationManifest);
    const check = quickReport(capture, deploy, { previousRotationManifest }).checks.find(row => row.id === 'node-log');
    assert.equal(check.level, 'PASS');
    assert.match(check.detail, /deploy coverage present/);
    assert.doesNotMatch(check.detail, /continuity unproven/);
    const jitteredPrevious = rotationManifest(at - 15 * MIN - 1000, capture.rotationManifest);
    assert.equal(quickReport(capture, deploy, { previousRotationManifest: jitteredPrevious })
        .checks.find(row => row.id === 'node-log').level, 'PASS');
    const missedCapture = rotationManifest(at - 30 * MIN, capture.rotationManifest);
    assert.equal(quickReport(capture, deploy, { previousRotationManifest: missedCapture })
        .checks.find(row => row.id === 'node-log').level, 'WARN');
    const incomplete = { ...capture, rotationManifestComplete: false };
    const incompleteCheck = quickReport(incomplete, deploy, { previousRotationManifest }).checks.find(row => row.id === 'node-log');
    assert.equal(incompleteCheck.level, 'WARN');
    assert.match(incompleteCheck.detail, /rotation continuity unproven/);
    const absent = { ...capture };
    delete absent.rotationManifest;
    delete absent.rotationManifestComplete;
    const absentManifestCheck = quickReport(absent, deploy, { previousRotationManifest }).checks.find(row => row.id === 'node-log');
    assert.equal(absentManifestCheck.level, 'WARN');
    assert.match(absentManifestCheck.detail, /rotation continuity unproven/);

    const onlySecondRotation = rotationManifest(at - MIN, [capture.rotationManifest[1]]);
    const unlistedBoundaryCheck = quickReport({ ...capture, rotationManifest: capture.rotationManifest }, deploy, {
        previousRotationManifest: onlySecondRotation
    }).checks.find(row => row.id === 'node-log');
    assert.equal(unlistedBoundaryCheck.level, 'WARN');
    assert.match(unlistedBoundaryCheck.detail, /rotation continuity unproven/);

    const mismatched = { ...capture, rotationManifest: [...capture.rotationManifest, rotationName(at).slice('node-red/'.length)] };
    const membershipCheck = quickReport(mismatched, deploy, { previousRotationManifest }).checks.find(row => row.id === 'node-log');
    assert.equal(membershipCheck.level, 'WARN');
    assert.match(membershipCheck.detail, /rotation continuity unproven/);
});

test('removing a correctly timestamped middle rotation makes coverage inconclusive', () => {
    const capture = fixture();
    const names = [rotationName(at - 12 * MIN), rotationName(at - 7 * MIN), rotationName(at - 2 * MIN)];
    const previousRotationManifest = rotationManifest(at - MIN, names.map(name => name.slice('node-red/'.length)));
    capture.rotationManifest = [names[0], names[2]].map(name => name.slice('node-red/'.length));
    capture.files[names[0]] = encode(log(deploy.at, '[info] Started flows') + log(at - 11 * MIN, '[info] early runtime'));
    capture.files[names[2]] = encode(log(at - 3 * MIN, '[info] late runtime'));
    capture.files['node-red/current'] = encode(log(at - MIN, '[info] current runtime'));
    const check = quickReport(capture, deploy, { previousRotationManifest }).checks.find(row => row.id === 'node-log');
    assert.equal(check.level, 'WARN');
    assert.equal(check.reason, 'coverage-unknown');
    assert.match(check.detail, /rotation continuity unproven/);
});

test('known missing rotations persist through later manifests and expire outside the log window', () => {
    const names = [rotationName(at - 12 * MIN), rotationName(at - 7 * MIN), rotationName(at - 2 * MIN)];
    const fullNames = names.map(name => name.slice('node-red/'.length));
    const makeCapture = (time, selectedNames, markerAt = deploy.at) => {
        const capture = fixture();
        capture.at = time;
        capture.rotationManifest = selectedNames.map(name => name.slice('node-red/'.length));
        for (const [index, name] of selectedNames.entries()) {
            capture.files[name] = encode((index === 0 ? log(markerAt, '[info] Started flows') : '') +
                log(time - (12 - index * 5) * MIN, `[info] rotated runtime ${index}`));
        }
        capture.files['node-red/current'] = encode(log(time - MIN, '[info] current runtime'));
        return capture;
    };
    const first = quickReport(makeCapture(at, [names[0], names[2]]), deploy, {
        previousRotationManifest: rotationManifest(at - MIN, fullNames)
    });
    const missingName = fullNames[1];
    assert.equal(first.checks.find(row => row.id === 'node-log').level, 'WARN');
    assert.deepEqual(first.rotationGaps.map(gap => gap.name), [missingName]);

    const nextAt = at + 15 * MIN + 1000;
    const next = quickReport(makeCapture(nextAt, [names[0], names[2]]), deploy, {
        previousRotationManifest: first.rotationManifest, previousRotationGaps: first.rotationGaps
    });
    assert.equal(next.checks.find(row => row.id === 'node-log').level, 'WARN');
    assert.deepEqual(next.rotationGaps.map(gap => gap.name), [missingName]);
    assert.match(next.checks.find(row => row.id === 'node-log').detail, /previously missing rotations remain in scope/);

    const makeRecoveredCapture = time => {
        const capture = fixture();
        capture.at = time;
        capture.rotationManifest = fullNames;
        capture.files[names[0]] = encode(log(deploy.at, '[info] Started flows') + log(at - 11 * MIN, '[info] early runtime'));
        capture.files[names[1]] = encode(log(at - 8 * MIN, '[info] restored middle runtime'));
        capture.files[names[2]] = encode(log(at - 3 * MIN, '[info] late runtime'));
        capture.files['node-red/current'] = encode(log(time - MIN, '[info] current runtime'));
        return capture;
    };
    const restorationAt = nextAt + 15 * MIN + 1000;
    const seenAgain = quickReport(makeRecoveredCapture(restorationAt), deploy, {
        previousRotationManifest: next.rotationManifest, previousRotationGaps: next.rotationGaps
    });
    assert.deepEqual(seenAgain.rotationGaps.map(gap => gap.name), [missingName]);
    const confirmedRestoration = quickReport(makeRecoveredCapture(restorationAt + 15 * MIN + 1000), deploy, {
        previousRotationManifest: seenAgain.rotationManifest, previousRotationGaps: seenAgain.rotationGaps
    });
    assert.deepEqual(confirmedRestoration.rotationGaps, []);
    assert.equal(confirmedRestoration.checks.find(row => row.id === 'node-log').level, 'PASS');

    const nextRotationAt = nextAt + 15 * MIN + 1000;
    const newRotation = rotationName(nextRotationAt - 2 * MIN);
    const advanced = quickReport(makeCapture(nextRotationAt, [names[2], newRotation]), deploy, {
        previousRotationManifest: next.rotationManifest, previousRotationGaps: next.rotationGaps
    });
    assert.equal(advanced.checks.find(row => row.id === 'node-log').level, 'WARN');
    assert.deepEqual(advanced.rotationGaps.map(gap => gap.name), [
        missingName, names[0].slice('node-red/'.length)
    ]);

    const laterAt = nextRotationAt + 2 * HOUR;
    const laterDeploy = { ...deploy, at: laterAt - 5 * MIN };
    const laterCapture = makeCapture(laterAt, [], laterDeploy.at);
    laterCapture.files['node-red/current'] = encode(log(laterDeploy.at, '[info] Started flows') +
        log(laterAt - MIN, '[info] current runtime'));
    const outsideScope = quickReport(laterCapture, laterDeploy, {
        previousRotationManifest: advanced.rotationManifest, previousRotationGaps: advanced.rotationGaps
    });
    assert.deepEqual(outsideScope.rotationGaps, []);
    assert.equal(outsideScope.checks.find(row => row.id === 'node-log').level, 'PASS');
});

test('a stable manifest keeps a normal-day replay covered after its first capture', () => {
    const names = [rotationName(at - 12 * MIN), rotationName(at - 7 * MIN), rotationName(at - 2 * MIN)];
    const manifestFiles = names.map(name => name.slice('node-red/'.length));
    const interval = 15 * MIN;
    const dayStart = at - 95 * interval;
    const dailyDeploy = { ...deploy, at: dayStart - 5 * MIN };
    const captureAt = index => dayStart + index * interval;
    const makeCapture = time => {
        const capture = fixture();
        capture.at = time;
        capture.rotationManifest = manifestFiles;
        capture.files[names[0]] = encode(log(dailyDeploy.at, '[info] Started flows') + log(time - 13 * MIN, '[info] early runtime'));
        capture.files[names[1]] = encode(log(time - 8 * MIN, '[info] middle runtime'));
        capture.files[names[2]] = encode(log(time - 3 * MIN, '[info] late runtime'));
        capture.files['node-red/current'] = encode(log(time - MIN, '[info] current runtime'));
        return capture;
    };
    const replay = (initialManifest, jitter = false) => {
        let previousRotationManifest = initialManifest;
        let inconclusive = 0;
        for (let index = 0; index < 96; index++) {
            const time = captureAt(index) + (jitter && index % 2 ? 1000 : 0);
            const report = quickReport(makeCapture(time), dailyDeploy, { previousRotationManifest });
            if (report.checks.find(row => row.id === 'node-log').reason === 'coverage-unknown') inconclusive++;
            previousRotationManifest = report.rotationManifest;
        }
        return inconclusive;
    };
    assert.equal(replay(rotationManifest(dayStart - interval, manifestFiles)), 0);
    assert.equal(replay(rotationManifest(dayStart - interval, manifestFiles), true), 0);
    assert.equal(replay(null), 1);
    assert.equal(replay(null, true), 1);
});

test('advancing rotation replay keeps an evicted in-scope file inconclusive across jittered captures', () => {
    const interval = 15 * MIN;
    const rotationTimes = [
        at - 18 * HOUR, at - 12 * HOUR, at - 6 * HOUR,
        at + 6 * HOUR, at + 12 * HOUR, at + 18 * HOUR, at + 24 * HOUR
    ];
    const dayStart = at;
    const dailyDeploy = { ...deploy, at: dayStart - 5 * MIN };
    const manifestAt = generation => rotationTimes.slice(generation, generation + 3)
        .map(time => rotationName(time).slice('node-red/'.length));
    const makeCapture = time => {
        const capture = fixture();
        capture.at = time;
        const generation = Math.floor((time - dayStart) / (6 * HOUR));
        const names = manifestAt(generation);
        capture.rotationManifest = names;
        for (const [index, name] of names.entries()) {
            const rotationAt = rotationTimes[generation + index];
            const marker = rotationAt === dayStart + 6 * HOUR ?
                log(dailyDeploy.at, '[info] Started flows') : '';
            capture.files[`node-red/${name}`] = encode(marker + log(rotationAt - MIN, `[info] rotation ${generation + index}`));
        }
        const marker = generation === 0 ? log(dailyDeploy.at, '[info] Started flows') : '';
        capture.files['node-red/current'] = encode(marker + log(time - MIN, '[info] current runtime'));
        return { capture, names };
    };
    let previousRotationManifest = rotationManifest(dayStart - interval, manifestAt(0));
    let previousRotationGaps = [];
    let inconclusive = 0;
    for (let index = 0; index <= 97; index++) {
        const time = dayStart + index * interval + (index % 2 ? 1000 : 0);
        const { capture, names } = makeCapture(time);
        const report = quickReport(capture, dailyDeploy, { previousRotationManifest, previousRotationGaps });
        const nodeLog = report.checks.find(row => row.id === 'node-log');
        if (nodeLog.reason === 'coverage-unknown') inconclusive++;
        if (index === 97) {
            const evicted = rotationName(dayStart + 6 * HOUR).slice('node-red/'.length);
            assert.ok(report.rotationGaps.some(gap => gap.name === evicted));
            assert.equal(report.rotationManifest.files.includes(evicted), false);
            assert.equal(names.length, 3);
        }
        previousRotationManifest = report.rotationManifest;
        previousRotationGaps = report.rotationGaps;
    }
    assert.equal(inconclusive, 5);
});

test('a 30-minute capture gap preserves missing-rotation evidence', () => {
    const firstAt = at - 30 * MIN;
    const firstNames = [rotationName(firstAt - 12 * MIN), rotationName(firstAt - 7 * MIN), rotationName(firstAt - 2 * MIN)];
    const laterNames = [rotationName(at - 12 * MIN), rotationName(at - 7 * MIN), rotationName(at - 2 * MIN)];
    const makeCapture = (time, names) => {
        const capture = fixture();
        capture.at = time;
        capture.rotationManifest = names.map(name => name.slice('node-red/'.length));
        for (const [index, name] of names.entries()) {
            capture.files[name] = encode(log(time - (12 - index * 5) * MIN, `[info] rotation ${index}`));
        }
        capture.files['node-red/current'] = encode(log(time - MIN, '[info] current runtime'));
        return capture;
    };
    const first = quickReport(makeCapture(firstAt, firstNames), deploy);
    const afterGap = quickReport(makeCapture(at, laterNames), deploy, {
        previousRotationManifest: first.rotationManifest,
        previousRotationInventory: first.rotationInventory,
        previousRotationGaps: first.rotationGaps
    });
    const missing = firstNames.map(name => name.slice('node-red/'.length));
    assert.deepEqual(afterGap.rotationGaps.map(gap => gap.name), missing);
    const next = quickReport(makeCapture(at + 15 * MIN, laterNames), deploy, {
        previousRotationManifest: afterGap.rotationManifest,
        previousRotationInventory: afterGap.rotationInventory,
        previousRotationGaps: afterGap.rotationGaps
    });
    assert.deepEqual(next.rotationGaps.map(gap => gap.name), missing);
    assert.match(next.checks.find(check => check.id === 'node-log').detail, /previously missing rotations remain in scope/);
});

test('an incomplete manifest carries the last complete rotation inventory forward', () => {
    const names = [rotationName(at - 12 * MIN), rotationName(at - 7 * MIN), rotationName(at - 2 * MIN)];
    const makeCapture = (time, selectedNames, complete = true) => {
        const capture = fixture();
        capture.at = time;
        capture.rotationManifest = selectedNames.map(name => name.slice('node-red/'.length));
        capture.rotationManifestComplete = complete;
        for (const [index, name] of selectedNames.entries()) {
            capture.files[name] = encode(log(time - (12 - index * 5) * MIN, `[info] rotation ${index}`));
        }
        capture.files['node-red/current'] = encode(log(time - MIN, '[info] current runtime'));
        return capture;
    };
    const full = quickReport(makeCapture(at, names), deploy);
    const incomplete = quickReport(makeCapture(at + 15 * MIN, [names[0], names[2]], false), deploy, {
        previousRotationManifest: full.rotationManifest,
        previousRotationInventory: full.rotationInventory,
        previousRotationGaps: full.rotationGaps
    });
    assert.deepEqual(incomplete.rotationInventory.files, full.rotationInventory.files);
    assert.equal(incomplete.rotationManifest.valid, false);
    const recovered = quickReport(makeCapture(at + 30 * MIN, [names[0], names[2]]), deploy, {
        previousRotationManifest: incomplete.rotationManifest,
        previousRotationInventory: incomplete.rotationInventory,
        previousRotationGaps: incomplete.rotationGaps
    });
    assert.deepEqual(recovered.rotationGaps.map(gap => gap.name), [names[1].slice('node-red/'.length)]);
    assert.match(recovered.checks.find(check => check.id === 'node-log').detail, /previously missing rotations remain in scope/);
});

test('rotation gaps survive unknown deployment lookup until a verified window is restored', () => {
    const names = [rotationName(at - 12 * MIN), rotationName(at - 7 * MIN), rotationName(at - 2 * MIN)];
    const makeCapture = (time, selectedNames) => {
        const capture = fixture();
        capture.at = time;
        capture.rotationManifest = selectedNames.map(name => name.slice('node-red/'.length));
        for (const [index, name] of selectedNames.entries()) {
            capture.files[name] = encode(log(time - (12 - index * 5) * MIN, `[info] rotation ${index}`));
        }
        capture.files['node-red/current'] = encode(log(time - MIN, '[info] current runtime'));
        return capture;
    };
    const full = quickReport(makeCapture(at, names), deploy);
    const missing = quickReport(makeCapture(at + 15 * MIN, [names[0], names[2]]), deploy, {
        previousRotationManifest: full.rotationManifest,
        previousRotationInventory: full.rotationInventory,
        previousRotationGaps: full.rotationGaps
    });
    const unknownDeploy = quickReport(makeCapture(at + 30 * MIN, [names[0], names[2]]), null, {
        previousRotationManifest: missing.rotationManifest,
        previousRotationInventory: missing.rotationInventory,
        previousRotationGaps: missing.rotationGaps
    });
    assert.deepEqual(unknownDeploy.rotationGaps, missing.rotationGaps);
    const restored = quickReport(makeCapture(at + 45 * MIN, [names[0], names[2]]), deploy, {
        previousRotationManifest: unknownDeploy.rotationManifest,
        previousRotationInventory: unknownDeploy.rotationInventory,
        previousRotationGaps: unknownDeploy.rotationGaps
    });
    assert.deepEqual(restored.rotationGaps, missing.rotationGaps);
    assert.match(restored.checks.find(check => check.id === 'node-log').detail, /previously missing rotations remain in scope/);
});

test('a jittered healthy advancing day retains rotation coverage without warnings', () => {
    const interval = 15 * MIN;
    const dayStart = at - 95 * interval;
    const dailyDeploy = { ...deploy, at: dayStart - 5 * MIN };
    const rotationTimes = Array.from({ length: 12 }, (_, index) => dayStart - 36 * HOUR + index * 6 * HOUR);
    const rotationNames = rotationTimes.map(time => rotationName(time));
    const captureAt = index => dayStart + (index + 1) * interval + (index % 2 ? 1000 : 0);
    const makeCapture = (time, generation, previousAt) => {
        const capture = fixture();
        capture.at = time;
        const names = rotationNames.slice(generation, generation + 6);
        capture.rotationManifest = names.map(name => name.slice('node-red/'.length));
        for (const [index, name] of names.entries()) {
            const rotationIndex = generation + index;
            const rotationAt = rotationTimes[rotationIndex];
            const rows = [];
            for (let rowAt = rotationAt - 6 * HOUR; rowAt < rotationAt; rowAt += 5 * MIN) {
                rows.push(log(rowAt, rowAt === dailyDeploy.at ?
                    '[info] Started flows' : `[info] rotation ${rotationIndex}`));
            }
            const priorCurrent = index === 5 && previousAt !== null ?
                log(previousAt - MIN, '[info] current runtime') : '';
            capture.files[name] = encode(rows.join('') + priorCurrent);
        }
        const latestRotationAt = rotationTimes[generation + 5];
        const currentRows = [];
        for (let rowAt = latestRotationAt + MIN; rowAt < time - MIN; rowAt += 5 * MIN) {
            currentRows.push(log(rowAt, '[info] current runtime'));
        }
        currentRows.push(log(dailyDeploy.at, '[info] Started flows'));
        currentRows.push(log(time - MIN, '[info] current runtime'));
        capture.files['node-red/current'] = encode(currentRows.join(''));
        return capture;
    };
    const seedAt = dayStart;
    const seed = quickReport(makeCapture(seedAt, 0, null), dailyDeploy, {
        previousRotationManifest: rotationManifest(seedAt - interval,
            rotationNames.slice(0, 6).map(name => name.slice('node-red/'.length)))
    });
    let previousRotationManifest = seed.rotationManifest;
    let previousRotationInventory = seed.rotationInventory;
    let previousCurrentLogEvidence = seed.currentLogEvidence;
    let previousRotationGaps = seed.rotationGaps;
    let warningCount = 0;
    let firstWarning = null;
    for (let index = 0; index < 96; index++) {
        const time = captureAt(index);
        const generation = Math.floor((time - dayStart) / (6 * HOUR));
        const previousAt = index === 0 ? seedAt : captureAt(index - 1);
        const capture = makeCapture(time, generation, previousAt);
        const report = quickReport(capture,
            dailyDeploy, { previousRotationManifest, previousRotationInventory, previousCurrentLogEvidence, previousRotationGaps });
        const nodeLog = report.checks.find(check => check.id === 'node-log');
        if (nodeLog.level === 'WARN') {
            warningCount++;
            firstWarning ??= nodeLog.detail;
        }
        previousRotationManifest = report.rotationManifest;
        previousRotationInventory = report.rotationInventory;
        previousCurrentLogEvidence = report.currentLogEvidence;
        previousRotationGaps = report.rotationGaps;
    }
    assert.equal(warningCount, 0, firstWarning ?? undefined);
});

test('distinct records in the same millisecond do not prove a rotation boundary', () => {
    const capture = fixture();
    const boundary = at - MIN;
    capture.files[rotationName(boundary, 50000)] = encode(
        log(deploy.at, '[info] Started flows') + logFraction(boundary, 100000, '[info] first distinct record'));
    capture.files[rotationName(boundary, 1000000)] = encode(logFraction(boundary, 900000, '[info] second distinct record'));
    capture.files['node-red/current'] = encode(log(at - MIN, '[info] current runtime'));
    const check = quickReport(capture, deploy).checks.find(row => row.id === 'node-log');
    assert.equal(check.level, 'WARN');
    assert.equal(check.reason, 'coverage-unknown');
    assert.match(check.detail, /rotation continuity unproven/);
});

test('CPU diagnostics distinguish elevated load, unavailable counters and stale counters', () => {
    const check = capture => quickReport(capture, deploy).checks.find(row => row.id === 'cpu');
    const row = capture => {
        const name = 'perf-2026-12-15.jsonl';
        const perf = JSON.parse(Buffer.from(capture.files[name], 'base64').toString());
        return { name, perf };
    };
    const unavailable = fixture();
    const unavailablePerf = row(unavailable);
    unavailablePerf.perf.cpu = null;
    unavailable.files[unavailablePerf.name] = encode(JSON.stringify(unavailablePerf.perf));
    assert.equal(check(unavailable).reason, 'unavailable');

    const stale = fixture();
    const stalePerf = row(stale);
    stalePerf.perf.cpu.at = at - 16 * MIN;
    stale.files[stalePerf.name] = encode(JSON.stringify(stalePerf.perf));
    assert.equal(check(stale).reason, 'stale');

    const elevated = fixture();
    elevated.runtime.loadPerCore = 1;
    const cpuLoad = quickReport(elevated, deploy).checks.find(item => item.id === 'cpu-load');
    assert.equal(cpuLoad.level, 'WARN');
    assert.equal(cpuLoad.reason, 'elevated');
    assert.equal(check(elevated).level, 'PASS');
});

test('daily evidence counts missing capture intervals instead of inferring a complete window', () => {
    const quick = Array.from({ length: 97 }, (_, index) => ({ at: start + index * 15 * MIN }));
    assert.equal(missingQuickIntervals(quick, start, end), 0);
    assert.equal(missingQuickIntervals(quick.filter((_, index) => index !== 48), start, end), 1);
    assert.equal(missingQuickIntervals([], start, end), 96);
    assert.equal(missingQuickIntervals([...quick.slice(0, -1), { at: end - 2 * MIN }], start, end), 0,
        'offset captures inside the window still fill their scheduled slot');
    assert.equal(missingQuickIntervals([...quick.slice(0, -1), { at: end + 1 }], start, end), 1,
        'a post-window capture cannot fill the last interval');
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
        const check = quickReport(capture, deploy).checks.find(item => item.id === 'setpoint');
        assert.equal(check.level, expected);
        if (expected === 'FAIL') assert.equal(check.reason, 'controller-fault');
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

test('unknown log coverage preserves observed failures and redacts previews', () => {
    const capture = fixture();
    capture.files['node-red/current'] = encode(log(at - MIN, '[error] controller token=synthetic-secret'));
    const report = quickReport(capture, { ...deploy, at: at + MIN });
    assert.equal(report.checks.find(check => check.id === 'revision').level, 'WARN');
    const check = report.checks.find(check => check.id === 'node-log');
    assert.equal(check.level, 'FAIL');
    assert.match(check.detail, /coverage unknown.*controller token=\[redacted\]/);
    assert.doesNotMatch(check.detail, /synthetic-secret/);
    assert.equal(report.status, 'FAIL');
});

test('verified logs warn on SA1 connectivity errors but fail on unrelated errors', () => {
    const capture = fixture();
    const name = 'node-red/current';
    const base = Buffer.from(capture.files[name], 'base64').toString();
    const meter = '[error] [tuya-smart-device:SA1 power meter (heat pump)]';
    const known = ['Error: connection timed out', 'Error: Error from socket: connect EHOSTUNREACH',
        'Error from tuyaDevice. shouldTryReconnect = true, error  = {}'].map(message => log(at - MIN, `${meter} ${message}`));
    const result = () => quickReport(capture, deploy).checks.find(row => row.id === 'node-log');
    capture.files[name] = encode([base, ...known].join('\n'));
    assert.equal(result().level, 'WARN');
    assert.match(result().detail, /3× known: tracked by SA1-METER-HEALTH \/ TEMP-SENSOR-HEALTH/);
    capture.files[name] = encode([base, ...known, log(at, `${meter} Error: invalid session key`)].join('\n'));
    assert.equal(result().level, 'FAIL');
    assert.match(result().detail, /invalid session key/);
    for (const [source, message, configured, expected] of [
        [meter, 'Error: connection timed out; invalid session key', false, 'FAIL'],
        [meter, 'Error from tuyaDevice. shouldTryReconnect = true, error = {}', false, 'WARN'],
        [meter, 'Error from tuyaDevice. shouldTryReconnect = true, error = {"code":"EACCES","text":"ETIMEDOUT"}', false, 'FAIL'],
        [meter, 'Error from tuyaDevice. shouldTryReconnect = true, error = {"code":"ERR_OUT_OF_RANGE"}', false, 'FAIL'],
        [meter, 'connectDevice(): An error had occurred with tuya API on connect method : {"code":"EACCES","syscall":"connect"}', false, 'FAIL'],
        [meter, 'connectDevice(): An error had occurred with tuya API on connect method : {"errno":-113,"code":"EHOSTUNREACH","syscall":"connect"}', false, 'WARN'],
        [meter, 'connectDevice(): An error had occurred with tuya API on connect method : {}', false, 'WARN'],
        [meter, 'connectDevice(): An error had occurred with tuya API on connect method : {not-json}', false, 'FAIL'],
        [meter, 'connectDevice(): An error had occurred with tuya API on connect method : {"code":"ETIMEDOUT","syscall":"connect","message":"invalid key"}', false, 'FAIL'],
        ['[error] [function:Heat pump automations]', 'connectDevice(): An error had occurred with tuya API on connect method : {}', false, 'FAIL'],
        ['[error] [mqtt-broker:SolarAssistant]', 'Error: connect ECONNREFUSED', false, 'WARN'],
        ['[error] [mqtt-broker:SolarAssistant]', 'Error: connect ECONNREFUSED', true, 'WARN'],
        ['[error] [mqtt-broker:SolarAssistant]', 'Error: connect ECONNREFUSED', null, 'WARN'],
        ['[error] [mqtt-broker:SolarAssistant]', 'Unexpected authorization failure after connection refused', false, 'FAIL']
    ]) {
        capture.runtime.mqttConfigured = configured;
        capture.files[name] = encode(base + log(at, `${source} ${message}`));
        assert.equal(result().level, expected, message);
    }
});

test('error output redacts synthetic host, IP and secret before truncating to 160 characters', () => {
    const capture = fixture();
    const name = 'node-red/current';
    const host = ['synthetic-broker', 'example'].join('.');
    const ip = [192, 0, 2, 55].join('.');
    const secret = 'synthetic-only-password';
    capture.files[name] = encode(Buffer.from(capture.files[name], 'base64').toString() +
        log(at, `[error] connection to ${host} at ${ip}:1883 password=${secret}`) +
        log(at, `[error] ${'detail '.repeat(30)}END-OF-MESSAGE`));
    const detail = quickReport(capture, deploy).checks.find(row => row.id === 'node-log').detail;
    for (const value of [host, ip, secret, 'END-OF-MESSAGE']) assert.equal(detail.includes(value), false);
    assert.match(detail, /\[redacted host\].*\[redacted IP\].*password=\[redacted\]/);
    assert.equal(detail.split('; ').at(-1).slice('1× '.length).length, 160);
});

test('setpoint reports sanitized reason codes while preserving human details and levels', () => {
    for (const [mutate, code, reason, level] of [
        [r => { r.write = null; }, 'unavailable', 'not-published', 'WARN'],
        [r => { delete r.write; }, 'unavailable', 'feedback context unavailable', 'WARN'],
        [r => { r.write.phase = 'reading'; }, 'pending', 'pending verification', 'WARN'],
        [r => { r.write.sent = 29999; }, 'stale', 'stale', 'WARN'],
        [r => { r.writeChanged = true; r.setpoint++; }, 'superseded', 'write changed during read-back', 'WARN'],
        [r => { r.setpoint++; }, 'mismatched', 'mismatched', 'FAIL'],
        [r => { r.write.fault = true; }, 'controller-fault', 'controller fault', 'FAIL'],
        [r => { r.write.value = undefined; }, 'invalid-feedback', 'invalid feedback', 'WARN'],
        [r => { r.sampledAt.setpoint = at - 11000; }, 'predates-write', 'read-back predates write', 'WARN']
    ]) {
        const capture = fixture();
        mutate(capture.runtime);
        const result = quickReport(capture, deploy).checks.find(row => row.id === 'setpoint');
        assert.deepEqual(result, { id: 'setpoint', level, detail: `Setpoint read-back: ${reason}`, reason: code });
    }
    const preApply = quickReport(fixture(), { ...deploy, at: at - 9000 }).checks.find(row => row.id === 'setpoint');
    assert.deepEqual(preApply, { id: 'setpoint', level: 'WARN', detail: 'Setpoint read-back: pre-apply', reason: 'pre-apply' });
    const unknownApply = quickReport(fixture(), null).checks.find(row => row.id === 'setpoint');
    assert.equal(unknownApply.reason, 'apply-time-unknown');
    assert.equal(unknownApply.level, 'WARN');
});

test('collector reads the real node 01 ESS context and compares its monotonic write stamp', async () => {
    let ms = Number(process.hrtime.bigint() / 1000000n) - 5000;
    const sent = ms;
    let written;
    const essPath = '/Settings/CGwacs/AcPowerSetPoint';
    const bus = {
        connection: Object.assign(new EventEmitter(), { stream: { on() {}, destroy() {} } }),
        listNames: callback => callback(null, ['com.victronenergy.vebus.test']),
        invoke: ({ path }, callback) =>
            callback(null, ['v', [path === essPath ? written : path === '/DeviceInstance' ? 276 : 0]])
    };
    const controller = loadNode('01 Battery + Grid Controller.js', undefined, undefined, {
        dbus: { systemBus: () => bus },
        gridClock: { hrtime: { bigint: () => BigInt(ms) * 1000000n }, uptime: () => ms / 1000 }
    });
    const tick = offset => controller.run({ topic: 'grid-control-tick' }, { now: at + offset }).result;
    controller.context.set('batteryVoltage', 54);
    controller.context.set('batteryConsumedAh', 40);
    written = tick(0)[1].payload;
    ms += 4000;
    tick(4000);
    await new Promise(resolve => setImmediate(resolve));
    ms++;
    tick(4001);
    const reads = [];
    const capture = await collect(false, collectorApi(() => {
        reads.push('context');
        return controller.context.get('gridWriteFeedback');
    }), {
        fs: collectorFs(),
        execFileSync: (_command, args) => {
            if (!args.at(-1).includes(essPath)) return '[1]';
            reads.push('D-Bus');
            return JSON.stringify(written);
        }
    });
    assert.deepEqual(reads, ['context', 'D-Bus']);
    const { phase, value, sent: actualSent } = capture.runtime.write;
    assert.deepEqual({ phase, value, sent: actualSent }, { phase: 'verified', value: written, sent });
    assert.ok(capture.runtime.monotonicMs - sent >= 5000 && capture.runtime.monotonicMs - sent < 30000);
    const report = quickReport(capture, { ...deploy, at: capture.at - 60000 });
    assert.equal(report.checks.find(row => row.id === 'setpoint').level, 'PASS');
    controller.close();
});

test('quick and daily collectors skip only a proven cut performance record', async () => {
    const name = 'perf-2026-12-15.jsonl';
    const snapshot = Buffer.from(fixture().files[name], 'base64').toString();
    const prefix = `${snapshot}{"at":`;
    for (const [source, expected] of [
        [{ size: Buffer.byteLength(prefix), data: Buffer.from(`${prefix}0}\n`) }, snapshot],
        [{ data: Buffer.from(prefix) }, prefix],
        [{ data: Buffer.from(`{"broken"\n${snapshot}`) }, `{"broken"\n${snapshot}`]
    ]) {
        const history = 'perf-2026-12-14.jsonl';
        const checks = [];
        for (const archive of [false, true]) {
            const capture = await collect(archive, collectorApi(), { fs: collectorFs({
                [name]: source, [history]: { data: Buffer.from('corrupt older record\n') }
            }), execFileSync: () => '[]' });
            assert.equal(Object.hasOwn(capture.files, history), archive);
            assert.equal(Buffer.from(capture.files[name], 'base64').toString(), expected);
            const fixed = { ...fixture(), files: capture.files, unavailable: capture.unavailable };
            checks.push(quickReport(fixed, deploy).checks.filter(row =>
                ['perf-format', 'rss', 'cpu', 'perf-log'].includes(row.id)));
        }
        assert.deepEqual(checks[0], checks[1]);
        assert.deepEqual(checks[0].map(row => row.level), expected === snapshot ?
            ['PASS', 'PASS', 'PASS'] : ['WARN', 'WARN', 'WARN', 'WARN']);
    }
});

test('collector configuration evidence drives quick MQTT checks independently of telemetry', async () => {
    for (const [evidence, configured, level, status] of [
        [{ configured: true, checkedAt: at }, true, 'WARN', 'WARN'],
        [{ configured: false, checkedAt: at }, false, 'INFO', 'PASS'],
        [{ configured: false }, null, 'INFO', 'PASS'],
        [{ configured: false, checkedAt: 0 }, null, 'INFO', 'PASS'],
        [{ configured: false, checkedAt: at, extra: true }, null, 'INFO', 'PASS'],
        [undefined, null, 'INFO', 'PASS'],
        [null, null, 'INFO', 'PASS']
    ]) {
        const api = collectorApi();
        const collected = await collect(false, (method, url) => {
            if (url !== '/context/node/anenji-model/solarAssistantConfig') return api(method, url);
            assert.equal(method, 'GET');
            if (evidence === null) throw new Error('synthetic read failure');
            return JSON.stringify({ msg: evidence });
        }, { fs: collectorFs(), execFileSync: () => '[]' });
        assert.equal(collected.runtime.mqttConfigured, configured);
        const capture = fixture();
        capture.runtime.mqtt = null;
        capture.runtime.mqttConfigured = collected.runtime.mqttConfigured;
        const report = quickReport(capture, deploy);
        const mqtt = report.checks.find(row => row.id === 'mqtt');
        assert.equal(mqtt.level, level);
        if (configured === null) assert.match(mqtt.detail, /^configuration unknown:/);
        assert.equal(report.status, status);
    }
});

test('collector projects telemetry without probing settings or environment', async () => {
    const probes = [];
    const receivedAt = Date.now();
    const api = collectorApi();
    const collected = await collect(false, (method, url) => url === '/context/node/anenji-model/telemetry' ?
        JSON.stringify({ msg: { receivedAt, connected: true, metrics: { ignored: 1 } } }) : api(method, url), {
        fs: collectorFs({}, filename => { probes.push(filename); return ''; }),
        execFileSync: command => { probes.push(command); return '[]'; }
    });
    assert.deepEqual(probes, ['python3', 'python3']);
    assert.equal(collected.runtime.mqttConfigured, null);
    assert.deepEqual(collected.runtime.mqtt, { receivedAt, connected: true });
    const capture = fixture();
    capture.runtime.mqttConfigured = collected.runtime.mqttConfigured;
    const name = 'node-red/current';
    capture.files[name] = encode(Buffer.from(capture.files[name], 'base64').toString() +
        log(at, '[error] [mqtt-broker:SolarAssistant] Connection refused'));
    const report = quickReport(capture, deploy);
    assert.equal(report.checks.find(row => row.id === 'mqtt').level, 'PASS');
    const nodeLog = report.checks.find(row => row.id === 'node-log');
    assert.equal(nodeLog.level, 'WARN');
    assert.match(nodeLog.detail, /1× known: tracked by SOLARASSISTANT-CONFIG-EVIDENCE/);
    capture.files[name] = encode(Buffer.from(capture.files[name], 'base64').toString() +
        log(at, '[error] [mqtt-broker:SolarAssistant] authorization failure'));
    assert.equal(quickReport(capture, deploy).checks.find(row => row.id === 'node-log').level, 'FAIL');
});

test('setpoint checks stability only for a numeric mismatch and reports a failed recheck separately', async () => {
    for (const [value, after, expectedReads, reason, code, level] of [
        [undefined, undefined, 1, 'read-back unavailable', 'unavailable', 'WARN'],
        [1300, undefined, 2, 'feedback recheck unavailable', 'unavailable', 'WARN'],
        [1300, 'missing', 2, 'feedback recheck unavailable', 'unavailable', 'WARN'],
        [1300, 'changed', 2, 'write changed during read-back', 'superseded', 'WARN'],
        [1300, 'failed', 2, 'controller fault', 'controller-fault', 'FAIL'],
        [1300, 'same', 2, 'mismatched', 'mismatched', 'FAIL']
    ]) {
        let reads = 0;
        const write = { phase: 'verified', value: 1200, sent: Number(process.hrtime.bigint() / 1000000n) - 5000 };
        const capture = await collect(false, collectorApi(() => {
            if (++reads === 1 || after === 'same') return [null, write];
            if (after === 'changed') return [null, { ...write, sent: write.sent + 1 }];
            if (after === 'failed') return [null, { ...write, phase: 'failed', fault: 'synthetic read-back fault' }];
            if (after === 'missing') return [];
            throw new Error('synthetic context read failure');
        }), { fs: collectorFs(), execFileSync: (_command, args) => {
            if (!args.at(-1).includes('/Settings/CGwacs/AcPowerSetPoint')) return '[1]';
            if (value === undefined) throw new Error('synthetic D-Bus read failure');
            return JSON.stringify(value);
        } });
        assert.equal(reads, expectedReads);
        const report = quickReport(capture, { ...deploy, at: capture.at - 60000 });
        const check = report.checks.find(row => row.id === 'setpoint');
        assert.deepEqual(check, { id: 'setpoint', level, detail: `Setpoint read-back: ${reason}`, reason: code });
        if (after === 'failed') {
            assert.equal(capture.runtime.write.fault, 'synthetic read-back fault');
            assert.equal(report.status, 'FAIL');
        }
    }
});

test('ledger retains setpoint poll reasons and counts warning reasons with legacy fallback', () => {
    const capture = fixture();
    const report = quickReport(capture, deploy);
    const files = Object.fromEntries(Object.entries(capture.files).map(([name, value]) =>
        [name, Buffer.from(value, 'base64')]));
    const base = report.checks.find(check => check.id === 'setpoint');
    const quick = [
        ['pending', 'WARN'], ['superseded', 'WARN'], [undefined, 'WARN'],
        [null, 'PASS'], ['unrecognized', 'WARN']
    ].map(([reason, level], index) => ({ ...report, at: start + index * 15 * MIN, checks: report.checks.map(check =>
        check.id !== 'setpoint' ? check : { ...base, level,
            ...(reason === undefined ? {} : { reason }) }) }));
    const ledger = makeLedger({ files, report, quick, registry: featureRegistry(), baselines: {},
        evidence: { archive: 'evidence/test' }, end });
    assert.deepEqual(ledger.setpointPolls, [
        { at: start, level: 'WARN', reason: 'pending' },
        { at: start + 15 * MIN, level: 'WARN', reason: 'superseded' },
        { at: start + 30 * MIN, level: 'WARN', reason: 'unknown' },
        { at: start + 45 * MIN, level: 'PASS', reason: null },
        { at: start + 60 * MIN, level: 'WARN', reason: 'unknown' }
    ]);
    assert.deepEqual(ledger.setpointWarningsByReason, { pending: 1, superseded: 1, unknown: 2 });
    assert.equal(ledger.supersededFeedbackCount, 1);
    assert.equal(ledger.gridLiveEncode.window.metrics.setpointFeedbackFailures, 0);
    assert.equal(ledger.gridLiveEncode.window.metrics.setpointFeedbackSuperseded, 1);
});

test('ledger retains post-apply setpoint warnings when the deployment leaves only a partial observation window', () => {
    const capture = fixture();
    const report = quickReport(capture, deploy);
    const files = Object.fromEntries(Object.entries(capture.files).map(([name, value]) =>
        [name, Buffer.from(value, 'base64')]));
    const partialDeploy = { ...deploy, at: start + HOUR };
    const pollAt = partialDeploy.at + MIN;
    const quickReportForPoll = quickReport(capture, partialDeploy);
    const warningPoll = { ...quickReportForPoll, at: pollAt, checks: quickReportForPoll.checks.map(check =>
        check.id === 'setpoint' ? { ...check, level: 'WARN', detail: 'Setpoint read-back: pending verification', reason: 'pending' } : check) };
    const ledger = makeLedger({ files, report: { ...report, deploy: partialDeploy }, quick: [warningPoll],
        registry: featureRegistry(), baselines: {}, evidence: { archive: 'evidence/test' }, end });
    assert.equal(ledger.flagRows[0].window, null);
    assert.deepEqual(ledger.setpointPolls, [{ at: pollAt, level: 'WARN', reason: 'pending' }]);
    assert.deepEqual(ledger.setpointWarningsByReason, { pending: 1 });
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

test('GX capture retries a lost stream once with a fresh compressed read and records recovery', () => {
    let attempts = 0;
    const lost = Object.assign(new Error('private'), { status: 255, stderr: 'Connection reset by peer', stdout: '{' });
    const result = captureGX('gx-test', true, (tool, args, options) => {
        assert.equal(tool, 'ssh');
        assert.equal(options.encoding, undefined);
        assert.match(options.input.toString(), /createGzip/);
        assert.ok(args.includes('StrictHostKeyChecking=yes'));
        assert.equal(args.at(-1), 'node - archive');
        assert.ok(options.timeout > 90000 && options.timeout <= 165000);
        if (++attempts === 1) throw lost;
        return gzipSync('{"at":42}');
    });
    assert.deepEqual(result, { at: 42, transportRetry: 'GX_DISCONNECTED' });
    assert.equal(attempts, 2);
});

test('GX capture bounds retries and keeps SSH diagnostics private', () => {
    for (const [failure, code, expected] of [
        [{ status: 255, stderr: 'Timeout, server not responding' }, 'GX_DISCONNECTED', 2],
        [{ status: 255, stderr: 'Host key verification failed. Connection closed' }, 'GX_SSH_AUTH', 1],
        [{ status: 255, stderr: 'Permission denied' }, 'GX_SSH_AUTH', 1],
        [{ status: 255 }, 'GX_SSH', 1],
        [{ code: 'ETIMEDOUT' }, 'GX_TIMEOUT', 1],
        [{ code: 'ENOBUFS' }, 'GX_SIZE_LIMIT', 1],
        [{ status: 1 }, 'GX_COMMAND', 1]
    ]) {
        let calls = 0;
        assert.throws(() => captureGX('gx-test', false, () => {
            calls++;
            throw Object.assign(new Error('private'), failure);
        }), { code, message: 'GX capture failed' });
        assert.equal(calls, expected);
    }
    let reads = 0;
    assert.throws(() => captureGX('gx-test', false, () => { reads++; return gzipSync('{'); }), SyntaxError);
    assert.equal(reads, 1);
});

test('only a matching verified read-back can replace pending ESS evidence', async () => {
    for (const [phase, changed, expected] of [
        ['verified', false, 'PASS'], ['verified', true, 'WARN'], ['failed', true, 'FAIL'],
        ['pending', false, 'WARN'], ['missing', false, 'WARN']
    ]) {
        const initial = { phase: 'pending', value: 1200, sent: Number(process.hrtime.bigint() / 1000000n) - 5000 };
        let reads = 0;
        const capture = await collect(false, collectorApi(() => {
            if (++reads === 1) return [null, initial];
            if (phase === 'missing') throw new Error('missing context');
            return [null, { ...initial, phase, sent: initial.sent + Number(changed) }];
        }), { fs: collectorFs(), wait: async () => {}, execFileSync: (_cmd, args) =>
            args.at(-1).includes('AcPowerSetPoint') ? '1200' : '[1]' });
        const report = quickReport(capture, { ...deploy, at: capture.at - 60000 });
        assert.equal(report.checks.find(row => row.id === 'setpoint').level, expected);
        assert.equal(reads, phase === 'pending' ? 9 : 2);
        const check = report.checks.find(row => row.id === 'setpoint');
        if (phase === 'missing') assert.equal(check.reason, 'unavailable');
        if (phase === 'verified' && changed) assert.equal(check.reason, 'superseded');
    }
});

test('defrost flags without a rule are valid, but other incomplete automation rows block coverage', () => {
    const { observe } = require('../tools/gx/verify-ledger');
    const flag = { t: at, kind: 'flag', text: 'defrost flag OFF (timer)' };
    for (const [event, invalid] of [[flag, false], [{ ...flag, text: 'unknown' }, true],
        [{ ...flag, rule: null }, true], [{ ...flag, kind: 'write' }, true]]) {
        const files = { 'automations/2026-12-17.jsonl': Buffer.from(jsonl([event, { t: at, rule: 'grid_feedback' }])) };
        const report = observe(files, [], at - HOUR, at, deploy);
        assert.equal(report.malformed.includes('automations'), invalid);
        assert.equal(report.metrics.setpointFeedbackFailures, 1);
    }
});

test('ESS feedback can settle through reading on the next control ticks', async () => {
    for (const start of ['pending', 'reading']) {
        let seconds = 0;
        const sent = Number(process.hrtime.bigint() / 1000000n) - 7000;
        const capture = await collect(false, collectorApi(() => {
            const phase = seconds >= 7 ? 'verified' : seconds >= 5 ? 'reading' : start;
            return [null, { phase, value: 1200, sent }];
        }), { fs: collectorFs(), wait: async ms => { seconds += ms / 1000; },
            execFileSync: (_cmd, args) => args.at(-1).includes('AcPowerSetPoint') ? '1200' : '[1]' });
        const check = quickReport(capture, { ...deploy, at: capture.at - 60000 }).checks.find(row => row.id === 'setpoint');
        assert.equal(check.level, 'PASS');
        assert.equal(seconds, 7);
    }
});
