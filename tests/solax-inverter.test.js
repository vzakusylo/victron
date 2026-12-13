const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const solaxPerf = require('node:perf_hooks');
const { solaxDecode, solaxReply, solaxRequest } = require('../lib/solax/protocol');
const { solaxDecision, solaxDecisionDetail } = require('../lib/solax/control');
const { SOLAX_RESTART_LIMIT_MS, solaxRestartBegin, solaxRestartCommandAllowed, solaxRestartRecoverBegin,
    solaxRestartRecoverVerifyBegin, solaxRestartCanStart, solaxRestartTransition } = require('../lib/solax/restart');
const { solaxHistoryDay, solaxHistorySample, solaxAppendHistory, solaxReadHistory } = require('../lib/solax/history');
const { loadLifecycle, loadNode, readSource, ROOT } = require('./harness');
const { expand } = require('../tools/includes');
const { wrapNode } = require('../tools/perf/wrap-node');

const now = 100000;
const state = { online: true, at: now, runMode: 2, useMode: 0, soc: 77, batteryV: 378.7 };
const grid = { at: now, budgetW: 2000, measuredW: 3300 };
const decide = (input = {}) => solaxDecision({ mode: 'On', now, state, grid, ...input });
const noNeed = { candidates: { tier: 0, shaving: 0, charge: 0, budget: 0 }, winner: null };
const held = reason => ({ ...noNeed, watts: 0, reason });
const writeRestart = (restart, at, ok = true, error = 'write failed') => solaxRestartTransition(restart,
    { type: 'write', phase: restart.phase, ok, error }, at);
const assertRestartJournalPhase = (config, journalPath, phase = 'on-confirmed') => {
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, phase);
};

test('restart state machine releases control, cycles off and on, and verifies the resumed run mode', () => {
    let restart = solaxRestartBegin(now);
    assert.equal(restart.command, 'release');
    restart = writeRestart(restart, now);
    assert.equal(restart.command, 'unlock');
    restart = writeRestart(restart, now);
    assert.equal(restart.command, 'off');
    restart = writeRestart(restart, now);
    assert.equal(restart.phase, 'wait-off');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 3 }, now + 1000);
    assert.equal(restart.phase, 'wait-delay');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 3 }, now + 11000);
    assert.equal(restart.command, 'unlock');
    restart = writeRestart(restart, now + 11000);
    assert.equal(restart.command, 'on');
    restart = writeRestart(restart, now + 11000);
    assert.equal(restart.phase, 'wait-on');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 9 }, now + 20000);
    assert.equal(restart.status, 'done');
    assert.equal(restart.runMode, 9);
});

test('a System Off retry retains the original absolute retry cutoff', () => {
    const waitOff = { status: 'running', phase: 'wait-off', step: 'wait for inverter to stop', command: null,
        attempts: 1, startedAt: now, deadlineAt: now + 30000 };
    const retry = solaxRestartTransition(waitOff, { type: 'tick', runMode: 2 }, now + 29000);
    assert.equal(retry.phase, 'system-off');
    assert.equal(retry.retryDeadlineAt, now + 30000);
});

test('a fresh pre-deadline On sample confirms wait-on when later telemetry fails', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1,
        onAttemptedBootId: 'test-boot-id', onAttemptedUptime: 100 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    const requests = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        requests.push({ fc, address });
        if (fc === 6 || fc === 16) assert.fail('wait-on verification must not write');
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) throw Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' });
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 120000;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restart.status, 'done');
    assert.equal(runtime.restart.onTimedOut, undefined);
    assert.equal(runtime.restartRecoveryPending, false);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-confirmed');
    assert.deepEqual(requests, [{ fc: 4, address: 0 }, { fc: 4, address: 0x100 }]);
});

test('a partial Off sample advances wait-off when later telemetry fails', async () => {
    const config = memoryConfigFs();
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.restart = { status: 'running', phase: 'wait-off', step: 'wait for inverter to stop', command: null,
        attempts: 1, startedAt: 0, deadlineAt: 30000, failure: null };
    runtime.restartJournal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now,
        host: 'fixture', unit: 1 };
    runtime.restartRecoveryPending = true;
    runtime.restartControlPaused = true;
    runtime.nextMonotonic = 0;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) throw Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' });
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 1000;
    await model.run({ topic: 'solax-tick' }, { now: now + 1000 }).result;
    assert.equal(runtime.restart.phase, 'wait-delay');
    assert.notEqual(runtime.restart.offTimedOut, true);
    assert.equal(runtime.restart.deadlineAt, 11000);
});

test('a partial On sample cannot authorize a System Off retry after later telemetry fails', async () => {
    const config = memoryConfigFs();
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.restart = { status: 'running', phase: 'wait-off', step: 'wait for inverter to stop', command: null,
        attempts: 1, startedAt: 0, deadlineAt: 30000, failure: null };
    runtime.restartJournal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now,
        host: 'fixture', unit: 1 };
    runtime.restartRecoveryPending = true;
    runtime.restartControlPaused = true;
    runtime.nextMonotonic = 0;
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) writes.push({ fc, address });
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) throw Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' });
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 1000;
    await model.run({ topic: 'solax-tick' }, { now: now + 1000 }).result;
    assert.equal(runtime.restart.phase, 'wait-off');
    assert.deepEqual(writes, []);
});

test('cold recovery retains the On verification budget from same-boot uptime', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now,
        host: 'fixture', unit: 1, onAttemptedBootId: 'test-boot-id', onAttemptedUptime: 100 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork, () => 220);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.equal(runtime.restart.deadlineAt, now + 60000);
    assert.equal(runtime.restart.onTimingUnverified, false);
});

test('legacy cold recovery reports unverified timing instead of timely success', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    runtime.nextMonotonic = 0;

    await model.run({ topic: 'solax-tick' }, { now: now + 1 }).result;
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /verification timing is unverified/);
});

test('restart commands are accepted only in their matching state-machine phases', () => {
    for (const [phase, command] of [
        ['release', 'release'], ['unlock-off', 'unlock'], ['unlock-on', 'unlock'], ['system-off', 'off'],
        ['system-on', 'on'], ['recovery-unlock', 'recovery-unlock'], ['recovery-on', 'recovery-on'],
        ['wait-off', null], ['wait-delay', null], ['wait-on', null], ['recovery-delay', null]
    ]) assert.equal(solaxRestartCommandAllowed(phase, command), true);
    assert.equal(solaxRestartCommandAllowed('system-off', 'on'), false);
    assert.equal(solaxRestartCommandAllowed('recovery-on', 'off'), false);
    assert.equal(solaxRestartCommandAllowed('system-off', 'unexpected'), false);
    assert.equal(solaxRestartCommandAllowed('constructor', 'release'), false);
    assert.equal(solaxRestartCommandAllowed('system-off', null), false);
    assert.equal(solaxRestartCommandAllowed('wait-on', 'on'), false);
});

test('restart continues to the safe delay when inverter-off confirmation times out', () => {
    let restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    assert.equal(restart.deadlineAt, now + 30000);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 30000);
    assert.equal(restart.phase, 'wait-delay');
    assert.equal(restart.offTimedOut, true);
    assert.match(restart.step, /Off confirmation timed out/);
    assert.equal(restart.deadlineAt, now + 40000);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 40000);
    restart = writeRestart(restart, now + 40000);
    restart = writeRestart(restart, now + 40000);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 50000);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.message, 'Restart unverified: System On confirmed, but System Off was not observed');
});

test('a late Off sample does not count as timely stop confirmation', () => {
    let restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 30001);
    assert.equal(restart.phase, 'wait-delay');
    assert.equal(restart.offTimedOut, true);
    assert.match(restart.step, /Off confirmation timed out/);

    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 3 }, now + 40001);
    restart = writeRestart(restart, now + 40001);
    restart = writeRestart(restart, now + 40001);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 50000);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.message, 'Restart unverified: System On confirmed, but System Off was not observed');
});

test('a late On sample preserves the verification timeout outcome', () => {
    let restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 3 }, now + 1);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 3 }, now + 10001);
    restart = writeRestart(restart, now + 10001);
    restart = writeRestart(restart, now + 10001);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 190002);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.message, 'Timed out waiting for the inverter to return; System On was confirmed late');
});

test('a pre-deadline On reply stays timely when later telemetry crosses the deadline', () => {
    let restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 1);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 10001);
    restart = writeRestart(restart, now + 10001);
    restart = writeRestart(restart, now + 10001);

    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2, observedAt: now + 190000 }, now + 200002);
    assert.equal(restart.status, 'done');
    assert.equal(restart.onTimedOut, undefined);
});

test('an On reply received after its verification deadline remains timed out', () => {
    const restart = { status: 'running', phase: 'wait-on', step: 'wait for inverter to return', command: null,
        attempts: 0, startedAt: now, deadlineAt: now + 1000, failure: null };
    const result = solaxRestartTransition(restart,
        { type: 'tick', runMode: 2, observedAt: now + 1001 }, now + 2000);
    assert.equal(result.status, 'failed');
    assert.equal(result.onTimedOut, true);
});

test('an ordinary System On verification timeout tells the operator how to recover', () => {
    let restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 1000);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 11000);
    restart = writeRestart(restart, now + 11000);
    restart = writeRestart(restart, now + 11000);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 191000);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.onTimedOut, true);
    assert.match(restart.message, /check the inverter and turn it On locally if it is Off/i);
});

test('restart recovery tries System On once and verifies it without ever sending System Off', () => {
    let restart = solaxRestartRecoverBegin(now - 10000);
    assert.equal(restart.phase, 'recovery-delay');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: null }, now);
    assert.equal(restart.command, 'recovery-unlock');
    restart = solaxRestartTransition(restart, { type: 'write', phase: restart.phase, ok: false,
        error: 'unlock failed' }, now);
    assert.equal(restart.command, 'recovery-on');
    restart = solaxRestartTransition(restart, { type: 'write', phase: restart.phase, ok: true }, now);
    assert.equal(restart.phase, 'wait-on');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 1000);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.message, 'Failed at recover System On after Node-RED restart; system on was restored');

    restart = solaxRestartRecoverBegin(now - 10000);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: null }, now);
    restart = solaxRestartTransition(restart, { type: 'write', phase: restart.phase, ok: true }, now);
    restart = solaxRestartTransition(restart, { type: 'write', phase: restart.phase, ok: false,
        error: 'On failed' }, now);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.command, null);
});

test('cold restart recovery waits a full ten seconds and verifies a prior On attempt only', () => {
    let restart = solaxRestartRecoverBegin(now);
    assert.equal(restart.phase, 'recovery-delay');
    assert.equal(restart.command, null);
    assert.equal(restart.deadlineAt, now + 10000);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 9999);
    assert.equal(restart.command, null);
    assert.equal(restart.status, 'running');
    assert.equal(restart.phase, 'recovery-delay');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 10000);
    assert.equal(restart.command, 'recovery-unlock');

    restart = solaxRestartRecoverBegin(now);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 10000);
    assert.equal(restart.status, 'done');
    assert.match(restart.message, /already On after Node-RED restart/i);

    restart = solaxRestartRecoverVerifyBegin(now);
    assert.equal(restart.phase, 'wait-on');
    assert.equal(restart.command, null);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 1000);
    assert.equal(restart.status, 'running');
    assert.equal(restart.command, null);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 180000);
    assert.equal(restart.status, 'failed');
    assert.match(restart.message, /turn it On locally if it is Off/);
});

test('cold recovery preserves a recorded Off timeout or restart failure', () => {
    let restart = { ...solaxRestartRecoverBegin(now - 10000), offTimedOut: true };
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.message, 'Restart unverified: System On was confirmed, but System Off was not observed before Node-RED restart');

    restart = { ...solaxRestartRecoverBegin(now - 10000),
        failure: { step: 'turn System Off', error: 'write acknowledgement lost' } };
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now);
    assert.equal(restart.status, 'failed');
    assert.equal(restart.message, 'Failed at turn System Off; System On was confirmed after Node-RED restart');
});

test('restart retries preparation failures without sending System On, and reports failed On writes', () => {
    let restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now, false, 'lost acknowledgement');
    assert.equal(restart.attempts, 1);
    restart = writeRestart(restart, now, false, 'lost acknowledgement');
    assert.equal(restart.status, 'failed');
    assert.equal(restart.phase, 'release');
    assert.equal(restart.command, null);
    assert.equal(restart.failure.step, 'release remote command');
    assert.match(restart.message, /System Off was not sent/);

    restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now, false, 'unlock failed');
    assert.equal(restart.attempts, 1);
    restart = writeRestart(restart, now, false, 'unlock failed');
    assert.equal(restart.status, 'failed');
    assert.equal(restart.phase, 'unlock-off');
    assert.equal(restart.command, null);
    assert.match(restart.message, /System Off was not sent/);

    restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 1);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 10001);
    restart = writeRestart(restart, now + 10001);
    restart = writeRestart(restart, now, false, 'write exception');
    assert.equal(restart.attempts, 0);
    assert.equal(restart.phase, 'wait-on');
    assert.equal(restart.status, 'running');
    assert.equal(restart.command, null);
    assert.equal(restart.deadlineAt, now + 180000);
    assert.equal(restart.step, 'verify inverter after unacknowledged System On write');
});

test('lost System Off acknowledgements wait for stop telemetry and the On delay before recovery', () => {
    let restart = solaxRestartBegin(now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now);
    restart = writeRestart(restart, now, false, 'lost Off acknowledgement');
    assert.equal(restart.phase, 'wait-off');
    assert.equal(restart.command, null);
    assert.equal(restart.deadlineAt, now + 30000);
    assert.equal(restart.failure.step, 'turn system off');
    assert.equal(restart.attempts, 1);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 1000);
    assert.equal(restart.phase, 'system-off');
    assert.equal(restart.command, 'off');
    restart = writeRestart(restart, now + 1000, false, 'lost retry acknowledgement');
    assert.equal(restart.phase, 'wait-off');
    assert.equal(restart.attempts, 2);
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 2 }, now + 2000);
    assert.equal(restart.phase, 'wait-off');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: 0 }, now + 3000);
    assert.equal(restart.phase, 'wait-delay');
    restart = solaxRestartTransition(restart, { type: 'tick', runMode: null }, now + 13000);
    assert.equal(restart.command, 'unlock');
});

test('restart rate limit blocks running requests and starts for ten minutes', () => {
    assert.equal(SOLAX_RESTART_LIMIT_MS, 600000);
    assert.equal(solaxRestartCanStart(false, undefined, now), true);
    assert.equal(solaxRestartCanStart(true, undefined, now), false);
    assert.equal(solaxRestartCanStart(false, now, now + SOLAX_RESTART_LIMIT_MS - 1), false);
    assert.equal(solaxRestartCanStart(false, now, now + SOLAX_RESTART_LIMIT_MS), true);
});

test('Normal and Normal (R) can push or hold; Idle and Standby cannot push', () => {
    const detail = (runMode, measuredW, previousW = 0) => solaxDecisionDetail({
        mode: 'On', now, state: { ...state, runMode }, grid: { ...grid, measuredW }, previousW
    });
    for (const runMode of [2, 20]) {
        assert.deepEqual(detail(runMode, 3300), { watts: -250, winner: 'budget',
            candidates: { ...noNeed.candidates, budget: 1000 } });
        assert.deepEqual(detail(runMode, 2000), held('target at zero'));
    }
    for (const runMode of [9, 10]) {
        assert.deepEqual(detail(runMode, 3300), held('inverter not Normal'));
        assert.deepEqual(detail(runMode, 3300, -250), held('inverter not Normal'));
    }
});
const request = solaxRequest;
const emptyStats = () => ({ count: 0, timeouts: 0, reconnects: 0 });
const historyDisk = () => ({ mkdir: async () => {}, appendFile: async () => {}, readdir: async () => [] });
const missingSyncFile = () => { throw Object.assign(Error('Missing file'), { code: 'ENOENT' }); };
const loadSolax = (disk = historyDisk(), settings = {}, timing = solaxPerf, network = require('net'), uptime = () => 100,
    bootId = 'test-boot-id') => {
    let monotonic = 0;
    const files = new Map();
    const handles = new Map();
    let nextHandle = 0;
    const fs = {
        promises: disk,
        readFileSync(path) {
            if (path === '/proc/sys/kernel/random/boot_id') return `${bootId}\n`;
            if (files.has(path)) return files.get(path);
            throw Object.assign(Error('Missing file'), { code: 'ENOENT' });
        },
        mkdirSync() {}, openSync(path) { const handle = ++nextHandle; handles.set(handle, path); return handle; },
        fchmodSync() {}, fsyncSync() {}, closeSync() {}, chmodSync() {},
        writeFileSync(handleOrPath, data) {
            const path = handles.get(handleOrPath) || handleOrPath;
            files.set(path, String(data));
        },
        renameSync(from, to) {
            if (!files.has(from)) return;
            files.set(to, files.get(from));
            files.delete(from);
        },
        unlinkSync(path) {
            if (!files.delete(path)) throw Object.assign(Error('Missing file'), { code: 'ENOENT' });
        }
    };
    const syncFs = { ...fs, ...settings };
    fs.promises = {
        ...disk,
        mkdir: async (...args) => syncFs.mkdirSync(...args),
        open: async (...args) => {
            const handle = syncFs.openSync(...args);
            return {
                chmod: async mode => syncFs.fchmodSync(handle, mode),
                writeFile: async (...writeArgs) => syncFs.writeFileSync(handle, ...writeArgs),
                sync: async () => syncFs.fsyncSync(handle),
                close: async () => syncFs.closeSync(handle)
            };
        },
        rename: async (...args) => syncFs.renameSync(...args),
        unlink: async (...args) => syncFs.unlinkSync(...args)
    };
    const clock = timing === solaxPerf ? { performance: { now: () => monotonic } } : timing;
    const moduleFs = { ...fs, ...settings,
        readFileSync(path, ...args) {
            if (path === '/proc/sys/kernel/random/boot_id') return `${bootId}\n`;
            return settings.readFileSync ? settings.readFileSync(path, ...args) : fs.readFileSync(path, ...args);
        } };
    const model = loadNode('77 SolaX inverter.js',
        `return (async () => { ${readSource('77 SolaX inverter.js')}\n })();`, undefined,
        { fs: moduleFs, crypto: require('node:crypto'), solaxPerf: clock, solaxOs: { uptime }, net: network });
    if (timing === solaxPerf) {
        const run = model.run;
        model.run = (msg, opts) => {
            monotonic = opts?.now === undefined ? Date.now() : new Date(opts.now).getTime();
            return run(msg, opts);
        };
    }
    return model;
};
const noNetwork = { createConnection() { throw Error('Unexpected test network connection'); } };

function memoryConfigFs(initial = {}) {
    const files = new Map(Object.entries(initial));
    const handles = new Map();
    const events = [];
    let nextHandle = 0;
    return {
        files,
        events,
        handles,
        settings: {
            readFileSync(path) {
                if (files.has(path)) return files.get(path);
                throw Object.assign(Error('Missing file'), { code: 'ENOENT' });
            },
            mkdirSync(path) { events.push(`mkdir:${path}`); },
            openSync(path, flags, mode) {
                const handle = ++nextHandle;
                handles.set(handle, path);
                events.push(`open:${path}:${flags}:${mode ?? ''}`);
                return handle;
            },
            fchmodSync(handle, mode) { events.push(`chmod:${handles.get(handle)}:${mode}`); },
            writeFileSync(handleOrPath, data) {
                const path = handles.get(handleOrPath) || handleOrPath;
                files.set(path, String(data));
                events.push(`write:${path}:${String(data).trim()}`);
            },
            fsyncSync(handle) { events.push(`fsync:${handles.get(handle)}`); },
            closeSync(handle) { events.push(`close:${handles.get(handle)}`); },
            renameSync(from, to) {
                events.push(`rename:${from}:${to}`);
                if (!files.has(from)) throw Error(`Missing temp file: ${from}`);
                files.set(to, files.get(from));
                files.delete(from);
            },
            unlinkSync(path) {
                if (!files.delete(path)) throw Object.assign(Error('Missing file'), { code: 'ENOENT' });
                events.push(`unlink:${path}`);
            }
        }
    };
}

function delayCooldownFsync(config, occurrence = 0) {
    let release;
    let matches = 0;
    let waiting = false;
    const settings = {
        ...config.settings,
        fsyncSync(handle) {
            const path = config.handles.get(handle);
            if (path?.includes('solax-restart-cooldown.json.tmp.') && matches++ === occurrence) {
                waiting = true;
                return new Promise(resolve => {
                    release = () => {
                        config.settings.fsyncSync(handle);
                        waiting = false;
                        resolve();
                    };
                });
            }
            return config.settings.fsyncSync(handle);
        }
    };
    return {
        settings,
        get waiting() { return waiting; },
        release() {
            assert.equal(typeof release, 'function', 'cooldown fsync should be pending');
            release();
        }
    };
}

function delayPathFsync(config, targetPath, occurrence) {
    let matches = 0;
    let release;
    let reject;
    let waiting = false;
    const settings = {
        ...config.settings,
        fsyncSync(handle) {
            if (config.handles.get(handle) === targetPath && matches++ === occurrence) {
                waiting = true;
                return new Promise((resolve, rejectPromise) => {
                    release = () => {
                        config.settings.fsyncSync(handle);
                        waiting = false;
                        resolve();
                    };
                    reject = error => {
                        waiting = false;
                        rejectPromise(error);
                    };
                });
            }
            return config.settings.fsyncSync(handle);
        }
    };
    return {
        settings,
        get waiting() { return waiting; },
        release() {
            assert.equal(typeof release, 'function', 'directory fsync should be pending');
            release();
        },
        reject(error) {
            assert.equal(typeof reject, 'function', 'directory fsync should be pending');
            reject(error);
        }
    };
}

function fixtureReply(pdu, { soc = 77, volts = 3787 } = {}) {
    if (pdu[0] === 3) return Array(7).fill(0);
    if (pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
    return Object.assign(Array(38).fill(0), { 9: 2, 20: volts, 28: soc });
}

test('telemetry scales registers and decodes signed low-word-first power', () => {
    const input = Object.assign(Array(38).fill(0), { 0: 2312, 1: 8, 2: 65535, 7: 5002,
        9: 2, 20: 3787, 21: 65525, 22: 65091, 28: 77, 36: 15, 37: 25 });
    const remote = [1, 0, 65036, 65535, 0, 0, 65091, 65535, 0, 0, 5500, 0, 60036, 65535];
    assert.deepEqual(solaxDecode(input, remote, [3, 0, 0, 0, 0, 30, 40]), {
        gridV: 231.2, gridA: 0.8, inverterW: -1, deliveredW: -1, hz: 50.02, inverterC: 0, runMode: 2,
        batteryV: 378.7, batteryA: -1.1, batteryW: -445, soc: 77, bmsChargeA: 1.5, bmsDischargeA: 2.5,
        remoteMode: 1, finish: 0, targetW: -500, realW: -445, upperW: 5500, lowerW: -5500,
        useMode: 3, chargeMaxA: 3, dischargeMaxA: 4
    });
});

test('delivered power uses inverter telemetry when remote real remains zero', () => {
    const input = Object.assign(Array(38).fill(0), { 2: 500, 20: 3787, 22: 65471 });
    const state = solaxDecode(input, Array(14).fill(0), Array(7).fill(0));
    assert.equal(state.realW, 0);
    assert.equal(state.inverterW, 500);
    assert.equal(state.deliveredW, 500);
    const sample = solaxHistorySample(now, { ...state, online: true, stale: false, mode: 'On' }, grid, { watts: 0 });
    assert.equal(sample.deliveredW, 500);
    assert.match(require('../lib/solax/logging').solaxLogLine({ ...state, mode: 'On' }, grid, { watts: 0 }),
        /delivered=500 W.*target\/rawReal=0\/0 W/);
});

test('delivered power falls back to battery power when AC is missing, and is null for stale telemetry', () => {
    const input = Array(38).fill(0);
    input[2] = undefined;
    input[22] = 65536 - 465;
    const state = solaxDecode(input, Array(14).fill(0), Array(7).fill(0));
    assert.equal(state.inverterW, null);
    assert.equal(state.deliveredW, 465);
    const sample = solaxHistorySample(now, { inverterW: 500, batteryW: -465, stale: true }, grid, { watts: 0 });
    assert.equal(sample.deliveredW, null);
});

test('FC16 allow-list and exact signed lease and release encoding', () => {
    const pdu = request(16, 0x7c, 13, -500);
    assert.equal(pdu.subarray(0, 6).toString('hex'), '10007c000d1a');
    assert.deepEqual(Array.from({ length: 13 }, (_, i) => pdu.readUInt16BE(6 + 2 * i)),
        [1, 1, 65036, 65535, 0, 0, 30, 0, 0, 0, 0, 0, 30]);
    const hold = request(16, 0x7c, 13, 0);
    assert.deepEqual(Array.from({ length: 13 }, (_, i) => hold.readUInt16BE(6 + 2 * i)),
        [1, 1, 0, 0, 0, 0, 30, 0, 0, 0, 0, 0, 30]);
    assert.deepEqual(request(16, 0x7c, 13, null).subarray(6), Buffer.alloc(26));
    for (let fc = 0; fc < 256; fc++) {
        if (fc !== 16) assert.throws(() => request(fc, 0x7c, 13, -1), /denied/);
    }
    for (const [address, count, watts] of [[0x7b, 13, -1], [0x7d, 13, -1], [0x7c, 12, -1],
        [0x7c, 14, -1], [0x7c, 13, 1], [0x7c, 13, -501], [0x7c, 13, -1.5], [0x7c, 13, undefined]]) {
        assert.throws(() => request(16, address, count, watts), /denied/);
    }
});

test('FC06 allow-list permits only the unlock and System Off/On register values', () => {
    assert.equal(request(6, 0x00, 1, 2014).toString('hex'), '06000007de');
    assert.equal(request(6, 0x1c, 1, 0).toString('hex'), '06001c0000');
    assert.equal(request(6, 0x1c, 1, 1).toString('hex'), '06001c0001');
    for (let address = 0; address <= 0xffff; address++) {
        if (address !== 0x00 && address !== 0x1c) {
            for (const value of [2014, 0, 1]) assert.throws(() => request(6, address, 1, value), /denied/);
        }
    }
    for (let value = 0; value <= 0xffff; value++) {
        if (value !== 2014) assert.throws(() => request(6, 0x00, 1, value), /denied/);
        if (value !== 0 && value !== 1) assert.throws(() => request(6, 0x1c, 1, value), /denied/);
    }
    for (let fc = 0; fc < 256; fc++) {
        if (fc !== 6) assert.throws(() => request(fc, 0x1c, 1, 0), /denied/);
    }
    for (const [address, count, value] of [[0x00, 0, 2014], [0x00, 2, 2014],
        [0x1c, 1, -1], [0x1c, 1, 2], [0x1c, 1, 1.5]]) {
        assert.throws(() => request(6, address, count, value), /denied/);
    }
});

test('Modbus replies validate transaction, exceptions, lengths and write acknowledgements', () => {
    const read = request(4, 0, 1);
    assert.deepEqual(solaxReply(Buffer.from('0001000000050104020908', 'hex'), 1, 1, read), [2312]);
    assert.throws(() => solaxReply(Buffer.from('000100000003018402', 'hex'), 1, 1, read), /exception 2/);
    assert.throws(() => solaxReply(Buffer.from('0002000000050104020908', 'hex'), 1, 1, read), /header/);
    assert.throws(() => solaxReply(Buffer.from('0001000000050104040908', 'hex'), 1, 1, read), /read length/);
    const write = request(16, 0x7c, 13, -500);
    assert.equal(solaxReply(Buffer.from('0001000000060110007c000d', 'hex'), 1, 1, write), undefined);
    assert.throws(() => solaxReply(Buffer.from('0001000000060110007d000d', 'hex'), 1, 1, write), /acknowledgement/);
    const registerWrite = request(6, 0x1c, 1, 0);
    assert.equal(solaxReply(Buffer.from('0001000000060106001c0000', 'hex'), 1, 1, registerWrite), undefined);
    assert.throws(() => solaxReply(Buffer.from('0001000000060106001c0001', 'hex'), 1, 1, registerWrite), /acknowledgement/);
});

test('slow incremental control clamps, unwinds and backs off on export', () => {
    assert.equal(decide(), -250);
    assert.equal(decide({ previousW: -450 }), -500);
    assert.equal(decide({ grid: { ...grid, measuredW: 2410 } }), -110);
});

test('no grid condition or previous charge target can produce a positive target', () => {
    for (const previousW of [-500, -250, 0, 250, 500, NaN]) {
        for (const measuredW of [-1000, 100, 2200, 2300, 2400, 2410, 3300]) {
            for (const soc of [77, 80, 95, 100]) {
                const watts = decide({ previousW, grid: { ...grid, measuredW }, state: { ...state, soc } });
                assert.ok(Number.isInteger(watts) && watts >= -500 && watts <= 0);
            }
        }
    }
});

test('push holds through the inclusive deadband across successive cycles', () => {
    let previousW = -500;
    for (const measuredW of [2200, 2300, 2400, 2250, 2350]) {
        previousW = decide({ previousW, grid: { ...grid, measuredW } });
        assert.equal(previousW, -500);
    }
});

test('push unwinds by 250 W per cycle below the deadband or on export', () => {
    for (const sample of [{ ...grid, measuredW: 2199 }, { ...grid, measuredW: -1 }]) {
        const previousW = decide({ previousW: -500, grid: sample });
        assert.equal(previousW, -250);
        assert.equal(decide({ previousW, grid: sample }), 0);
    }
    assert.equal(decide({ previousW: -150, grid: { ...grid, measuredW: -1 } }), 0);
});

test('only Off/Test, stale/offline telemetry or non-Self Use release instead of holding', () => {
    for (const input of [{ mode: 'Off' }, { mode: 'Test' }, { state: { ...state, online: false } },
        { state: { ...state, at: now - 30001 } }, { state: { ...state, useMode: 3 } }]) assert.equal(decide(input), null);
    for (const input of [
        { state: { ...state, runMode: 1 } }, { state: { ...state, soc: 20 } },
        { grid: { ...grid, at: now - 10001 } }, { grid: null }]) assert.equal(decide(input), 0);
});

test('floor trips at either boundary and both resume thresholds are strict', () => {
    for (const [soc, batteryV, floorBlocked, reason] of [
        [60, 378, false, 'low SOC'], [77, 370, false, 'low battery voltage'],
        [62, 373, true, 'low SOC'], [63, 372, true, 'low battery voltage'],
        [77, NaN, false, 'invalid battery voltage']
    ]) {
        const detail = solaxDecisionDetail({ mode: 'On', now, grid, previousW: -500,
            state: { ...state, soc, batteryV }, floorBlocked });
        assert.deepEqual(detail, held(reason));
    }
    assert.equal(decide({ state: { ...state, soc: 61, batteryV: 370.1 } }), -250);
    assert.equal(decide({ state: { ...state, soc: 63, batteryV: 372.1 }, floorBlocked: true }), -250);
});

test('implausible raw voltage cannot authorize push', () => {
    const raw = fixtureReply(request(4, 0, 38), { volts: 0xffff });
    const decoded = solaxDecode(raw, Array(14).fill(0), Array(7).fill(0));
    assert.deepEqual(solaxDecisionDetail({ mode: 'On', now, grid, state: { ...state, ...decoded } }),
        held('invalid battery voltage'));
});

test('telemetry summary includes measured values, decision and no-command reason', () => {
    const { solaxLogLine } = require('../lib/solax/logging');
    const sample = { gridV: 230, gridA: 1.2, hz: 50, inverterW: 42, batteryV: 350,
        batteryA: -1, batteryW: -350, soc: 77, useMode: 0, runMode: 2, remoteMode: 1,
        finish: 0, targetW: -500, realW: -400, mode: 'On' };
    assert.equal(solaxLogLine(sample, grid, { watts: -500 }),
        'SolaX grid=230 V/1.2 A/50 Hz delivered=42 W inverter=42 W battery=350 V/-1 A/-350 W SOC=77% ' +
        'use=0 run=2 remote=1 finish=0 target/rawReal=-500/-400 W control=On tierW=- vicBatW=- vicState=n/a ' +
        'tier/shaving/charge/budget=-/-/-/- W winner=- ' +
        'measured/budget=3300/2000 W decision=-500 W');
    assert.match(solaxLogLine(sample, null, { watts: null, reason: 'offline' }), /decision=no command \(offline\)$/);
});

test('node limits telemetry and aggregates timeouts without hiding state changes', async () => {
    const model = loadSolax();
    const runtime = { mode: 'On', state: { online: true, at: now, remoteMode: 1 }, stateMonotonicAt: now,
        nextMonotonic: 0, failures: 0,
        client: { takeStats: emptyStats, async exchange() {
            throw Object.assign(Error('SolaX request timed out'), { code: 'SOLAX_TIMEOUT' });
        } } };
    model.context.set('solaxRuntime', runtime);
    async function tick(offset) {
        const call = model.run({ topic: 'solax-tick' }, { now: now + offset });
        await call.result;
        return call;
    }
    const first = await tick(0);
    assert.match(first.logs[0], /online=false stale=false remoteMode=1/);
    assert.match(first.logs[1], /decision=no command \(offline\)/);
    assert.match(first.warnings[0], /1 timeout/);
    assert.deepEqual((await tick(10000)).warnings, []);
    assert.deepEqual((await tick(30000)).logs, []);
    assert.deepEqual((await tick(30001)).logs, ['SolaX state stale=true']);
    const minute = await tick(60000);
    assert.equal(minute.logs.filter(line => line.startsWith('SolaX grid=')).length, 1);
    assert.deepEqual(minute.warnings, []);
    assert.deepEqual((await tick(299999)).warnings, []);
    const window = await tick(300000);
    assert.equal(window.warnings.length, 1);
    assert.match(window.warnings[0], /4 timeout/);
    assert.deepEqual((await tick(300001)).warnings, []);
});

test('node polls at ten seconds, refreshes the cap and releases only once', async () => {
    const model = loadSolax();
    const writes = [];
    let active = null;
    let soc = 77;
    let batteryV = 3787;
    let useMode = 0;
    let loseAck = false;
    const runtime = { mode: 'Off', state: {}, nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 16) {
            active = pdu.readUInt16BE(6) === 0 ? null : (pdu.readUInt16BE(12) << 16) | pdu.readUInt16BE(10);
            writes.push(active);
            if (active !== null && loseAck) throw Error('Lost acknowledgement');
        } else if (pdu.readUInt16BE(1) === 0x100) {
            return [Number(active !== null), 0, active & 65535, active >>> 16, ...Array(10).fill(0)];
        } else if (pdu[0] === 3) return [useMode, ...Array(6).fill(0)];
        else return Object.assign(Array(38).fill(0), { 9: 2, 20: batteryV, 28: soc });
    } } };
    model.context.set('solaxRuntime', runtime);
    async function tick(offset, warnings = []) {
        model.flow.set('solaxGrid', { ...grid, at: now + offset });
        const call = model.run({ topic: 'solax-tick' }, { now: now + offset });
        await call.result;
        assert.deepEqual(call.warnings, warnings);
        return call;
    }
    await tick(0);
    runtime.mode = 'Test';
    const preview = await tick(10000);
    assert.equal(preview.sent.at(-1).payload.previewW, -250);
    assert.deepEqual(writes, []);
    runtime.mode = 'On';
    const command = await tick(20000);
    assert.ok(command.logs.includes('SolaX write attempt -250 W'));
    for (const offset of [29999, 30000, 39999, 40000]) await tick(offset);
    assert.deepEqual(writes, [-250, -500, -500]);
    batteryV = 3700;
    assert.ok((await tick(50000)).logs.includes('SolaX write attempt 0 W'));
    batteryV = 3720;
    await tick(60000);
    soc = 62;
    batteryV = 3721;
    await tick(70000);
    soc = 63;
    await tick(80000);
    assert.deepEqual(writes, [-250, -500, -500, 0, 0, 0, -250]);
    useMode = 3;
    assert.ok((await tick(90000)).logs.includes('SolaX write attempt release'));
    await tick(100000);
    useMode = 0;
    soc = 60;
    await tick(110000);
    runtime.mode = 'Test';
    await tick(120000);
    runtime.mode = 'On';
    await tick(130000);
    runtime.mode = 'Off';
    await tick(140000);
    assert.deepEqual(writes.slice(7), [null, 0, null, 0, null]);
    runtime.mode = 'On';
    soc = 77;
    loseAck = true;
    const failed = await tick(150000, ['SolaX communication: Lost acknowledgement']);
    assert.equal(failed.sent.at(-1).payload.online, false);
    assert.equal(failed.sent.at(-1).payload.lastCommand.watts, null);
    await tick(159999);
    assert.deepEqual(writes.slice(12), [-250, null]);
});

test('node restart releases first, pauses control writes, and resumes after System On is observed', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    const journalEvents = config.events;
    let directoryCreated = false;
    const settings = { ...config.settings, mkdirSync(path) {
        journalEvents.push(`mkdir:${path}`);
        if (path === '/data/home/nodered/grid-control-config' && !directoryCreated) {
            directoryCreated = true;
            return path;
        }
    } };
    const model = loadSolax(historyDisk(), settings);
    const writes = [];
    let runMode = 2;
    const runtime = { mode: 'On', state: { ...state, remoteMode: 0, targetW: 0 }, stateMonotonicAt: now, floorBlocked: false,
        solaxTarget: { host: 'fixture', unit: 1 },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0];
            const address = pdu.readUInt16BE(1);
            if (fc === 16) {
                const words = Array.from({ length: 13 }, (_, i) => pdu.readUInt16BE(6 + i * 2));
                const target = words[0] === 0 ? null : (words[3] << 16) | words[2];
                writes.push({ fc, address, target });
                journalEvents.push('release');
            } else if (fc === 6) {
                const value = pdu.readUInt16BE(3);
                writes.push({ fc, address, value });
                journalEvents.push(address === 0x00 ? 'unlock' : value === 0 ? 'off' : 'on');
                if (address === 0x1c) runMode = value === 0 ? 0 : 2;
            } else if (fc === 4 && address === 0) {
                return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            } else if (fc === 4 && address === 0x100) return Array(14).fill(0);
            else if (fc === 3) return Array(7).fill(0);
            else assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    const tick = async offset => {
        model.flow.set('solaxGrid', { ...grid, at: now + offset });
        const call = model.run({ topic: offset === 0 ? 'solax-restart-ui' : 'solax-tick',
            payload: offset === 0 ? { confirmed: true } : undefined }, { now: now + offset });
        await call.result;
        return call;
    };
    const requested = await tick(0);
    assert.equal(requested.sent.at(-1).payload.restart.status, 'running');
    assert.deepEqual(writes, [
        { fc: 16, address: 0x7c, target: null },
        { fc: 6, address: 0x00, value: 2014 },
        { fc: 6, address: 0x1c, value: 0 }
    ]);
    const offSentWrite = journalEvents.findIndex(event => typeof event === 'string' &&
        event.startsWith(`write:${journalPath}.tmp.`) && event.includes('"phase":"off-sent"'));
    const journalRename = journalEvents.findIndex(event => event.startsWith(`rename:${journalPath}.tmp.`) &&
        event.endsWith(`:${journalPath}`));
    const offSentSync = journalEvents.findIndex(event => event.startsWith(`fsync:${journalPath}.tmp.`));
    const offIndex = journalEvents.indexOf('off');
    const parentDirectorySync = journalEvents.indexOf('fsync:/data/home/nodered');
    const configDirectorySync = journalEvents.findIndex((event, index) => index > journalRename &&
        event === 'fsync:/data/home/nodered/grid-control-config');
    assert.ok(parentDirectorySync >= 0 && parentDirectorySync < offIndex);
    assert.ok(journalEvents.indexOf('release') < journalEvents.indexOf('unlock'));
    assert.ok(offSentWrite >= 0 && offSentWrite < offSentSync && offSentSync < journalRename && journalRename < offIndex);
    assert.ok(journalRename < configDirectorySync && configDirectorySync < offIndex);
    assert.ok(journalEvents.some(event => event.startsWith(`open:${journalPath}.tmp.`) && event.includes(':wx:384')));
    assert.ok(journalEvents.some(event => event.startsWith(`chmod:${journalPath}.tmp.`) && event.endsWith(':384')));
    assert.ok(journalEvents.lastIndexOf('fsync:/data/home/nodered/grid-control-config') > journalRename);
    assert.deepEqual(JSON.parse(config.files.get(journalPath)), { phase: 'off-sent', offSentAt: now,
        lastRestartAt: now, host: 'fixture', unit: 1 });
    await tick(10000);
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.deepEqual(writes.slice(3), [
        { fc: 6, address: 0x00, value: 2014 },
        { fc: 6, address: 0x1c, value: 1 }
    ]);
    const writesBeforeConfirmation = writes.length;
    const completed = await tick(20000);
    assert.equal(completed.sent.at(-1).payload.restart.status, 'done');
    assertRestartJournalPhase(config, journalPath);
    assert.equal(JSON.parse(config.files.get('/data/home/nodered/grid-control-config/solax-restart-cooldown.json')).lastRestartAt, now);
    assert.deepEqual(writes.slice(writesBeforeConfirmation), []);
    const resumed = await tick(30000);
    assert.equal(resumed.sent.at(-1).payload.restart.status, 'done');
    assert.deepEqual(writes.at(-1), { fc: 16, address: 0x7c, target: -250 });
    const limited = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 20001 });
    await limited.result;
    assert.equal(limited.sent.at(-1).payload.restartLimited, true);
    assert.equal(limited.sent.at(-1).payload.restart.message, 'Restart is limited to once every 10 minutes.');
});

test('restart Off and On deadlines use monotonic time across forward and backward wall-clock jumps', async () => {
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), {}, timing);
    let runMode = 2;
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, remoteMode: 0, targetW: 0 }, stateMonotonicAt: 0,
        nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 }, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6) {
                writes.push(`${address}:${value}`);
                if (address === 0x1c) runMode = value === 0 ? 3 : 2;
                return;
            }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    async function tick(wallNow, monotonicNow, topic = 'solax-tick') {
        monotonic = monotonicNow;
        runtime.nextMonotonic = 0;
        const call = model.run({ topic, payload: topic === 'solax-restart-ui' ? { confirmed: true } : undefined },
            { now: wallNow });
        await call.result;
        return call;
    }
    await tick(now, 0, 'solax-restart-ui');
    await tick(now + 3600000, 9999);
    assert.equal(runtime.restart.phase, 'wait-delay');
    assert.equal(writes.includes('28:1'), false);
    await tick(now - 3600000, 19999);
    const completed = await tick(now - 3600001, 20000);
    assert.equal(completed.sent.at(-1).payload.restart.status, 'done');
    assert.deepEqual(writes.slice(0, 5), ['release', '0:2014', '28:0', '0:2014', '28:1']);
});

test('restart cooldown uses monotonic time across forward and backward wall-clock jumps', async () => {
    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const config = memoryConfigFs();
    const model = loadSolax(historyDisk(), config.settings, timing);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now + 3600000, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: 1000,
        lastRestartAt: now, restartCooldownUntilMonotonic: 600000, solaxTarget: { host: 'fixture', unit: 1 },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6) { writes.push(`${address}:${value}`); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const blocked = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 3600000 });
    await blocked.result;
    assert.equal(blocked.sent.at(-1).payload.restartLimited, true);
    assert.equal(blocked.sent.at(-1).payload.restart.message, 'Restart is limited to once every 10 minutes.');
    assert.deepEqual(writes, []);

    monotonic = 600000;
    runtime.state.at = now - 3600000;
    runtime.stateMonotonicAt = monotonic;
    runtime.nextMonotonic = 0;
    const allowed = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now - 3600000 });
    await allowed.result;
    assert.equal(allowed.sent.at(-1).payload.restart.status, 'running');
    assert.deepEqual(writes, ['release', '0:2014', '28:0']);
});

test('invalid phase-command pairs fail without sending any SolaX register write', async () => {
    for (const [phase, command] of [['system-off', 'unexpected'], ['system-off', 'on'],
        ['system-off', null], ['system-off', 6], ['system-off', 'constructor'], ['constructor', 'release']]) {
        const config = memoryConfigFs();
        const model = loadSolax(historyDisk(), config.settings);
        const writes = [];
        const runtime = { mode: 'Off', state: { ...state }, nextMonotonic: 0, failures: 0,
            solaxTarget: { host: 'fixture', unit: 1 },
            restart: { ...solaxRestartBegin(now), phase, command },
            client: { takeStats: emptyStats, async exchange(pdu) {
                if ([6, 16].includes(pdu[0])) { writes.push(pdu[0]); return; }
                const address = pdu.readUInt16BE(1);
                if (pdu[0] === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
                if (pdu[0] === 4 && address === 0x100) return Array(14).fill(0);
                if (pdu[0] === 3) return Array(7).fill(0);
                assert.fail(`Unexpected SolaX request ${pdu[0]}/${address}`);
            } } };
        model.context.set('solaxRuntime', runtime);
        const failed = model.run({ topic: 'solax-tick' }, { now });
        await failed.result;
        assert.equal(runtime.restart.status, 'failed');
        assert.match(runtime.restart.message, /no register write was sent/i);
        assert.deepEqual(writes, []);
        assert.equal(config.files.has('/data/home/nodered/grid-control-config/solax-restart.json'), false);
    }
});

test('lost System Off acknowledgements reuse the durable journal and still attempt System On', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    const rename = config.settings.renameSync;
    let retryJournalWrites = 0;
    let failRetryJournal = false;
    let failFreshRunModeOnce = true;
    let onAttemptOutcome;
    config.settings.renameSync = (from, to) => {
        if (to === journalPath && config.files.get(from)?.includes('"phase":"off-sent"')) {
            if (failRetryJournal) {
                retryJournalWrites++;
                throw Error('restart journal unavailable on retry');
            }
        }
        if (to === journalPath && config.files.get(from)?.includes('"phase":"on-attempted"')) {
            onAttemptOutcome = JSON.parse(config.files.get(from)).outcome;
        }
        return rename(from, to);
    };
    const model = loadSolax(historyDisk(), config.settings);
    let runMode = 2;
    let offAttempts = 0;
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: now,
        solaxTarget: { host: 'fixture', unit: 1 }, nextMonotonic: 0, failures: 0,
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 16) { writes.push({ fc, address }); return; }
            if (fc === 6) {
                const value = pdu.readUInt16BE(3);
                writes.push({ fc, address, value });
                if (address === 0x1c && value === 0) {
                    offAttempts++;
                    throw Object.assign(Error('lost System Off acknowledgement'), { code: 'EIO' });
                }
                if (address === 0x1c && value === 1) runMode = 2;
                return;
            }
            if (fc === 4 && address === 0) {
                if (offAttempts === 1 && failFreshRunModeOnce) {
                    failFreshRunModeOnce = false;
                    throw Object.assign(Error('run-mode telemetry temporarily unavailable'), { code: 'EIO' });
                }
                return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            }
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    const tick = async offset => {
        const call = model.run({ topic: offset === 0 ? 'solax-restart-ui' : 'solax-tick',
            payload: offset === 0 ? { confirmed: true } : undefined }, { now: now + offset });
        await call.result;
        return call;
    };
    await tick(0);
    assert.equal(runtime.restart.phase, 'wait-off');
    assert.equal(offAttempts, 1);
    assert.equal(retryJournalWrites, 0);
    assert.equal(config.files.has(journalPath), true);
    failRetryJournal = true;
    await tick(10000);
    assert.equal(offAttempts, 1);
    assert.ok(retryJournalWrites >= 1);
    await tick(41000);
    await tick(51000);
    const completed = await tick(61000);
    assert.equal(onAttemptOutcome.failure.step, 'turn system off');
    assert.equal(onAttemptOutcome.offTimedOut, true);
    assert.equal(completed.sent.at(-1).payload.restart.status, 'failed');
    assert.equal(completed.sent.at(-1).payload.restart.message, 'Failed at turn system off; system on was restored');
    assert.deepEqual(writes.filter(write => write.fc === 6).map(write => write.value), [2014, 0, 2014, 1]);
    assertRestartJournalPhase(config, journalPath);
});

test('a lost System On acknowledgement verifies without retrying across ticks or restart', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs({ [journalPath]: JSON.stringify({ phase: 'off-sent', offSentAt: now,
        lastRestartAt: now, host: 'fixture', unit: 1 }) });
    const writes = [];
    let runMode = 0;
    let monotonic = now;
    let uptime = 100;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => uptime);
    const runtime = { mode: 'Off', state: { ...state, remoteMode: 0, targetW: 0 }, lastRestartAt: now,
        solaxTarget: { host: 'fixture', unit: 1 },
        restartJournal: { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 },
        restartRecoveryPending: true, restartControlPaused: true, restartControlPauseSequence: 0, telemetrySequence: 0,
        systemBootId: 'test-boot-id',
        restart: { status: 'running', phase: 'system-on', step: 'turn system on', command: 'on', attempts: 0,
            startedAt: 0, deadlineAt: null, failure: null },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 6) {
                writes.push({ address, value });
                if (address === 0x1c && value === 1 && writes.filter(write => write.address === 0x1c).length === 1) {
                    monotonic = now + 50000;
                    uptime = 150;
                    throw Object.assign(Error('lost System On acknowledgement'), { code: 'EIO' });
                }
                if (address === 0x1c && value === 1) { runMode = 2; uptime = 190; }
                return;
            }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const call = model.run({ topic: 'solax-tick' }, { now });
    await call.result;
    assert.deepEqual(writes, [{ address: 0x1c, value: 1 }]);
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.equal(runtime.restart.status, 'running');
    assert.equal(runtime.restart.deadlineAt, now + 180000);
    const marker = JSON.parse(config.files.get(journalPath));
    assert.equal(marker.phase, 'on-attempted');
    assert.equal(marker.onAttemptedBootId, 'test-boot-id');
    assert.equal(marker.onAttemptedUptime, 100);
    assert.equal(marker.lastRestartAt, now);

    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 1000 }).result;
    assert.deepEqual(writes, [{ address: 0x1c, value: 1 }]);

    const rebooted = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork, () => 0, 'new-boot-id');
    await rebooted.run({ topic: 'solax-history' }, { now: now + 2000,
        env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const recovered = rebooted.context.get('solaxRuntime');
    const recoveryWrites = [];
    recovered.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) recoveryWrites.push(fc === 6 ? `6/${address}` : '16');
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    recovered.nextMonotonic = 0;
    await rebooted.run({ topic: 'solax-tick' }, { now: now + 2000 }).result;
    assert.equal(recovered.restart.phase, 'wait-on');
    assert.equal(recovered.restart.status, 'running');
    assert.deepEqual(recoveryWrites, []);
    assertRestartJournalPhase(config, journalPath, 'on-attempted');
});

test('node requires the page confirmation before starting a restart', async () => {
    const model = loadSolax();
    const runtime = { mode: 'Off', state, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);
    const call = model.run({ topic: 'solax-restart-ui' }, { now });
    await call.result;
    assert.equal(call.sent.at(-1).payload.restart.status, 'idle');
    assert.equal(call.sent.at(-1).payload.restart.message, 'Confirm the inverter restart first.');
    assert.equal(runtime.restart, undefined);
});

test('node refuses to restart while telemetry reports Off or Fault', async () => {
    for (const runMode of [0, 3]) {
        const model = loadSolax();
        const runtime = { mode: 'Off', state: { ...state, online: true, runMode }, stateMonotonicAt: now,
            solaxTarget: { host: 'fixture', unit: 1 },
            client: { takeStats: emptyStats, exchange: assert.fail } };
        model.context.set('solaxRuntime', runtime);
        const call = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
        await call.result;
        assert.equal(call.sent.at(-1).payload.restart.message,
            'Fresh online telemetry confirming the inverter is On is required.');
        assert.equal(runtime.restart, undefined);
    }

    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), {}, timing);
    const writes = [];
    let runMode = 2;
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: monotonic, nextMonotonic: 0, failures: 0, solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6) {
                writes.push(address === 0 ? 'unlock' : value === 0 ? 'off' : 'on');
                if (address === 0x1c) runMode = value === 0 ? 3 : 2;
                return;
            }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    const allowed = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await allowed.result;
    assert.equal(allowed.sent.at(-1).payload.restartRequestError, null);
    assert.equal(runtime.restart.status, 'running');
    assert.ok(writes.includes('off'));
});

test('a retained client without its captured target cannot restart or acknowledge a journal', async () => {
    const model = loadSolax();
    const exchanges = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: now, restartJournalBlocked: true, restartJournalTargetMismatch: false,
        client: { takeStats: emptyStats, exchange: request => exchanges.push(request) } };
    model.context.set('solaxRuntime', runtime);

    const restart = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } },
        { now, env: { VICTRON_SOLAX_HOST: 'host-b', VICTRON_SOLAX_UNIT: 1 } });
    await restart.result;
    assert.match(restart.sent.at(-1).payload.restartRequestError, /client target is unavailable/);
    assert.equal(restart.sent.at(-1).payload.restartCanStart, false);
    assert.equal(runtime.solaxTarget, undefined);

    const acknowledge = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now, env: { VICTRON_SOLAX_HOST: 'host-b', VICTRON_SOLAX_UNIT: 1 } });
    await acknowledge.result;
    assert.match(acknowledge.sent.at(-1).payload.restartRequestError, /client target is unavailable/);
    assert.equal(acknowledge.sent.at(-1).payload.restartCanAcknowledge, false);
    assert.deepEqual(exchanges, []);
});

test('a retained running restart without a captured target sends no commands', async () => {
    const model = loadSolax(historyDisk(), memoryConfigFs().settings);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: now, nextMonotonic: 0, failures: 0, restart: solaxRestartBegin(now),
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 6 || fc === 16) { writes.push(`${fc}/${address}`); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    runtime.solaxTarget = undefined;

    const stopped = model.run({ topic: 'solax-tick' }, { now });
    await stopped.result;

    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /no captured target/i);
    assert.deepEqual(writes, []);
});

test('restart admission reserves the poll lock until the cooldown is durable', async () => {
    const config = memoryConfigFs();
    const delayed = delayCooldownFsync(config);
    let monotonic = 0;
    let uptime = 100;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing, require('net'), () => uptime);
    const writes = [];
    const exchanges = [];
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2,
        remoteMode: 0, targetW: 0 }, stateMonotonicAt: 0, floorBlocked: false, nextMonotonic: 0, failures: 0,
        systemBootId: 'test-boot-id', solaxTarget: { host: 'fixture', unit: 1 }, client: { takeStats: emptyStats, async exchange(pdu) {
            exchanges.push(`${pdu[0]}/${pdu.readUInt16BE(1)}`);
            if (pdu[0] === 16) writes.push('release');
            else if (pdu[0] === 6) {
                const address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
                writes.push(address === 0 ? 'unlock' : value === 0 ? 'off' : 'on');
            }
            else if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) {
                return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            } else if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
            else if (pdu[0] === 3) return Array(7).fill(0);
            else assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(runtime.busy, true);
    assert.deepEqual(writes, []);
    assert.equal(runtime.restartCooldownUntilMonotonic, undefined);

    const duplicate = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 1 });
    await duplicate.result;
    assert.equal(duplicate.sent.at(-1).payload.restartRequestError, 'Wait for the current SolaX poll to finish.');
    const poll = model.run({ topic: 'solax-tick' }, { now: now + 2 });
    await poll.result;
    assert.deepEqual(writes, []);
    assert.deepEqual(exchanges, []);

    monotonic = 5000;
    uptime = 105;
    delayed.release();
    await request.result;
    assert.deepEqual(writes.slice(0, 3), ['release', 'unlock', 'off']);
    assert.equal(runtime.restartCooldownUntilMonotonic, SOLAX_RESTART_LIMIT_MS);
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const persisted = JSON.parse(config.files.get(cooldownPath));
    assert.equal(persisted.lastRestartUptime, 100);
    assert.equal(persisted.remainingMs, SOLAX_RESTART_LIMIT_MS);

    monotonic = 0;
    uptime = 160;
    const restarted = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => uptime);
    await restarted.run({ topic: 'solax-tick' }, { now: now + 60000 }).result;
    assert.equal(restarted.context.get('solaxRuntime').restartCooldownUntilMonotonic, 541000);
});

test('restart admission rejects telemetry that becomes stale while cooldown persistence is pending', async () => {
    const config = memoryConfigFs();
    const delayed = delayCooldownFsync(config);
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2,
        remoteMode: 0, targetW: 0 }, stateMonotonicAt: 0, nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            if ([6, 16].includes(pdu[0])) writes.push(pdu[0]);
            else if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) {
                return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            } else if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
            else if (pdu[0] === 3) return Array(7).fill(0);
            else assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.busy, true);
    monotonic = 30001;
    delayed.release();
    await request.result;
    assert.deepEqual(writes, []);
    assert.equal(runtime.restart, undefined);
    assert.equal(request.sent.at(-1).payload.restartRequestError,
        'Fresh telemetry confirming the inverter is On is required to restart.');
});

test('restart admission rejects telemetry that expires before System Off is sent', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2,
        remoteMode: 0, targetW: 0 }, stateMonotonicAt: 0, nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6 && address === 0) { writes.push('unlock'); monotonic = 30001; return; }
            if (fc === 6 && address === 0x1c && value === 0) { writes.push('off'); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    await model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now }).result;
    const tick = model.run({ topic: 'solax-tick' }, { now });
    await tick.result;

    assert.deepEqual(writes.slice(0, 2), ['release', 'unlock']);
    assert.equal(writes.includes('off'), false);
    assertRestartJournalPhase(config, journalPath, 'off-not-sent');
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /System Off was not sent/);
});

test('shutdown durably records that stale telemetry withheld System Off', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    const delayed = delayCooldownFsync(config, 1);
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2,
        remoteMode: 0, targetW: 0 }, stateMonotonicAt: 0, nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6 && address === 0) { writes.push('unlock'); monotonic = 30001; return; }
            if (fc === 6 && address === 0x1c && value === 0) { writes.push('off'); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        }, close() {} } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true, 'the stale-telemetry cooldown checkpoint should be pending');
    assertRestartJournalPhase(config, journalPath, 'off-sent');

    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
        { now, modules: { flow: model.flow } });
    let stopFinished = false;
    const stopped = stop().then(() => { stopFinished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopFinished, false);
    delayed.release();
    await Promise.all([poll.result, stopped]);

    assert.equal(writes.includes('off'), false);
    assertRestartJournalPhase(config, journalPath, 'off-not-sent');
    assert.equal(runtime.restartRecoveryPending, false);
});

test('an uncertain System Off acknowledgement is not retried after fresh stop telemetry', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    let monotonic = 0;
    let runMode = 2;
    let offAttempts = 0;
    const writes = [];
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing);
    const runtime = { mode: 'Off', state: { ...state, online: true, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: 0, solaxTarget: { host: 'fixture', unit: 1 }, nextMonotonic: 0, failures: 0,
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6) {
                writes.push(`${address}:${value}`);
                if (address === 0x1c && value === 0) {
                    offAttempts++;
                    runMode = 0;
                    throw Object.assign(Error('lost System Off acknowledgement'), { code: 'EIO' });
                }
                if (address === 0x1c && value === 1) runMode = 2;
                return;
            }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await request.result;
    assert.equal(offAttempts, 1);
    for (const offset of [10000, 20000, 30000]) {
        monotonic = offset;
        runtime.nextMonotonic = 0;
        await model.run({ topic: 'solax-tick' }, { now: now + offset }).result;
    }

    assert.equal(offAttempts, 1);
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /system on was restored/i);
    assert.deepEqual(writes.filter(write => write === '28:0' || write === '28:1'), ['28:0', '28:1']);
    assertRestartJournalPhase(config, journalPath);
});

test('a retained System Off retry without its telemetry sequence waits only to its original deadline', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: 0, telemetrySequence: 0, solaxTarget: { host: 'fixture', unit: 1 },
        restartJournal: journal, restartRecoveryPending: true,
        restart: { status: 'running', phase: 'wait-off', step: 'verify inverter state before System Off retry',
            command: null, attempts: 1, startedAt: 0, deadlineAt: 30000,
            failure: { step: 'turn system off', error: 'lost acknowledgement' } },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 6) { writes.push(`${address}:${value}`); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    for (const offset of [10000, 20000, 30000]) {
        monotonic = offset;
        runtime.nextMonotonic = 0;
        await model.run({ topic: 'solax-tick' }, { now: now + offset }).result;
        if (offset < 30000) assert.equal(runtime.restart.phase, 'wait-off');
    }
    assert.equal(runtime.restart.phase, 'wait-delay');
    assert.equal(runtime.restart.deadlineAt, 40000);
    monotonic = 40000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 40000 }).result;
    assert.deepEqual(writes, ['0:2014', '28:1']);
    monotonic = 50000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 50000 }).result;
    assert.equal(runtime.restart.status, 'failed');
    assertRestartJournalPhase(config, journalPath);
});

test('retry journal persistence cannot use a run-mode sample that expires while saving', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs();
    const delayed = delayPathFsync(config, directory, 3);
    let monotonic = 0;
    let runMode = 2;
    let offAttempts = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: 0, nextMonotonic: 0, failures: 0, solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6) {
                writes.push(`${address}:${value}`);
                if (address === 0x1c && value === 0) {
                    offAttempts++;
                    throw Object.assign(Error('lost first System Off acknowledgement'), { code: 'EIO' });
                }
                return;
            }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    assert.equal(offAttempts, 1);
    monotonic = 30001;
    delayed.release();
    await request.result;

    assert.equal(offAttempts, 1);
    assert.equal(runtime.restart.phase, 'wait-off');
    assert.equal(runtime.restart.attempts, 1);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(config.files.has(journalPath), true);
    for (const offset of [60002, 70002, 80002]) {
        monotonic = offset;
        runtime.nextMonotonic = 0;
        await model.run({ topic: 'solax-tick' }, { now: now + offset }).result;
    }
    assert.equal(offAttempts, 1);
    assert.ok(writes.includes('28:1'));
    assertRestartJournalPhase(config, journalPath);
});

test('a slow System Off retry journal save cannot extend the original retry window', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const delayed = delayPathFsync(config, directory, 0);
    let monotonic = 29000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now, runMode: 2 },
        stateMonotonicAt: monotonic, telemetrySequence: 1, restartOffAttemptTelemetrySequence: 0,
        nextMonotonic: 0, failures: 0, lastRestartAt: now, restartJournal: journal, restartRecoveryPending: true,
        solaxTarget: { host: 'fixture', unit: 1 },
        restart: { status: 'running', phase: 'wait-off', step: 'wait for inverter to stop', command: null,
            attempts: 1, startedAt: 0, deadlineAt: 30000 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 6 || fc === 16) writes.push({ fc, address, value });
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-tick' }, { now: now + monotonic });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    monotonic = 31000;
    delayed.release();
    await poll.result;

    assert.deepEqual(writes, []);
    assert.equal(runtime.restart.phase, 'wait-off');
    assert.equal(runtime.restart.deadlineAt, 30000);
    assert.equal(runtime.restartRecoveryPending, true);
});

test('stale run-mode telemetry cannot confirm recovery or resume control', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    let releaseRemote;
    let delayRemote = true;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing);
    const writes = [];
    const runtime = { mode: 'Off', state: {}, nextMonotonic: 0, failures: 0, telemetrySequence: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        restartJournal: journal, restartRecoveryPending: true, restartControlPaused: true,
        restartControlPauseSequence: 0,
        restart: { status: 'running', phase: 'wait-on', step: 'verify inverter after Node-RED restart',
            command: null, attempts: 0, startedAt: 0, deadlineAt: 180000, failure: null, recovery: true },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) {
                if (delayRemote) return new Promise(resolve => { releaseRemote = () => resolve(Array(14).fill(0)); });
                return Array(14).fill(0);
            }
            if (fc === 3) return Array(7).fill(0);
            if (fc === 16 || fc === 6) writes.push(`${fc}/${address}`);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const stalledPoll = model.run({ topic: 'solax-tick' }, { now });
    for (let i = 0; i < 20 && !releaseRemote; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof releaseRemote, 'function');
    monotonic = 30001;
    releaseRemote();
    await stalledPoll.result;

    assert.equal(runtime.stateMonotonicAt, 0);
    assert.equal(runtime.restart.status, 'running');
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(config.files.has(journalPath), true);
    assert.deepEqual(writes, []);

    delayRemote = false;
    monotonic = 40000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 40000 }).result;
    assert.equal(runtime.restart.status, 'done');
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(runtime.restartRecoveryPending, false);
    assertRestartJournalPhase(config, journalPath);
    assert.deepEqual(writes, []);

    monotonic = 50000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 50000 }).result;
    assert.equal(runtime.restartControlPaused, false);
    assert.deepEqual(writes, []);
});

test('a delayed run-mode reply cannot confirm recovery after becoming stale', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    let releaseInput;
    let requestInput;
    const inputStarted = new Promise(resolve => { requestInput = resolve; });
    const delayedInput = new Promise(resolve => { releaseInput = resolve; });
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing);
    const writes = [];
    const runtime = { mode: 'Off', state: {}, stateMonotonicAt: 0, nextMonotonic: 0, failures: 0,
        telemetrySequence: 0, solaxTarget: { host: 'fixture', unit: 1 },
        restartJournal: journal, restartRecoveryPending: true, restartControlPaused: true,
        restartControlPauseSequence: 0,
        restart: { status: 'running', phase: 'wait-on', step: 'verify inverter after Node-RED restart',
            command: null, attempts: 0, startedAt: 0, deadlineAt: 180000, failure: null, recovery: true },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 4 && address === 0) { requestInput(); return delayedInput; }
            if (fc === 4 && address === 0x100) throw Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' });
            if (fc === 16 || fc === 6) writes.push(`${fc}/${address}`);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-tick' }, { now });
    await inputStarted;
    monotonic = 30001;
    releaseInput(Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 }));
    await poll.result;

    assert.equal(runtime.restart.status, 'running');
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(config.files.has(journalPath), true);
    assert.equal(runtime.stateMonotonicAt, 0);
    assert.deepEqual(writes, []);
});

test('recovery cleanup that outlasts telemetry keeps normal control paused', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const delayed = delayPathFsync(config, directory, 0);
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2 }, stateMonotonicAt: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        nextMonotonic: 0, failures: 0, telemetrySequence: 0, lastRestartAt: now,
        restartCooldownUntilMonotonic: SOLAX_RESTART_LIMIT_MS, restartJournal: journal,
        restartRecoveryPending: true, restartControlPaused: true, restartControlPauseSequence: 0,
        restart: { status: 'failed', phase: 'wait-on', step: 'verify inverter on', command: null,
            message: 'System On was not acknowledged; check the inverter and turn it On locally if it is Off' },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            if (fc === 16 || fc === 6) writes.push(`${fc}/${address}`);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-tick' }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    monotonic = 30001;
    delayed.release();
    await poll.result;

    assert.equal(runtime.restartControlPaused, true);
    assert.equal(runtime.restartRecoveryPending, false);
    assertRestartJournalPhase(config, journalPath);
    assert.deepEqual(writes, []);

    monotonic = 40000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 40000 }).result;
    assert.equal(runtime.restartControlPaused, false);
    assert.deepEqual(writes, []);
});

test('System Off freshness is measured from the inverter run-mode read', async () => {
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), {}, timing);
    const runtime = { mode: 'Off', state: {}, nextMonotonic: 0, failures: 0, solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats,
        async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) { monotonic = 30001; return Array(14).fill(0); }
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    await model.run({ topic: 'solax-tick' }, { now }).result;
    assert.equal(runtime.stateMonotonicAt, 0);
    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 10000 });
    await request.result;
    assert.equal(runtime.restart, undefined);
    assert.equal(request.sent.at(-1).payload.restartRequestError,
        'Fresh online telemetry confirming the inverter is On is required.');
});

test('recovery journal cleanup skips the decision computed before its async wait', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const journal = { phase: 'on-attempted', offSentAt: now - 30000, lastRestartAt: now,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const delayed = delayPathFsync(config, directory, 1);
    const model = loadSolax(historyDisk(), delayed.settings);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2 },
        solaxTarget: { host: 'fixture', unit: 1 },
        stateMonotonicAt: now, nextMonotonic: 0, failures: 0, lastRestartAt: now,
        restartCooldownUntilMonotonic: now + SOLAX_RESTART_LIMIT_MS,
        restart: { ...solaxRestartBegin(now), phase: 'wait-on', command: null, deadlineAt: now + 180000 },
        restartJournal: journal, restartRecoveryPending: true, client: { takeStats: emptyStats,
            async exchange(pdu) {
                const fc = pdu[0], address = pdu.readUInt16BE(1);
                if (fc === 16 || fc === 6) { writes.push(`${fc}/${address}`); return; }
                if (fc === 4) return fixtureReply(pdu);
                if (fc === 3) return Array(7).fill(0);
                assert.fail(`Unexpected SolaX request ${fc}/${address}`);
            } } };
    model.context.set('solaxRuntime', runtime);
    model.flow.set('solaxGrid', { ...grid, at: now });

    const poll = model.run({ topic: 'solax-tick' }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true, JSON.stringify({ events: config.events, logs: poll.logs,
        warnings: poll.warnings, restart: runtime.restart, busy: runtime.busy }));
    assert.equal(runtime.restart.status, 'running');
    assert.equal(poll.sent.some(item => item.payload?.restart?.status === 'done'), false);
    const switchedOff = model.run({ topic: 'solax-ui', payload: { mode: 'Off' } }, { now: now + 1 });
    await switchedOff.result;
    assert.equal(runtime.mode, 'Off');
    assert.deepEqual(writes, []);

    delayed.release();
    await poll.result;
    assert.deepEqual(writes, []);
    assert.equal(runtime.restart.status, 'done');
    assertRestartJournalPhase(config, journalPath);
});

test('restart journal acknowledgement waits for an in-flight poll before clearing the interlock', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    let finishInput;
    const pendingInput = new Promise(resolve => { finishInput = resolve; });
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now },
        restart: { status: 'failed', phase: 'journal-error', step: 'read restart recovery journal', message: 'blocked' },
        restartControlPaused: true, restartControlPauseSequence: 0, restartJournalBlocked: true,
        restartRecoveryPending: true, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 4 && address === 0) return pendingInput;
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-tick' }, { now: now + 1 });
    assert.equal(runtime.busy, true);
    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now: now + 2 });
    await acknowledged.result;
    assert.equal(acknowledged.sent.at(-1).payload.restartRequestError, 'Wait for the current SolaX poll to finish.');
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(config.files.has(journalPath), true);

    finishInput(Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 }));
    await poll.result;
    assert.equal(runtime.state.runMode, 0);
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(config.files.has(journalPath), true);
});

test('journal acknowledgement holds the poll lock until cooldown sync precedes terminal marker', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    const delayed = delayCooldownFsync(config);
    const model = loadSolax(historyDisk(), delayed.settings, solaxPerf, noNetwork);
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now, runMode: 2 }, stateMonotonicAt: now,
        restart: { status: 'failed', phase: 'journal-error', step: 'read restart recovery journal', message: 'blocked' },
        restartControlPaused: true, restartControlPauseSequence: 0, restartJournalBlocked: true,
        restartRecoveryPending: true, solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(runtime.busy, true);
    assert.equal(config.files.has(journalPath), true);
    const duplicateAck = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now: now + 1 });
    await duplicateAck.result;
    assert.equal(duplicateAck.sent.at(-1).payload.restartRequestError,
        'Wait for the current SolaX poll to finish.');
    const poll = model.run({ topic: 'solax-tick' }, { now: now + 1 });
    await poll.result;
    assert.equal(config.files.has(journalPath), true);

    delayed.release();
    await acknowledged.result;
    assert.equal(runtime.busy, false);
    assertRestartJournalPhase(config, journalPath);
    assert.equal(runtime.restartRequestError, null);
    assert.equal(acknowledged.sent.at(-1).payload.restartRequestError, null);
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const cooldownSync = config.events.findIndex(event => event.startsWith(`fsync:${cooldownPath}.tmp.`));
    const journalWrite = config.events.findIndex(event => event.startsWith(`write:${journalPath}.tmp.`) &&
        event.includes('"phase":"on-confirmed"'));
    const journalRename = config.events.findIndex(event => event.startsWith(`rename:${journalPath}.tmp.`) &&
        event.endsWith(`:${journalPath}`));
    assert.ok(cooldownSync >= 0 && journalWrite > cooldownSync && journalRename > journalWrite);
});

test('journal acknowledgement stays blocked until the terminal marker is directory-synced', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    const delayed = delayPathFsync(config, directory, 1);
    const model = loadSolax(historyDisk(), delayed.settings, solaxPerf, noNetwork);
    const runtime = { state: { ...state, online: true, at: now, runMode: 2 }, stateMonotonicAt: now,
        restart: { status: 'failed', phase: 'journal-error', message: 'blocked' },
        restartControlPaused: true, restartJournalBlocked: true, restartRecoveryPending: true,
        solaxTarget: { host: 'fixture', unit: 1 }, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.busy, true);
    assertRestartJournalPhase(config, journalPath);
    assert.equal(runtime.restartJournalBlocked, true);
    const poll = model.run({ topic: 'solax-tick' }, { now: now + 1 });
    await poll.result;
    assert.equal(runtime.busy, true);
    assert.equal(runtime.restartJournalBlocked, true);

    delayed.release();
    await acknowledged.result;
    assert.equal(runtime.busy, false);
    assert.equal(runtime.restartJournalBlocked, false);
    assert.equal(acknowledged.sent.at(-1).payload.restartRequestError, null);
});

test('failed journal directory sync releases the lock but keeps recovery blocked', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    const delayed = delayPathFsync(config, directory, 1);
    const model = loadSolax(historyDisk(), delayed.settings, solaxPerf, noNetwork);
    const runtime = { state: { ...state, online: true, at: now, runMode: 2 }, stateMonotonicAt: now,
        restart: { status: 'failed', phase: 'journal-error', message: 'blocked' },
        restartControlPaused: true, restartJournalBlocked: true, restartRecoveryPending: true,
        solaxTarget: { host: 'fixture', unit: 1 }, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(runtime.busy, true);
    delayed.reject(Object.assign(Error('directory sync failed'), { code: 'EIO' }));
    await acknowledged.result;
    assert.equal(runtime.busy, false);
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(acknowledged.sent.at(-1).payload.restartRequestError, 'Could not clear the restart journal.');
});

test('node performs one journaled System On recovery at startup and preserves its cooldown', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now - 5000, lastRestartAt: now - 5000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal),
        '/data/home/nodered/grid-control-config/solax-control.json': '{"mode":"Off"}' });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restart.phase, 'recovery-delay');
    assert.equal(runtime.restart.command, null);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(runtime.lastRestartAt, journal.lastRestartAt);

    let runMode = 0;
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) {
            writes.push({ address, value });
            config.events.push(`inverter-write:${fc}/${address}`);
            if (address === 0x1c) runMode = value === 0 ? 0 : 2;
            return;
        }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    monotonic = 5000;
    const recovered = model.run({ topic: 'solax-tick' }, { now: now + 5000 });
    await recovered.result;
    assert.deepEqual(writes, []);
    monotonic = 10000;
    const recoveryOnTick = model.run({ topic: 'solax-tick' }, { now: now + 10000 });
    await recoveryOnTick.result;
    assert.deepEqual(writes, [{ address: 0x00, value: 2014 }, { address: 0x1c, value: 1 }]);
    const markerWrite = config.events.findIndex(event => event.startsWith(`write:${journalPath}.tmp.`) &&
        event.includes('"phase":"on-attempted"'));
    const recoveryUnlock = config.events.indexOf('inverter-write:6/0');
    const recoveryOnWrite = config.events.indexOf('inverter-write:6/28');
    const markerRename = config.events.findIndex((event, index) => index > markerWrite &&
        event.startsWith(`rename:${journalPath}.tmp.`) && event.endsWith(`:${journalPath}`));
    const markerDirectorySync = config.events.findIndex((event, index) => index > markerRename &&
        event === 'fsync:/data/home/nodered/grid-control-config');
    assert.ok(markerWrite >= 0 && markerRename > markerWrite && markerDirectorySync > markerRename &&
        recoveryUnlock > markerDirectorySync && recoveryOnWrite > recoveryUnlock,
    'the recovery attempt marker must be directory-synced before either recovery write');
    assert.equal(recoveryOnTick.sent.at(-1).payload.restart.status, 'running');
    monotonic = 20000;
    const onConfirmed = model.run({ topic: 'solax-tick' }, { now: now + 20000 });
    await onConfirmed.result;
    assert.equal(onConfirmed.sent.at(-1).payload.restart.status, 'done');
    assert.equal(onConfirmed.sent.at(-1).payload.restart.message, 'Node-RED restart recovery confirmed');
    assert.equal(onConfirmed.sent.at(-1).payload.restartLimited, true);
    assert.equal(onConfirmed.sent.at(-1).payload.restartRecoveryPending, false);
    assertRestartJournalPhase(config, journalPath);

    const limited = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 15001 });
    await limited.result;
    assert.equal(limited.sent.at(-1).payload.restart.message, 'Restart is limited to once every 10 minutes.');
    assert.equal(writes.length, 2);
});

test('startup recovery waits for a post-delay On sample without writing registers', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) { writes.push({ fc, address, value }); return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    monotonic = 1000;
    const observed = model.run({ topic: 'solax-tick' }, { now: now + 1000 });
    await observed.result;
    assert.equal(runtime.restart.status, 'running');
    assert.equal(runtime.restart.phase, 'recovery-delay');
    assert.equal(runtime.restartRecoveryPending, true);
    assert.deepEqual(writes, []);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'off-sent');

    monotonic = 10000;
    assert.ok(runtime.nextMonotonic > monotonic, 'the next telemetry poll should still be in the future');
    const afterDelay = model.run({ topic: 'solax-tick' }, { now: now + 10000 });
    await afterDelay.result;
    assert.equal(runtime.restart.status, 'running');
    assert.equal(runtime.restartRecoveryPending, true);
    assert.deepEqual(writes, []);
    monotonic = 11000;
    await model.run({ topic: 'solax-tick' }, { now: now + 11000 }).result;
    assert.equal(runtime.restart.status, 'done');
    assert.match(runtime.restart.message, /already On after Node-RED restart/i);
    assert.equal(runtime.restartRecoveryPending, false);
    assert.deepEqual(writes, []);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-confirmed');
});

test('startup recovery does not use an On sample read before the delay during a slow poll', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    let releaseRemote;
    let remoteRequested;
    const remoteStarted = new Promise(resolve => { remoteRequested = resolve; });
    const remotePending = new Promise(resolve => { releaseRemote = resolve; });
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) { writes.push({ address, value }); return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) { remoteRequested(); await remotePending; return Array(14).fill(0); }
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 9000;
    const slowPoll = model.run({ topic: 'solax-tick' }, { now: now + 9000 });
    await remoteStarted;
    monotonic = 10000;
    releaseRemote();
    await slowPoll.result;
    assert.equal(runtime.stateMonotonicAt, 9000);
    assert.equal(runtime.restart.status, 'running');
    assert.equal(runtime.restart.phase, 'recovery-delay');
    assert.equal(runtime.restartRecoveryPending, true);
    assert.deepEqual(writes, []);

    monotonic = 11000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 11000 }).result;
    assert.equal(runtime.restart.status, 'done');
    assert.equal(runtime.restartRecoveryPending, false);
    assert.deepEqual(writes, []);
});

test('an input request begun before the recovery deadline cannot confirm On after it returns', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    let releaseInput;
    let inputRequested;
    const inputStarted = new Promise(resolve => { inputRequested = resolve; });
    const inputPending = new Promise(resolve => { releaseInput = resolve; });
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) { writes.push({ fc, address }); return; }
        if (fc === 4 && address === 0) {
            inputRequested();
            await inputPending;
            return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        }
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 9000;
    const slowPoll = model.run({ topic: 'solax-tick' }, { now: now + 9000 });
    await inputStarted;
    monotonic = 10000;
    releaseInput();
    await slowPoll.result;
    assert.equal(runtime.stateMonotonicAt, 9000);
    assert.equal(runtime.restart.phase, 'recovery-delay');
    assert.equal(runtime.restart.status, 'running');
    assert.deepEqual(writes, []);

    monotonic = 11000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 11000 }).result;
    assert.equal(runtime.restart.status, 'done');
    assert.equal(runtime.restartRecoveryPending, false);
    assert.deepEqual(writes, []);
});

test('a post-deadline On input sample survives a later telemetry read failure', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    const requests = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        requests.push({ fc, address });
        if (fc === 6 || fc === 16) assert.fail('Already-On recovery must not write');
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) throw Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' });
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 11000;
    await model.run({ topic: 'solax-tick' }, { now: now + 11000 }).result;
    assert.equal(runtime.restart.status, 'done');
    assert.equal(runtime.restartRecoveryPending, false);
    assert.deepEqual(requests, [{ fc: 4, address: 0 }, { fc: 4, address: 0x100 }]);
});

test('startup recovery ignores an On sample that expires during a later telemetry read', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    let requested;
    let rejectRemote;
    const remoteRequested = new Promise(resolve => { requested = resolve; });
    const remotePending = new Promise((_, reject) => { rejectRemote = reject; });
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) { writes.push({ address, value }); return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) { requested(); return remotePending; }
        assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
    } };

    monotonic = 11000;
    const poll = model.run({ topic: 'solax-tick' }, { now: now + 11000 });
    await remoteRequested;
    monotonic = 50000;
    rejectRemote(Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' }));
    await poll.result;

    assert.equal(runtime.restart.status, 'running');
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.equal(runtime.restartRecoveryPending, true);
    assert.deepEqual(writes, [{ address: 0x00, value: 2014 }, { address: 0x1c, value: 1 }]);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-attempted');
});

test('a failed slow recovery poll waits for a post-delay sample before sending System On', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    let requestRemote;
    let rejectRemote;
    const remoteStarted = new Promise(resolve => { requestRemote = resolve; });
    const remotePending = new Promise((_, reject) => { rejectRemote = reject; });
    let failRemote = true;
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) { writes.push({ address, value }); return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) {
            if (failRemote) { failRemote = false; requestRemote(); return remotePending; }
            return Array(14).fill(0);
        }
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
    } };

    monotonic = 9000;
    const slowPoll = model.run({ topic: 'solax-tick' }, { now: now + 9000 });
    await remoteStarted;
    monotonic = 11000;
    rejectRemote(Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' }));
    await slowPoll.result;
    assert.equal(runtime.restart.phase, 'recovery-delay');
    assert.deepEqual(writes, []);

    monotonic = 12000;
    await model.run({ topic: 'solax-tick' }, { now: now + 12000 }).result;
    assert.equal(runtime.restart.phase, 'recovery-delay');
    assert.equal(runtime.restart.status, 'running');
    assert.deepEqual(writes, [], 'a pre-delay poll must not authorize recovery before another poll is due');

    monotonic = runtime.nextMonotonic + 1;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restart.status, 'done');
    assert.equal(runtime.restartRecoveryPending, false);
    assert.deepEqual(writes, []);
});

test('a failed pre-delay input read waits for a post-delay poll before System On recovery', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    let rejectInput;
    let inputRequested;
    const inputStarted = new Promise(resolve => { inputRequested = resolve; });
    const inputPending = new Promise((_, reject) => { rejectInput = reject; });
    const writes = [];
    let runMode = 0;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) {
            writes.push({ address, value });
            if (address === 0x1c && value === 1) runMode = 2;
            return;
        }
        if (fc === 4 && address === 0) {
            if (monotonic < 11000) { inputRequested(); return inputPending; }
            return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        }
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
    } };

    monotonic = 9000;
    const slowPoll = model.run({ topic: 'solax-tick' }, { now: now + 9000 });
    await inputStarted;
    monotonic = 11000;
    rejectInput(Object.assign(Error('input telemetry unavailable'), { code: 'EIO' }));
    await slowPoll.result;
    assert.equal(runtime.restart.phase, 'recovery-delay');
    assert.deepEqual(writes, []);

    monotonic = runtime.nextMonotonic + 1;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.deepEqual(writes, [{ address: 0x00, value: 2014 }, { address: 0x1c, value: 1 }]);
});

test('a failed timeout outcome checkpoint is retried and survives a cold start', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1,
        onAttemptedBootId: 'same-boot', onAttemptedUptime: 100 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal),
        [cooldownPath]: JSON.stringify({ lastRestartAt: now, lastRestartBootId: 'same-boot',
            lastRestartUptime: 100, remainingMs: 0 }) });
    let failDirectorySync = true;
    const settings = { ...config.settings, fsyncSync(handle) {
        if (failDirectorySync && config.handles.get(handle) === directory) {
            failDirectorySync = false;
            throw Object.assign(Error('timeout outcome sync failed'), { code: 'EIO' });
        }
        return config.settings.fsyncSync(handle);
    } };
    let monotonic = 0;
    let uptime = 100;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), settings, timing, noNetwork, () => uptime, 'same-boot');
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    const client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0)
            return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    runtime.client = client;
    runtime.nextMonotonic = 0;

    monotonic = 180000;
    uptime = 280;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restartOutcomeCheckpointNeeded, true, JSON.stringify({
        journal: runtime.restartJournal, file: config.files.get(journalPath), failDirectorySync
    }));
    assert.equal(runtime.restartJournalSyncPending, true);

    monotonic += 30000;
    uptime += 30;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restartOutcomeCheckpointNeeded, false);
    assert.equal(JSON.parse(config.files.get(journalPath)).outcome.onTimedOut, true);

    const replacement = loadSolax(historyDisk(), settings, timing, noNetwork, () => 0, 'new-boot');
    await replacement.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const recovered = replacement.context.get('solaxRuntime');
    const writes = [];
    recovered.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 6 || pdu[0] === 16) writes.push(pdu[0]);
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0)
            return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    recovered.nextMonotonic = 0;
    await replacement.run({ topic: 'solax-tick' }, { now }).result;
    assert.equal(recovered.restart.status, 'failed');
    assert.equal(recovered.restart.onTimedOut, true);
    assert.match(recovered.restart.message, /turn it On locally/i);
    assert.deepEqual(writes, []);
});

test('an active restart outcome checkpoint observes its retry backoff', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 10000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.solaxTarget = { host: 'fixture', unit: 1 };
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    runtime.restart = { status: 'running', phase: 'wait-delay', command: null,
        deadlineAt: 90000, failure: { step: 'wait for inverter to stop', error: 'timed out' } };
    runtime.restartJournal = journal;
    runtime.restartJournalSyncPending = false;
    runtime.restartOutcomeCheckpointNeeded = true;
    runtime.restartOutcomeCheckpointRetryAt = 30000;
    runtime.nextMonotonic = 0;

    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(config.events.filter(event => event.startsWith(`rename:`) && event.endsWith(`:${journalPath}`)).length, 0);
    assert.equal(JSON.parse(config.files.get(journalPath)).outcome, undefined);

    monotonic = 31000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(config.events.filter(event => event.startsWith(`rename:`) && event.endsWith(`:${journalPath}`)).length, 1);
    assert.deepEqual(JSON.parse(config.files.get(journalPath)).outcome,
        { failure: { step: 'wait for inverter to stop', error: 'timed out' } });
});

test('startup On verification accepts a fresh partial sample when later telemetry fails', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1,
        onAttemptedBootId: 'test-boot-id', onAttemptedUptime: 100 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    const requests = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        requests.push({ fc, address });
        if (fc === 6 || fc === 16) assert.fail('On verification must not write');
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) throw Object.assign(Error('remote telemetry unavailable'), { code: 'EIO' });
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 180000;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.onTimedOut, true);
    assert.match(runtime.restart.message, /after the verification timeout/i);
    assert.equal(runtime.restartRecoveryPending, false);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-confirmed');
    assert.deepEqual(requests, [{ fc: 4, address: 0 }, { fc: 4, address: 0x100 }]);
});

test('normal telemetry during recovery delay completes and persists the result for a cold start', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const first = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await first.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const firstRuntime = first.context.get('solaxRuntime');
    firstRuntime.nextMonotonic = 0;
    firstRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    monotonic = 1000;
    await first.run({ topic: 'solax-tick' }, { now: now + 1000 }).result;
    assert.equal(firstRuntime.restart.status, 'running');
    assert.equal(firstRuntime.restartRecoveryPending, true);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'off-sent');
    monotonic = 10000;
    firstRuntime.nextMonotonic = 0;
    await first.run({ topic: 'solax-tick' }, { now: now + 10000 }).result;
    assert.equal(firstRuntime.restart.status, 'done');
    assert.equal(firstRuntime.restartRecoveryPending, false);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-confirmed');

    monotonic = 11000;
    const second = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await second.run({ topic: 'solax-tick' }, { now: now + 11000, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const secondRuntime = second.context.get('solaxRuntime');
    const writes = [];
    secondRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 6) {
            writes.push({ address: pdu.readUInt16BE(1), value: pdu.readUInt16BE(3) });
            return;
        }
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    assert.equal(secondRuntime.restart.status, 'done');
    assert.equal(secondRuntime.restart.message, firstRuntime.restart.message);
    secondRuntime.nextMonotonic = 0;
    monotonic = 12000;
    const freshOn = second.run({ topic: 'solax-tick' }, { now: now + 12000 });
    await freshOn.result;
    assert.equal(secondRuntime.restartControlPaused, false);
    assert.deepEqual(writes, []);
});

test('an On verification after restart preserves the earlier failure recorded in its attempt marker', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1,
        onAttemptedBootId: 'test-boot-id', onAttemptedUptime: 100,
        outcome: { failure: { step: 'turn system off', error: 'lost acknowledgement' }, offTimedOut: true } };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) { writes.push(`${fc}/${address}`); return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    monotonic = 1000;
    runtime.nextMonotonic = 0;
    const confirmed = model.run({ topic: 'solax-tick' }, { now: now + 1000 });
    await confirmed.result;

    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.message, 'Failed at turn system off; system on was restored');
    assert.equal(JSON.parse(config.files.get(journalPath)).result.status, 'failed');
    assert.deepEqual(writes, []);
});

test('an On verification timeout is journaled and survives a cold start', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const first = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await first.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const firstRuntime = first.context.get('solaxRuntime');
    const firstWrites = [];
    firstRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) firstWrites.push(`${fc}/${address}`);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    firstRuntime.nextMonotonic = 0;
    monotonic = 180000;
    await first.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(firstRuntime.restart.status, 'failed');
    assert.equal(firstRuntime.restart.onTimedOut, true);
    assert.equal(JSON.parse(config.files.get(journalPath)).outcome.onTimedOut, true);
    assert.deepEqual(firstWrites, []);

    const second = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    monotonic = 181000;
    await second.run({ topic: 'solax-history' }, { now: now + monotonic,
        env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const secondRuntime = second.context.get('solaxRuntime');
    const secondWrites = [];
    secondRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) secondWrites.push(`${fc}/${address}`);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    secondRuntime.nextMonotonic = 0;
    monotonic = 182000;
    await second.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(secondRuntime.restart.status, 'failed');
    assert.equal(secondRuntime.restart.failure.error, 'timed out waiting for inverter to return');
    assert.equal(JSON.parse(config.files.get(journalPath)).result.status, 'failed');
    assert.deepEqual(secondWrites, []);
});

test('shutdown preserves a detected On verification timeout for cold recovery', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const delayed = delayPathFsync(config, directory, 1);
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const first = loadSolax(historyDisk(), delayed.settings, timing, noNetwork);
    await first.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const firstRuntime = first.context.get('solaxRuntime');
    firstRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    }, close() {} };
    firstRuntime.nextMonotonic = 0;
    monotonic = 180000;
    const timedOut = first.run({ topic: 'solax-tick' }, { now: now + monotonic });
    let pollFinished = false;
    timedOut.result.then(() => { pollFinished = true; });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true, 'the timeout outcome journal checkpoint should be pending');
    const stop = loadLifecycle('77 SolaX inverter.stop.js', first.context,
        { now, modules: { flow: first.flow } })();
    delayed.release();
    await stop;
    assert.equal(pollFinished, true, 'shutdown must wait for the complete verification poll, not only its journal fsync');
    await timedOut.result;
    assert.equal(JSON.parse(config.files.get(journalPath)).outcome.onTimedOut, true);

    const second = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    monotonic = 181000;
    await second.run({ topic: 'solax-history' }, { now: now + monotonic,
        env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const secondRuntime = second.context.get('solaxRuntime');
    secondRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    secondRuntime.nextMonotonic = 0;
    monotonic = 182000;
    await second.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(secondRuntime.restart.status, 'failed');
    assert.equal(secondRuntime.restart.onTimedOut, true);
    assert.match(secondRuntime.restart.message, /after the verification timeout/i);
});

test('a cold-start On confirmation preserves a journaled timeout without failure details', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1,
        outcome: { onTimedOut: true } };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    runtime.nextMonotonic = 0;
    monotonic = 1000;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;

    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.onTimedOut, true);
    assert.match(runtime.restart.message, /confirmed after the verification timeout/i);
    assert.equal(JSON.parse(config.files.get(journalPath)).result.status, 'failed');
});

test('a persisted On timeout is surfaced immediately after reboot without replaying System On', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1,
        outcome: { onTimedOut: true } };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => 400, 'new-boot-id');
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 6 || pdu[0] === 16) writes.push(`${pdu[0]}/${pdu.readUInt16BE(1)}`);
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    runtime.nextMonotonic = 0;

    monotonic = 1000;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.onTimedOut, true);
    assert.match(runtime.restart.message, /turn it on locally/i);
    assert.deepEqual(writes, []);
});

test('journal acknowledgement does not shorten a live monotonic cooldown after a wall-clock jump', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const journal = { phase: 'off-sent', offSentAt: now - 5000, lastRestartAt: now - 5000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: '{not json',
        [cooldownPath]: JSON.stringify({ lastRestartAt: journal.lastRestartAt }) });
    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    const runtime = { state: { ...state, online: true, at: now + 3600000, runMode: 2 }, stateMonotonicAt: 1000,
        lastRestartAt: journal.lastRestartAt, restartCooldownUntilMonotonic: 596000,
        restartJournalBlocked: true, restartRecoveryPending: true, restartControlPaused: true,
        solaxTarget: { host: 'fixture', unit: 1 }, decision: { watts: null, reason: 'paused', candidates: {} },
        client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);
    config.files.set(journalPath, JSON.stringify(journal));
    monotonic = 2000;

    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now: now + 3600000 });
    await acknowledged.result;
    assert.equal(runtime.restartCooldownUntilMonotonic, 596000);
    assert.equal(acknowledged.sent.at(-1).payload.restartLimited, true);
    assert.ok(runtime.restartCooldownUntilMonotonic - monotonic > 590000);

    const wallNow = now + 3600000;
    const persisted = JSON.parse(config.files.get(cooldownPath));
    assert.equal(persisted.lastRestartAt,
        wallNow - SOLAX_RESTART_LIMIT_MS + runtime.restartCooldownUntilMonotonic - monotonic);
    monotonic = 3000;
    const restarted = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await restarted.run({ topic: 'solax-tick' }, { now: wallNow + 1000 }).result;
    const restartedRuntime = restarted.context.get('solaxRuntime');
    assert.ok(restartedRuntime.restartCooldownUntilMonotonic - monotonic >= 593000);
    assert.equal(solaxRestartCanStart(false, restartedRuntime.lastRestartAt, wallNow + 1000), false);
});

test('node startup without a restart journal sends no recovery writes', async () => {
    const model = loadSolax();
    await model.run({ topic: 'solax-tick' }, { now }).result;
    const runtime = model.context.get('solaxRuntime');
    const requests = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        requests.push({ fc, address });
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 1 }).result;
    assert.equal(runtime.restart, undefined);
    assert.deepEqual(requests.map(request => request.fc), [4, 4, 3]);
});

test('Off timeout is saved in the off-sent journal and survives cold recovery as unverified', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 30000;
    const timing = { performance: { now: () => monotonic } };
    const first = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    const reads = [];
    const firstRuntime = { mode: 'Off', state: { ...state }, stateMonotonicAt: monotonic,
        solaxTarget: { host: 'fixture', unit: 1 }, lastRestartAt: now, restartJournal: journal,
        restartRecoveryPending: true, restartControlPaused: true, nextMonotonic: 0,
        restart: { status: 'running', phase: 'wait-off', step: 'wait for inverter off', command: null,
            attempts: 1, startedAt: 0, deadlineAt: monotonic,
            failure: { step: 'turn System Off', error: 'write acknowledgement lost' } },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            reads.push(`${fc}/${address}`);
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    first.context.set('solaxRuntime', firstRuntime);
    await first.run({ topic: 'solax-tick' }, { now }).result;
    const saved = JSON.parse(config.files.get(journalPath));
    assert.equal(saved.phase, 'off-sent');
    assert.deepEqual(saved.outcome, { failure: { step: 'turn System Off', error: 'write acknowledgement lost' },
        offTimedOut: true });
    assert.deepEqual(reads, ['4/0', '4/256', '3/139']);

    monotonic = 0;
    const cold = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await cold.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const coldRuntime = cold.context.get('solaxRuntime');
    coldRuntime.nextMonotonic = 0;
    const writes = [];
    coldRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) { writes.push({ fc, address, value: pdu.readUInt16BE(3) }); return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    monotonic = 11000;
    await cold.run({ topic: 'solax-tick' }, { now: now + 11000 }).result;
    assert.equal(coldRuntime.restart.status, 'failed');
    assert.match(coldRuntime.restart.message, /restart unverified/i);
    assert.equal(coldRuntime.restart.failure.error, 'write acknowledgement lost');
    assert.deepEqual(writes, []);
    assert.equal(JSON.parse(config.files.get(journalPath)).result.status, 'failed');
});

test('node refuses automatic recovery from an unreadable journal and surfaces the block', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs({ [journalPath]: '{not json',
        '/data/home/nodered/grid-control-config/solax-control.json': '{"mode":"Off"}' });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    const call = model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } });
    await call.result;
    const runtime = model.context.get('solaxRuntime');
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) { writes.push(fc); return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    const blocked = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 1 });
    await blocked.result;
    assert.equal(runtime.restart.phase, 'journal-error');
    assert.equal(blocked.sent.at(-1).payload.restartRecoveryPending, true);
    assert.equal(blocked.sent.at(-1).payload.restartJournalBlocked, true);
    assert.match(blocked.sent.at(-1).payload.restart.message, /journal is unreadable/i);
    assert.match(blocked.sent.at(-1).payload.restartBlockReason, /blocked restart journal/i);
    assert.doesNotMatch(blocked.sent.at(-1).payload.restartBlockReason, /restore the original/i);
    assert.deepEqual(writes, []);
    const blockedMessage = blocked.sent.at(-1).payload.restart.message;

    const normal = model.run({ topic: 'solax-tick' }, { now: now + 10000 });
    await normal.result;
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(config.files.has(journalPath), true);

    const rejected = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: false } },
        { now: now + 10001 });
    await rejected.result;
    assert.equal(rejected.sent.at(-1).payload.restart.message, blockedMessage);
    assert.match(rejected.sent.at(-1).payload.restartRequestError, /Confirm that you verified/i);

    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now: now + 10002 });
    await acknowledged.result;
    assert.equal(runtime.restartJournalBlocked, false);
    assert.equal(runtime.restartRecoveryPending, false);
    assert.equal(runtime.restartControlPaused, false);
    assertRestartJournalPhase(config, journalPath);
    assert.match(acknowledged.sent.at(-1).payload.restart.message, /operator verified/i);
    assert.equal(acknowledged.sent.at(-1).payload.restartLimited, true);
    assert.equal(JSON.parse(config.files.get('/data/home/nodered/grid-control-config/solax-restart-cooldown.json')).lastRestartAt,
        now + 10002);
    assert.deepEqual(writes, []);
});

test('journal acknowledgement starts a conservative cooldown without a live monotonic deadline', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.state = { ...state, online: true, at: now + 1, runMode: 2 };
    runtime.stateMonotonicAt = now + 1;
    const journal = { phase: 'off-sent', offSentAt: now - 30000, lastRestartAt: now - 30000,
        host: 'fixture', unit: 1 };
    config.files.set(journalPath, JSON.stringify(journal));

    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now: now + 2 });
    await acknowledged.result;
    assert.equal(runtime.lastRestartAt, now + 2);
    assert.equal(JSON.parse(config.files.get(cooldownPath)).lastRestartAt, now + 2);
    assert.equal(acknowledged.sent.at(-1).payload.restartLimited, true);
    assertRestartJournalPhase(config, journalPath);
});

test('journal acknowledgement rechecks a transient read failure before clearing a foreign-target journal', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const foreignJournal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'other', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(foreignJournal) });
    const readFileSync = config.settings.readFileSync;
    let failFirstRead = true;
    config.settings.readFileSync = path => {
        if (path === journalPath && failFirstRead) {
            failFirstRead = false;
            throw Object.assign(Error('temporary storage error'), { code: 'EIO' });
        }
        return readFileSync(path);
    };
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    await model.run({ topic: 'solax-tick' }, { now: now + 10000 }).result;
    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now: now + 10001 });
    await acknowledged.result;
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(runtime.restartJournalTargetMismatch, true);
    assert.equal(config.files.has(journalPath), true);
    assert.match(acknowledged.sent.at(-1).payload.restartRequestError, /restore the original SolaX host and unit/i);
});

test('startup blocks a restart journal that belongs to a different SolaX host or unit', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now - 5000, lastRestartAt: now - 5000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    const call = model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'other', VICTRON_SOLAX_UNIT: '2' } });
    await call.result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(runtime.restartJournalTargetMismatch, true);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.match(call.sent.at(-1).payload.restart.message, /different SolaX host or unit/i);
});

test('startup blocks a journal for the same host but a different Modbus unit', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: '2' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.state = { ...state, online: true, at: now };
    runtime.stateMonotonicAt = now;
    runtime.nextMonotonic = 0;
    let writes = 0;
    runtime.client = { takeStats: emptyStats, async exchange() { writes++; assert.fail('Target mismatch must block writes'); } };
    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now });
    await acknowledged.result;
    assert.equal(runtime.restartJournalTargetMismatch, true);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(writes, 0);
    assert.deepEqual(JSON.parse(config.files.get(journalPath)), journal);
});

test('a resolved journal for an old target does not block a newly configured inverter', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-confirmed', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1,
        result: { status: 'failed', message: 'Restart unverified; original target is On' } };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    const started = model.run({ topic: 'solax-tick' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: '2' } });
    await started.result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restartJournalBlocked, undefined);
    assert.equal(runtime.restartJournal, undefined);
    assert.equal(started.sent.at(-1).payload.restart.status, 'idle');
    assert.deepEqual(JSON.parse(config.files.get(journalPath)), journal);
});

test('a saved zero cooldown remains expired after a host reboot', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now - SOLAX_RESTART_LIMIT_MS,
        lastRestartBootId: 'previous-boot', lastRestartUptime: 1000, remainingMs: 0 }) });
    const restarted = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork, () => 1, 'new-boot');
    await restarted.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const runtime = restarted.context.get('solaxRuntime');
    assert.equal(runtime.restartCooldownUntilMonotonic - now, 0);
    assert.equal(runtime.restartCooldownError, null);
});

test('a conservative boot-change cooldown checkpoint expires across later node replacements', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now - 300000,
        lastRestartBootId: 'previous-boot', lastRestartUptime: 1000, remainingMs: 120000 }) });
    const first = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork, () => 50, 'new-boot');
    await first.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const checkpoint = JSON.parse(config.files.get(cooldownPath));
    assert.equal(checkpoint.lastRestartBootId, 'new-boot');
    assert.equal(checkpoint.lastRestartUptime, 50);
    assert.ok(checkpoint.remainingMs > 0 && checkpoint.remainingMs <= SOLAX_RESTART_LIMIT_MS);

    const later = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork,
        () => 50 + (SOLAX_RESTART_LIMIT_MS + 1000) / 1000, 'new-boot');
    await later.run({ topic: 'solax-history' }, { now: now + SOLAX_RESTART_LIMIT_MS + 1000,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const runtime = later.context.get('solaxRuntime');
    assert.equal(runtime.restartCooldownUntilMonotonic, now + SOLAX_RESTART_LIMIT_MS + 1000);
    assert.equal(runtime.restartCooldownError, null);
});

test('a failed boot-change cooldown checkpoint retries after storage recovers', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now,
        lastRestartBootId: 'previous-boot', lastRestartUptime: 100, remainingMs: 120000 }) });
    const fsync = config.settings.fsyncSync;
    let failDirectorySync = true;
    config.settings.fsyncSync = handle => {
        if (failDirectorySync && config.handles.get(handle) === directory) {
            failDirectorySync = false;
            throw Object.assign(Error('boot-change checkpoint sync failed'), { code: 'EIO' });
        }
        return fsync(handle);
    };
    let monotonic = 0;
    let uptime = 100;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => uptime, 'new-boot');
    await model.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restartCooldownCheckpointNeeded, true);
    assert.equal(runtime.restartCooldownError, 'Restart cooldown storage is unavailable');

    monotonic = 30000;
    uptime = 130;
    const blocked = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + monotonic });
    await blocked.result;
    assert.equal(blocked.sent.at(-1).payload.restartRequestError,
        'Wait for restart cooldown storage to finish updating.');
    const retry = runtime.restartCooldownCheckpoint;
    assert.ok(retry);
    await retry;
    const checkpoint = JSON.parse(config.files.get(cooldownPath));
    assert.equal(checkpoint.lastRestartBootId, 'new-boot');
    assert.equal(checkpoint.lastRestartUptime, uptime);
    assert.equal(checkpoint.remainingMs, SOLAX_RESTART_LIMIT_MS - monotonic);
    assert.equal(runtime.restartCooldownCheckpointNeeded, false);
    assert.equal(runtime.restartCooldownError, null);
});

test('an expired cooldown is durably checkpointed before restart admission and remains expired after reboot', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now,
        lastRestartBootId: 'same-boot', lastRestartUptime: 100, remainingMs: 300000 }) });
    let monotonic = 0;
    let uptime = 100;
    const timing = { performance: { now: () => monotonic } };
    const first = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => uptime, 'same-boot');
    await first.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const runtime = first.context.get('solaxRuntime');
    monotonic = 300000;
    uptime = 400;
    const request = first.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 300000 });
    await request.result;
    assert.match(request.sent.at(-1).payload.restartRequestError, /storage to finish updating/i);
    const checkpoint = runtime.restartCooldownCheckpoint;
    assert.ok(checkpoint);
    await checkpoint;
    assert.equal(JSON.parse(config.files.get(cooldownPath)).remainingMs, 0);

    const rebooted = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => 10, 'new-boot');
    await rebooted.run({ topic: 'solax-history' }, { now: now + 600000,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const rebootedRuntime = rebooted.context.get('solaxRuntime');
    assert.equal(rebootedRuntime.restartCooldownUntilMonotonic, 300000,
        JSON.stringify({ cooldown: JSON.parse(config.files.get(cooldownPath)), lastRestartAt: rebootedRuntime.lastRestartAt,
            remaining: rebootedRuntime.restartCooldownPersistedRemainingMs }));
    assert.equal(rebootedRuntime.restartCooldownPersistedRemainingMs, 0);
    assert.equal(rebootedRuntime.restartCooldownError, null);
});

test('a failed cooldown-expiry checkpoint backs off before retrying', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs();
    const delayed = delayPathFsync(config, directory, 0);
    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing, noNetwork);
    const runtime = { mode: 'Off', state: { ...state, online: false }, nextMonotonic: 40000,
        lastRestartAt: now, restartCooldownUntilMonotonic: 1000,
        restartCooldownPersistedRemainingMs: 1000, restartCooldownCheckpointNeeded: false,
        client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    const failedCheckpoint = runtime.restartCooldownCheckpoint;
    delayed.reject(Object.assign(Error('expiry directory sync failed'), { code: 'EIO' }));
    await failedCheckpoint;
    assert.equal(runtime.restartCooldownCheckpointNeeded, true);
    assert.equal(runtime.restartCooldownCheckpointRetryAt, monotonic + 30000);
    assert.equal(runtime.restartCooldownPersistedRemainingMs, 1000);

    monotonic = 20000;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restartCooldownCheckpoint, null);
    assert.equal(runtime.restartCooldownPersistedRemainingMs, 1000,
        'a publish before the retry deadline must not silently retry the checkpoint');

    monotonic = 31000;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    const retry = runtime.restartCooldownCheckpoint;
    assert.ok(retry);
    await retry;
    assert.equal(JSON.parse(config.files.get(cooldownPath)).remainingMs, 0);
    assert.equal(runtime.restartCooldownCheckpointNeeded, false);
    assert.equal(runtime.restartCooldownPersistedRemainingMs, 0);
});

test('restart admission stays blocked while a failed cooldown checkpoint is backing off', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const persisted = { lastRestartAt: now - SOLAX_RESTART_LIMIT_MS, lastRestartBootId: 'test-boot-id',
        lastRestartUptime: 100, remainingMs: 0 };
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify(persisted) });
    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2,
        remoteMode: 0, targetW: 0 }, stateMonotonicAt: 0, nextMonotonic: 0, failures: 0,
        lastRestartAt: persisted.lastRestartAt, restartCooldownUntilMonotonic: 0,
        restartCooldownPersistedRemainingMs: 0, restartCooldownCheckpointNeeded: true,
        restartCooldownCheckpointRetryAt: 31000, restartCooldownError: 'Restart cooldown storage is unavailable',
        solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 6 || fc === 16) writes.push(`${fc}/${address}`);
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await request.result;
    assert.equal(runtime.restart, undefined);
    assert.equal(request.sent.at(-1).payload.restartRequestError, 'Wait for restart cooldown storage to finish updating.');

    monotonic = 20000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + monotonic }).result;
    assert.equal(runtime.restartCooldownCheckpointNeeded, true);
    assert.equal(config.files.get(cooldownPath), JSON.stringify(persisted));
    assert.deepEqual(writes.filter(write => write === '6/28'), []);
});

test('a target mismatch stays blocked even when the restart journal has other corrupt fields', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs({ [journalPath]: JSON.stringify({ phase: 'unknown', host: 'fixture', unit: 1 }) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'other', VICTRON_SOLAX_UNIT: '2' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.state = { ...state, online: true, at: now + 1 };
    const acknowledged = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now: now + 2 });
    await acknowledged.result;
    assert.equal(runtime.restartJournalTargetMismatch, true);
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(config.files.has(journalPath), true);
    assert.match(acknowledged.sent.at(-1).payload.restart.message, /restore its configuration/i);
});

test('a retained recovery tick with no captured target preserves the journal and sends no writes', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    let writes = 0;
    const runtime = { mode: 'Off', state: { ...state, online: true }, stateMonotonicAt: now,
        restartJournal: journal, restartRecoveryPending: true, restartControlPaused: true,
        restart: { status: 'running', phase: 'recovery-on', step: 'recover System On', command: 'recovery-on',
            attempts: 0, startedAt: now, deadlineAt: null, failure: null },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if ([6, 16].includes(fc)) { writes++; return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const tick = model.run({ topic: 'solax-tick' }, { now });
    await tick.result;
    assert.equal(writes, 0);
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.deepEqual(JSON.parse(config.files.get(journalPath)), journal);
});

test('a cooldown rename error cannot make restart journal cleanup succeed', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const journal = { phase: 'on-attempted', offSentAt: now - 30000, lastRestartAt: now - 30000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const rename = config.settings.renameSync;
    config.settings.renameSync = (from, to) => {
        if (to === cooldownPath) throw Object.assign(Error('cooldown rename failed'), { code: 'ENOENT' });
        return rename(from, to);
    };
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.nextMonotonic = 0;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    await model.run({ topic: 'solax-tick' }, { now: now + 1 }).result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(config.files.has(journalPath), true);
});

test('unreadable cooldown storage blocks a new restart instead of risking a lost rate limit', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: '{bad json',
        '/data/home/nodered/grid-control-config/solax-control.json': '{"mode":"Off"}' });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    const writes = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) { writes.push(pdu[0]); } };
    runtime.state = { ...state, online: true, at: now };
    const blocked = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 1 });
    await blocked.result;
    assert.equal(blocked.sent.at(-1).payload.restart.message, 'Restart cooldown storage is unavailable');
    assert.equal(blocked.sent.at(-1).payload.restartLimited, true);
    assert.deepEqual(writes, []);
});

test('startup cooldown read retries with backoff and restores a repaired checkpoint', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now }) });
    const readFileSync = config.settings.readFileSync;
    let failRead = true;
    config.settings.readFileSync = path => {
        if (failRead && path === cooldownPath) throw Object.assign(Error('temporary read failure'), { code: 'EIO' });
        return readFileSync(path);
    };
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restartCooldownReadRetryNeeded, true);
    assert.equal(runtime.restartCooldownError, 'Restart cooldown storage is unavailable');

    failRead = false;
    runtime.state = { ...state, online: true, at: now + 30000 };
    runtime.stateMonotonicAt = now + 30000;
    runtime.client = { takeStats: emptyStats, exchange: assert.fail };
    const blocked = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 30000 });
    await blocked.result;
    assert.equal(blocked.sent.at(-1).payload.restart.message, 'Restart cooldown storage is unavailable');
    assert.equal(runtime.restartCooldownReadRetryNeeded, false);
    assert.equal(runtime.restartCooldownError, null);
    assert.equal(runtime.lastRestartAt, now);
    assert.equal(runtime.restartCooldownUntilMonotonic, now + 30000 + SOLAX_RESTART_LIMIT_MS);
    await runtime.restartCooldownCheckpoint;
    assert.equal(runtime.restartCooldownCheckpoint, null);

    const limited = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 30001 });
    await limited.result;
    assert.equal(limited.sent.at(-1).payload.restart.message, 'Restart is limited to once every 10 minutes.');
});

test('a cooldown read failure cannot be replaced by an older journal checkpoint', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const persisted = { lastRestartAt: now - 1000, lastRestartBootId: 'test-boot-id',
        lastRestartUptime: 100, remainingMs: SOLAX_RESTART_LIMIT_MS - 1000 };
    const journal = { phase: 'off-not-sent', offSentAt: now - SOLAX_RESTART_LIMIT_MS - 1,
        lastRestartAt: now - SOLAX_RESTART_LIMIT_MS - 1, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify(persisted), [journalPath]: JSON.stringify(journal) });
    const readFileSync = config.settings.readFileSync;
    config.settings.readFileSync = path => {
        if (path === cooldownPath) throw Object.assign(Error('temporary read failure'), { code: 'EIO' });
        return readFileSync(path);
    };
    let monotonic = now;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => 100, 'test-boot-id');
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restartCooldownReadRetryNeeded, true);
    assert.equal(runtime.restartCooldownCheckpoint, undefined);
    assert.equal(config.files.get(cooldownPath), JSON.stringify(persisted));
    assert.equal(config.events.some(event => event.startsWith(`rename:`) && event.endsWith(`:${cooldownPath}`)), false);

    monotonic = now + SOLAX_RESTART_LIMIT_MS + 1;
    runtime.state = { ...state, online: true, at: monotonic, runMode: 2, remoteMode: 0, targetW: 0 };
    runtime.stateMonotonicAt = monotonic;
    runtime.mode = 'On';
    const blocked = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: monotonic });
    await blocked.result;
    assert.equal(blocked.sent.at(-1).payload.restartRequestError, 'Restart cooldown storage is unavailable');
    assert.equal(config.files.get(cooldownPath), JSON.stringify(persisted));
    assert.equal(runtime.restartCooldownReadRetryNeeded, true);
});

test('upgrade from the uptime-based cooldown format without a journal restores a full limit', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now,
        lastRestartUptime: 100, remainingMs: 570000 }) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork, () => 130);
    await model.run({ topic: 'solax-tick' }, { now }).result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restart, undefined);
    assert.equal(runtime.restartRecoveryPending, undefined);
    assert.equal(runtime.lastRestartAt, now);
    assert.equal(runtime.restartCooldownUntilMonotonic, now + SOLAX_RESTART_LIMIT_MS);
    assert.equal(runtime.restartCooldownError, null);
});

test('a pre-rename cooldown save failure preserves the prior in-memory rate limit', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs();
    let failRename = true;
    const rename = config.settings.renameSync;
    config.settings.renameSync = (from, to) => {
        if (failRename && to === cooldownPath) throw Object.assign(Error('simulated cooldown rename failure'), { code: 'EIO' });
        return rename(from, to);
    };
    const model = loadSolax(historyDisk(), config.settings);
    const previousLastRestartAt = now - SOLAX_RESTART_LIMIT_MS - 1;
    const previousDeadline = now - 1;
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2 },
        stateMonotonicAt: now, lastRestartAt: previousLastRestartAt,
        restartCooldownUntilMonotonic: previousDeadline, solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 6 || fc === 16) return;
            if (fc === 4) return fixtureReply(pdu);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const failed = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await failed.result;
    assert.equal(runtime.lastRestartAt, previousLastRestartAt);
    assert.equal(runtime.restartCooldownUntilMonotonic, previousDeadline);
    assert.equal(runtime.restart, undefined);
    assert.equal(config.files.has(cooldownPath), false);

    failRename = false;
    const retried = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await retried.result;
    assert.equal(runtime.restart.status, 'running');
});

test('a post-rename SolaX On setting failure durably rolls back to the prior safe mode', async () => {
    const controlPath = '/data/home/nodered/grid-control-config/solax-control.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [controlPath]: '{"mode":"Off"}' });
    const fsync = config.settings.fsyncSync;
    let failDirectorySync = true;
    const settings = { ...config.settings, fsyncSync(handle) {
        if (config.handles.get(handle) === directory && failDirectorySync) {
            failDirectorySync = false;
            throw Error('simulated control directory sync failure');
        }
        return fsync(handle);
    } };
    const model = loadSolax(historyDisk(), settings);
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now, runMode: 2 },
        stateMonotonicAt: now, nextMonotonic: 0, failures: 0, solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
            if (pdu[0] === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const failed = model.run({ topic: 'solax-ui', payload: { mode: 'On', confirmed: true } }, { now });
    await failed.result;
    assert.equal(runtime.mode, 'Off');
    assert.equal(JSON.parse(config.files.get(controlPath)).mode, 'Off');
    assert.equal(runtime.configError, 'Could not save SolaX setting');
    assert.equal(failed.sent.at(-1).payload.mode, 'Off');
});

test('stopping during a post-rename On setting failure waits for the safe-mode rollback', async () => {
    const controlPath = '/data/home/nodered/grid-control-config/solax-control.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [controlPath]: '{"mode":"Off"}' });
    const delayed = delayPathFsync(config, directory, 0);
    const model = loadSolax(historyDisk(), delayed.settings);
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2 },
        stateMonotonicAt: now, nextMonotonic: 0, failures: 0,
        client: { takeStats: emptyStats, exchange: assert.fail, close() {} } };
    model.context.set('solaxRuntime', runtime);

    const setting = model.run({ topic: 'solax-ui', payload: { mode: 'On', confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    assert.equal(JSON.parse(config.files.get(controlPath)).mode, 'On');
    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
        { now, modules: { flow: model.flow } });
    let stopFinished = false;
    const stopped = stop().then(() => { stopFinished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopFinished, false);
    delayed.reject(Object.assign(Error('setting sync failed while stopping'), { code: 'EIO' }));
    await Promise.all([setting.result, stopped]);

    assert.equal(JSON.parse(config.files.get(controlPath)).mode, 'Off');
    const replacement = loadSolax(historyDisk(), delayed.settings);
    await replacement.run({ topic: 'solax-history' }, { now }).result;
    assert.equal(replacement.context.get('solaxRuntime').mode, 'Off');
});

test('stopping waits for a queued safe-mode save behind an in-flight On save', async () => {
    const controlPath = '/data/home/nodered/grid-control-config/solax-control.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [controlPath]: '{"mode":"Off"}' });
    const delayed = delayPathFsync(config, directory, 0);
    const model = loadSolax(historyDisk(), delayed.settings);
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2 },
        stateMonotonicAt: now, nextMonotonic: 0, failures: 0,
        client: { takeStats: emptyStats, exchange: assert.fail, close() {} } };
    model.context.set('solaxRuntime', runtime);

    const turnOn = model.run({ topic: 'solax-ui', payload: { mode: 'On', confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    const turnOff = model.run({ topic: 'solax-ui', payload: { mode: 'Off' } }, { now });
    await new Promise(resolve => setImmediate(resolve));
    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
        { now, modules: { flow: model.flow } });
    let stopFinished = false;
    const stopped = stop().then(() => { stopFinished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopFinished, false);
    delayed.reject(Object.assign(Error('On save was interrupted by shutdown'), { code: 'EIO' }));
    await Promise.all([turnOn.result, turnOff.result, stopped]);

    assert.equal(JSON.parse(config.files.get(controlPath)).mode, 'Off');
});

test('a post-rename cooldown sync failure remains blocked until retry is durable', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs();
    const delayed = delayPathFsync(config, directory, 0);
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, online: true, at: now, runMode: 2 },
        stateMonotonicAt: 0, solaxTarget: { host: 'fixture', unit: 1 }, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16 || fc === 6) {
                writes.push(`${fc}/${address}`);
                config.events.push(`inverter-write:${fc}/${address}`);
                return;
            }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    assert.equal(config.files.has(cooldownPath), true);
    assert.equal(runtime.lastRestartAt, undefined);
    delayed.reject(Object.assign(Error('cooldown directory sync failed'), { code: 'EIO' }));
    await request.result;

    assert.equal(runtime.lastRestartAt, now);
    assert.equal(runtime.restartCooldownUntilMonotonic, SOLAX_RESTART_LIMIT_MS);
    assert.equal(runtime.restartCooldownError, 'Restart cooldown storage is unavailable');
    assert.equal(runtime.restart, undefined);

    const originalFsync = config.settings.fsyncSync;
    let retrySyncWaiting = false;
    let rejectRetrySync;
    config.settings.fsyncSync = handle => {
        if (config.handles.get(handle) === directory && !retrySyncWaiting) {
            retrySyncWaiting = true;
            return new Promise((resolve, reject) => { rejectRetrySync = reject; });
        }
        return originalFsync(handle);
    };
    monotonic = SOLAX_RESTART_LIMIT_MS + 1;
    runtime.stateMonotonicAt = monotonic;
    runtime.nextMonotonic = monotonic + 10000;
    const retry = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } },
        { now: now + SOLAX_RESTART_LIMIT_MS + 1 });
    for (let i = 0; i < 20 && !retrySyncWaiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(retrySyncWaiting, true);
    assert.equal(runtime.busy, true);
    assert.deepEqual(writes, []);
    rejectRetrySync(Object.assign(Error('retry directory sync failed'), { code: 'EIO' }));
    await retry.result;
    assert.equal(runtime.restartRequestError, 'Could not persist the restart cooldown');
    assert.equal(runtime.restartCooldownUntilMonotonic, 2 * SOLAX_RESTART_LIMIT_MS + 1);
    assert.equal(runtime.restartCooldownError, 'Restart cooldown storage is unavailable');
    assert.equal(runtime.restart, undefined);
    assert.deepEqual(writes, []);

    monotonic = 2 * SOLAX_RESTART_LIMIT_MS + 2;
    runtime.stateMonotonicAt = monotonic;
    runtime.nextMonotonic = monotonic + 10000;
    const recoveryEventStart = config.events.length;
    const recovered = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + monotonic });
    await recovered.result;
    assert.equal(runtime.restartCooldownError, null);
    assert.equal(runtime.restart.status, 'running');
    const firstInverterWrite = config.events.findIndex(event => event.startsWith('inverter-write:'));
    const firstRecoveryDirectorySync = config.events.findIndex((event, index) => index >= recoveryEventStart &&
        event === `fsync:${directory}`);
    assert.ok(firstRecoveryDirectorySync >= 0);
    assert.ok(firstInverterWrite > firstRecoveryDirectorySync);
    assert.equal(writes[0], '16/124');
});

test('a second cold start verifies a persisted On attempt without replay and gives manual recovery after timeout', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const journal = { phase: 'on-attempted', offSentAt: now - 30000, lastRestartAt: now - 30000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal),
        [cooldownPath]: JSON.stringify({ lastRestartAt: journal.lastRestartAt }) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.equal(runtime.restart.command, null);
    assert.equal(runtime.lastRestartAt, journal.lastRestartAt);
    const writes = [];
    let runMode = 0;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 6 || pdu[0] === 16) writes.push(pdu[0]);
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 1 }).result;
    assert.deepEqual(writes, []);
    assert.equal(runtime.restart.command, null);
    assert.equal(solaxRestartCanStart(false, runtime.lastRestartAt, now + 2), false);
    monotonic = 180000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 180000 }).result;
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /turn it On locally if it is Off/);
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(config.files.has(journalPath), true);
    runMode = 2;
    monotonic = 181000;
    runtime.nextMonotonic = 0;
    const observed = model.run({ topic: 'solax-tick' }, { now: now + 181000 });
    await observed.result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.phase, 'complete');
    assert.match(runtime.restart.message, /System On was confirmed after the verification timeout/i);
    assert.equal(runtime.restartControlPaused, false);
    assertRestartJournalPhase(config, journalPath);
    assert.deepEqual(writes, []);
});

test('late Normal telemetry after a wait-on timeout clears recovery while preserving the timeout result', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now - 30000, lastRestartAt: now - 30000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const model = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    let runMode = 0;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    runtime.nextMonotonic = 0;
    const timedOut = model.run({ topic: 'solax-tick' }, { now: now + 180000 });
    await timedOut.result;
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /Timed out waiting/);
    assert.equal(config.files.has(journalPath), true);

    runMode = 2;
    runtime.nextMonotonic = 0;
    const observed = model.run({ topic: 'solax-tick' }, { now: now + 181000 });
    await observed.result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.phase, 'complete');
    assert.match(runtime.restart.message, /System On was confirmed after the verification timeout/i);
    assert.equal(runtime.restartControlPaused, false);
    assert.equal(runtime.restartRecoveryPending, false);
    assertRestartJournalPhase(config, journalPath);
});

test('late On telemetry after terminal-marker failure is not reclassified as a verification timeout', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now - 30000, lastRestartAt: now - 30000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const rename = config.settings.renameSync;
    let failClear = true;
    config.settings.renameSync = (from, to) => {
        if (to === journalPath && config.files.get(from)?.includes('"phase":"on-confirmed"') && failClear) {
            failClear = false;
            throw Error('simulated terminal-marker write failure');
        }
        rename(from, to);
    };
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    let runMode = 2;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    runtime.nextMonotonic = 0;
    const timelyOn = model.run({ topic: 'solax-tick' }, { now: now + 1 });
    await timelyOn.result;
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /journal could not be cleared/i);
    assert.equal(runtime.restart.onTimedOut, undefined);
    assert.equal(timelyOn.sent.at(-1).payload.restart.status, 'failed');
    assert.equal(timelyOn.sent.some(item => item.payload?.restart?.status === 'done'), false);

    runMode = 0;
    monotonic = 180001;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 180001 }).result;
    assert.match(runtime.restart.message, /journal could not be cleared/i);
    assert.doesNotMatch(runtime.restart.message, /timed out/i);

    runMode = 2;
    monotonic = 181001;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 181001 }).result;
    assert.equal(runtime.restart.phase, 'complete');
    assert.match(runtime.restart.message, /System On confirmed; restart failure remains recorded/i);
    assert.doesNotMatch(runtime.restart.message, /timed out/i);
    assert.equal(runtime.restartControlPaused, false);
    assertRestartJournalPhase(config, journalPath);
});

test('a late first On sample is checkpointed when terminal-marker persistence fails', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now - 30000, lastRestartAt: now - 30000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const rename = config.settings.renameSync;
    config.settings.renameSync = (from, to) => {
        if (to === journalPath && config.files.get(from)?.includes('"phase":"on-confirmed"')) {
            throw Error('simulated terminal-marker write failure');
        }
        rename(from, to);
    };
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-history' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    monotonic = 181000;
    runtime.nextMonotonic = 0;
    const lateOn = model.run({ topic: 'solax-tick' }, { now: now + monotonic });
    await lateOn.result;

    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.onTimedOut, true);
    assert.equal(runtime.restart.journalClearFailed, true);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-attempted');
    assert.equal(JSON.parse(config.files.get(journalPath)).outcome.onTimedOut, true);
});

test('late On confirmation followed by terminal-marker failure removes local-turn-On guidance', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'on-attempted', offSentAt: now - 30000, lastRestartAt: now - 30000,
        host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const rename = config.settings.renameSync;
    let failClear = false;
    config.settings.renameSync = (from, to) => {
        if (to === journalPath && config.files.get(from)?.includes('"phase":"on-confirmed"') && failClear) {
            throw Error('simulated terminal-marker write failure');
        }
        rename(from, to);
    };
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    let runMode = 0;
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    monotonic = 180000;
    runtime.nextMonotonic = 0;
    const timedOut = model.run({ topic: 'solax-tick' }, { now: now + 180000 });
    await timedOut.result;
    assert.match(runtime.restart.message, /turn it On locally if it is Off/i);

    runMode = 2;
    failClear = true;
    monotonic = 181000;
    runtime.nextMonotonic = 0;
    const confirmedWithCleanupFailure = model.run({ topic: 'solax-tick' }, { now: now + 181000 });
    await confirmedWithCleanupFailure.result;
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message,
        /System On was confirmed after the verification timeout, but the restart journal could not be cleared/i);
    assert.doesNotMatch(runtime.restart.message, /turn it On locally/i);
    assert.equal(confirmedWithCleanupFailure.sent.at(-1).payload.restart.status, 'failed');
    assert.equal(confirmedWithCleanupFailure.sent.some(item => item.payload?.restart?.status === 'done'), false);
    assert.equal(config.files.has(journalPath), true);

    failClear = false;
    monotonic = 182000;
    runtime.nextMonotonic = 0;
    const cleared = model.run({ topic: 'solax-tick' }, { now: now + 182000 });
    await cleared.result;
    assert.equal(runtime.restart.phase, 'complete');
    assert.equal(runtime.restart.message,
        'System On was confirmed after the verification timeout; restart remains marked failed');
    assertRestartJournalPhase(config, journalPath);
    assert.equal(cleared.sent.at(-1).payload.restart.message, runtime.restart.message);
    const persisted = JSON.parse(config.files.get(journalPath));
    assert.deepEqual(persisted.result, { status: 'failed', message: runtime.restart.message });
    const restarted = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await restarted.run({ topic: 'solax-history' }, { now: now + 182001,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    assert.equal(restarted.context.get('solaxRuntime').restart.status, 'failed');
    assert.equal(restarted.context.get('solaxRuntime').restart.message, runtime.restart.message);
});

test('completed restart cooldown survives a separate Node-RED runtime', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    const model = loadSolax(historyDisk(), config.settings);
    let runMode = 2;
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, remoteMode: 0, targetW: 0 }, stateMonotonicAt: now, floorBlocked: false,
        solaxTarget: { host: 'fixture', unit: 1 },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 6 && address === 0x1c) {
                writes.push(value === 0 ? 'off' : 'on');
                runMode = value === 0 ? 0 : 2;
                return;
            }
            if (fc === 6 && address === 0) { writes.push('unlock'); return; }
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    let completed;
    for (const offset of [0, 10000, 20000]) {
        completed = model.run({ topic: offset === 0 ? 'solax-restart-ui' : 'solax-tick',
            payload: offset === 0 ? { confirmed: true } : undefined }, { now: now + offset });
        await completed.result;
    }
    assert.equal(completed.sent.at(-1).payload.restart.status, 'done');
    assert.deepEqual(writes.slice(0, 5), ['release', 'unlock', 'off', 'unlock', 'on']);
    assert.ok(writes.slice(5).every(write => write === 'release'));
    assertRestartJournalPhase(config, journalPath);
    const cooldown = JSON.parse(config.files.get('/data/home/nodered/grid-control-config/solax-restart-cooldown.json'));
    assert.equal(cooldown.lastRestartAt, now);

    const restarted = loadSolax(historyDisk(), config.settings);
    await restarted.run({ topic: 'solax-tick' }, { now: now + 20001,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: '1' } }).result;
    const restored = restarted.context.get('solaxRuntime');
    assert.equal(restored.lastRestartAt, now);
    restored.client = { takeStats: emptyStats, exchange: assert.fail };
    restored.solaxTarget = { host: 'fixture', unit: 1 };
    restored.state = { ...state, at: now + 20001 };
    const limited = restarted.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 20001 });
    await limited.result;
    assert.equal(limited.sent.at(-1).payload.restart.message, 'Restart is limited to once every 10 minutes.');
});

test('restart completion preserves its cooldown across a wall-clock jump and cold start', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const journal = { phase: 'on-attempted', offSentAt: now - 50000, lastRestartAt: now,
        host: 'fixture', unit: 1, onAttemptedBootId: 'test-boot-id', onAttemptedUptime: 100 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal),
        [cooldownPath]: JSON.stringify({ lastRestartAt: now }) });
    let monotonic = 0;
    let uptime = 100;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => uptime);
    await model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };

    const wallAfterJump = now + 3600000;
    monotonic = 60000;
    uptime = 160;
    runtime.nextMonotonic = 0;
    const completed = model.run({ topic: 'solax-tick' }, { now: wallAfterJump });
    await completed.result;
    const persisted = JSON.parse(config.files.get(cooldownPath));
    assert.equal(persisted.lastRestartAt, wallAfterJump - SOLAX_RESTART_LIMIT_MS + 540000);
    assert.equal(persisted.lastRestartUptime, uptime);
    assert.equal(persisted.remainingMs, 540000);
    assert.equal(runtime.restart.status, 'done');
    assertRestartJournalPhase(config, journalPath);

    monotonic = 0;
    uptime = 161;
    const restarted = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => uptime);
    await restarted.run({ topic: 'solax-tick' }, { now: wallAfterJump + 1000 }).result;
    const restored = restarted.context.get('solaxRuntime');
    assert.equal(restored.restartCooldownUntilMonotonic, 540000);
    assert.equal(solaxRestartCanStart(false, restored.lastRestartAt, wallAfterJump + 1000), false);
});

test('same-boot cooldown restoration does not subtract a partial uptime tick', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now,
        lastRestartBootId: 'test-boot-id', lastRestartUptime: 100, remainingMs: 120000 }) });
    const restarted = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork, () => 101);
    await restarted.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    assert.equal(restarted.context.get('solaxRuntime').restartCooldownUntilMonotonic - now, 120000);
});

test('cold restart preserves cooldown elapsed time when the wall clock jumps after journal cleanup', async () => {
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const config = memoryConfigFs({ [cooldownPath]: JSON.stringify({ lastRestartAt: now,
        lastRestartBootId: 'test-boot-id', lastRestartUptime: 100, remainingMs: 540000 }) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const wallAfterJump = now + 3600000;
    const restarted = loadSolax(historyDisk(), config.settings, timing, noNetwork, () => 101);
    await restarted.run({ topic: 'solax-tick' }, { now: wallAfterJump }).result;
    const runtime = restarted.context.get('solaxRuntime');
    assert.equal(runtime.restartCooldownUntilMonotonic, 540000);
    runtime.state = { ...state, online: true, at: wallAfterJump, runMode: 2, remoteMode: 0, targetW: 0 };
    runtime.client = { takeStats: emptyStats, exchange: assert.fail };
    runtime.solaxTarget = { host: 'fixture', unit: 1 };
    const blocked = restarted.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: wallAfterJump });
    await blocked.result;
    assert.equal(blocked.sent.at(-1).payload.restartRequestError,
        'Restart is limited to once every 10 minutes.');

    for (const [rebootUptime, remaining] of [[1, 600000], [100, 502000], [101, 501000], [102, 500000]]) {
        const rebooted = loadSolax(historyDisk(), config.settings, timing, noNetwork,
            () => rebootUptime, 'new-test-boot-id');
        await rebooted.run({ topic: 'solax-tick' }, { now: wallAfterJump }).result;
        assert.equal(rebooted.context.get('solaxRuntime').restartCooldownUntilMonotonic, remaining);
        assert.equal(rebooted.context.get('solaxRuntime').restartCooldownError, null);
    }
});

test('a second restart in one runtime persists its own System Off timestamp', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    const model = loadSolax(historyDisk(), config.settings);
    let runMode = 2;
    const runtime = { mode: 'On', state: { ...state, remoteMode: 0, targetW: 0 }, stateMonotonicAt: now,
        floorBlocked: false,
        solaxTarget: { host: 'fixture', unit: 1 }, nextMonotonic: 0, failures: 0,
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 6 && address === 0x1c) { runMode = value === 0 ? 0 : 2; return; }
            if (fc === 6 || fc === 16) return;
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    const tick = async (topic, at, payload) => {
        const call = model.run({ topic, payload }, { now: at });
        await call.result;
        return call;
    };
    await tick('solax-restart-ui', now, { confirmed: true });
    await tick('solax-tick', now + 10000);
    const completed = await tick('solax-tick', now + 20000);
    assert.equal(completed.sent.at(-1).payload.restart.status, 'done');
    assertRestartJournalPhase(config, journalPath);

    await tick('solax-tick', now + 600000);
    const expiredCheckpoint = runtime.restartCooldownCheckpoint;
    if (expiredCheckpoint) await expiredCheckpoint;
    const nextStart = await tick('solax-restart-ui', now + 600001, { confirmed: true });
    assert.equal(nextStart.sent.at(-1).payload.restart.status, 'running');
    assert.deepEqual(JSON.parse(config.files.get(journalPath)), { phase: 'off-sent', offSentAt: now + 600001,
        lastRestartAt: now + 600001, host: 'fixture', unit: 1 });
});

test('restart deadlines still attempt System On when inverter telemetry reads fail', async () => {
    const model = loadSolax();
    const writes = [];
    let failReads = false;
    const runtime = { mode: 'Off', state, stateMonotonicAt: now, nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 16) writes.push({ fc, address, release: pdu.readUInt16BE(6) === 0 });
        else if (fc === 6) writes.push({ fc, address, value });
        else if (failReads) throw Object.assign(Error('Read failed'), { code: 'EIO' });
        else if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
        else if (fc === 4 && address === 0x100) return Array(14).fill(0);
        else if (fc === 3) return Array(7).fill(0);
        else assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        if (fc === 6 && address === 0x1c && value === 0) failReads = true;
    } } };
    model.context.set('solaxRuntime', runtime);
    const tick = async offset => {
        const call = model.run({ topic: offset === 0 ? 'solax-restart-ui' : 'solax-tick',
            payload: offset === 0 ? { confirmed: true } : undefined }, { now: now + offset });
        await call.result;
    };
    await tick(0);
    await tick(30000);
    await tick(40000);
    assert.deepEqual(writes.slice(-2), [
        { fc: 6, address: 0x00, value: 2014 },
        { fc: 6, address: 0x1c, value: 1 }
    ], JSON.stringify(runtime.restart));
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.equal(runtime.restartRecoveryPending, true);
});

test('stopping the node during restart release prevents further inverter requests', async () => {
    const model = loadSolax();
    const requests = [];
    let completeRelease;
    const runtime = { mode: 'Off', state, stateMonotonicAt: now, nextMonotonic: 0,
        solaxTarget: { host: 'fixture', unit: 1 }, client: {
        takeStats: emptyStats,
        exchange(pdu) {
            requests.push(pdu[0]);
            if (pdu[0] !== 16) assert.fail(`Unexpected request after stop: ${pdu[0]}`);
            return new Promise(resolve => { completeRelease = () => resolve(pdu.slice(0, 5)); });
        },
        close() { completeRelease?.(); }
    } };
    model.context.set('solaxRuntime', runtime);
    const running = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [16]);
    loadLifecycle('77 SolaX inverter.stop.js', model.context, { now, modules: { flow: model.flow } })();
    await running.result;
    assert.equal(runtime.stopped, true);
    assert.deepEqual(requests, [16]);
});

test('stopping during the System Off exchange leaves a durable recovery journal and sends nothing else', async () => {
    const config = memoryConfigFs();
    const actions = [];
    let finishOff;
    const runtime = { mode: 'Off', state, stateMonotonicAt: now, nextMonotonic: 0,
        solaxTarget: { host: 'fixture', unit: 1 }, client: {
        takeStats: emptyStats,
        exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { actions.push('release'); return Promise.resolve(pdu.slice(0, 5)); }
            if (fc === 6 && address === 0x00) { actions.push('unlock'); return Promise.resolve(pdu.slice(0, 5)); }
            if (fc === 6 && address === 0x1c && value === 0) {
                actions.push('off');
                return new Promise(resolve => { finishOff = () => resolve(pdu.slice(0, 5)); });
            }
            actions.push(`unexpected:${fc}/${address}/${value}`);
            assert.fail(`Unexpected inverter request ${fc}/${address}/${value}`);
        },
        close() { finishOff?.(); }
    } };
    const model = loadSolax(historyDisk(), config.settings);
    model.context.set('solaxRuntime', runtime);
    const running = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(actions, ['release', 'unlock', 'off']);
    assert.deepEqual(JSON.parse(config.files.get('/data/home/nodered/grid-control-config/solax-restart.json')),
        { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 });
    loadLifecycle('77 SolaX inverter.stop.js', model.context, { now, modules: { flow: model.flow } })();
    await running.result;
    assert.equal(runtime.stopped, true);
    assert.deepEqual(actions, ['release', 'unlock', 'off']);
});

test('a journal fsync failure prevents the System Off write', async () => {
    const config = memoryConfigFs();
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const settings = { ...config.settings, fsyncSync(handle) {
        if (config.handles.get(handle)?.startsWith(`${journalPath}.tmp.`)) throw Error('simulated journal fsync failure');
        config.events.push(`fsync:${config.handles.get(handle)}`);
    } };
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, remoteMode: 0, targetW: 0 }, stateMonotonicAt: now,
        nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push({ fc, address, value: null }); return; }
            if (fc === 6) { writes.push({ fc, address, value }); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    const model = loadSolax(historyDisk(), settings);
    model.context.set('solaxRuntime', runtime);
    const call = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await call.result;
    assert.equal(writes.some(write => write.fc === 6 && write.address === 0x1c && write.value === 0), false);
    assert.ok(call.warnings.some(warning => warning.includes('simulated journal fsync failure')));
    assert.equal(runtime.restartControlPaused, false);
});

test('a directory fsync failure persists an off-not-sent terminal journal and prevents recovery', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs();
    let directorySyncs = 0;
    const settings = { ...config.settings, fsyncSync(handle) {
        const path = config.handles.get(handle);
        if (path === '/data/home/nodered/grid-control-config' && ++directorySyncs === 2) {
            throw Error('simulated directory fsync failure');
        }
        config.events.push(`fsync:${path}`);
    } };
    const model = loadSolax(historyDisk(), settings);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state }, stateMonotonicAt: now,
        solaxTarget: { host: 'fixture', unit: 1 },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            writes.push({ fc, address, value });
            if (fc === 16 || fc === 6 && address === 0) return;
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await request.result;
    assert.equal(writes.some(write => write.fc === 6 && write.address === 0x1c && write.value === 0), false);
    assertRestartJournalPhase(config, journalPath, 'off-not-sent');
    assert.equal(runtime.restartRecoveryPending, false);
    assert.match(request.sent.at(-1).payload.restart.message, /System Off was not sent/i);

    const restarted = loadSolax(historyDisk(), config.settings, solaxPerf, noNetwork);
    await restarted.run({ topic: 'solax-tick' }, { now: now + 1,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: '1' } }).result;
    const coldRuntime = restarted.context.get('solaxRuntime');
    assert.equal(coldRuntime.restart.status, 'failed');
    assert.equal(coldRuntime.restart.phase, 'complete');
    assert.match(coldRuntime.restart.message, /System Off was not sent/i);
    coldRuntime.client = { takeStats: emptyStats, exchange: assert.fail };
    const pageStatus = restarted.run({ topic: 'solax-tick' }, { now: now + 2 });
    await pageStatus.result;
    assert.deepEqual(writes.filter(write => write.fc === 6).map(write => write.value), [2014]);
});

test('an On-attempt journal failure sends no System On register write', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs({ [journalPath]: JSON.stringify({ phase: 'off-sent', offSentAt: now,
        lastRestartAt: now, host: 'fixture', unit: 1 }) });
    const rename = config.settings.renameSync;
    config.settings.renameSync = (from, to) => {
        if (to === journalPath && config.files.get(from)?.includes('"phase":"on-attempted"')) {
            throw Error('simulated On-attempt journal failure');
        }
        return rename(from, to);
    };
    const writes = [];
    const model = loadSolax(historyDisk(), config.settings);
    const runtime = { mode: 'Off', state: { ...state, remoteMode: 0, targetW: 0 }, solaxTarget: { host: 'fixture', unit: 1 },
        restartJournal: { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 },
        restartRecoveryPending: true, restartControlPaused: true, restartControlPauseSequence: 0, telemetrySequence: 0,
        restart: { status: 'running', phase: 'system-on', step: 'turn system on', command: 'on', attempts: 0,
            startedAt: 0, deadlineAt: null, failure: null },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 6) { writes.push({ address, value }); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 0, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    const call = model.run({ topic: 'solax-tick' }, { now });
    await call.result;
    assert.deepEqual(writes, []);
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message,
        /could not persist System On attempt; no System On write was sent; check the inverter and turn it On locally if it is Off/i);
    assert.ok(call.warnings.some(warning => warning.includes('simulated On-attempt journal failure')));
});

test('a failed ancestor directory sync blocks System On and preserves recovery guidance', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let homeSyncs = 0;
    const settings = { ...config.settings, fsyncSync(handle) {
        const path = config.handles.get(handle);
        if (path === '/data/home' && ++homeSyncs === 2)
            throw Error('simulated ancestor sync failure');
        config.events.push(`fsync:${path}`);
    } };
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    let runMode = 3;
    const writes = [];
    const model = loadSolax(historyDisk(), settings, timing);
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: 0,
        solaxTarget: { host: 'fixture', unit: 1 }, lastRestartAt: now, restartJournal: journal,
        restart: { status: 'running', phase: 'system-off', step: 'turn system off', command: 'off',
            attempts: 1, startedAt: 0, deadlineAt: null, retryDeadlineAt: 30000, failure: null },
        nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 16) { writes.push('release'); return; }
            if (fc === 6) {
                writes.push(`${address}:${value}`);
                if (address === 0x1c && value === 1) runMode = 2;
                return;
            }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
        } } };
    model.context.set('solaxRuntime', runtime);

    await model.run({ topic: 'solax-tick' }, { now }).result;
    assert.equal(runtime.restart.phase, 'wait-delay');
    assert.equal(writes.includes('28:0'), false);
    monotonic = 40000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 40000 }).result;
    assert.equal(runtime.restart.phase, 'system-on');
    monotonic = 50000;
    runtime.nextMonotonic = 0;
    await model.run({ topic: 'solax-tick' }, { now: now + 50000 }).result;
    assert.equal(runtime.restart.phase, 'system-on');
    assert.equal(runtime.restart.status, 'failed');
    assert.match(runtime.restart.message, /could not persist System On attempt; no System On write was sent/i);
    assert.equal(homeSyncs, 3, 'the failed System On attempt is checkpointed after storage recovers');
    assert.equal(writes.includes('28:0'), false);
    assert.equal(writes.includes('28:1'), false);
});

test('startup recovery sends no System On until the attempt marker directory sync succeeds', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const cooldownPath = '/data/home/nodered/grid-control-config/solax-restart-cooldown.json';
    const directory = '/data/home/nodered/grid-control-config';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal),
        [cooldownPath]: JSON.stringify({ lastRestartAt: now, lastRestartBootId: 'test-boot-id',
            lastRestartUptime: 100, remainingMs: 300000 }) });
    const delayed = delayPathFsync(config, directory, 0);
    let monotonic = 0;
    let runMode = 0;
    const timing = { performance: { now: () => monotonic } };
    const writes = [];
    const model = loadSolax(historyDisk(), delayed.settings, timing, noNetwork);
    const tick = at => model.run({ topic: 'solax-tick' }, { now: now + at,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } });
    const client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) {
            writes.push({ address, value });
            if (address === 0x1c && value === 1) runMode = 2;
            return;
        }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    }, close() {} };
    await model.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const runtime = model.context.get('solaxRuntime');
    runtime.client = client;
    monotonic = 5000;
    await tick(5000).result;
    monotonic = 10000;
    await tick(10000).result;
    assert.deepEqual(writes, [], 'startup recovery must wait for a poll due after the 10-second delay');
    monotonic = runtime.nextMonotonic + 1;
    const attempt = tick(monotonic);
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));

    assert.equal(delayed.waiting, true);
    assert.deepEqual(writes, [], 'recovery must not unlock before the attempt marker is directory-synced');
    delayed.reject(Object.assign(Error('attempt marker directory sync failed'), { code: 'EIO' }));
    await attempt.result;
    assert.equal(writes.some(write => write.address === 0x1c), false);
    assert.equal(runtime.restartRecoveryPending, true);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'off-sent');

    monotonic = 0;
    const replacement = loadSolax(historyDisk(), delayed.settings, timing, noNetwork);
    await replacement.run({ topic: 'solax-tick' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const replacementRuntime = replacement.context.get('solaxRuntime');
    replacementRuntime.nextMonotonic = 0;
    const recoveredWrites = [];
    replacementRuntime.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
        if (fc === 6) {
            recoveredWrites.push({ fc, address, value });
            if (address === 0x1c && value === 1) runMode = 2;
            return;
        }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: runMode, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}/${value}`);
    } };
    monotonic = 10000;
    await replacement.run({ topic: 'solax-tick' }, { now: now + 10000 }).result;
    assert.deepEqual(recoveredWrites, [{ fc: 6, address: 0x00, value: 2014 }, { fc: 6, address: 0x1c, value: 1 }]);
    monotonic = 11000;
    replacementRuntime.nextMonotonic = 0;
    await replacement.run({ topic: 'solax-tick' }, { now: now + 11000 }).result;
    assert.equal(replacementRuntime.restart.status, 'failed');
    assert.match(replacementRuntime.restart.message, /failed at persist System On attempt/i);
    assert.equal(replacementRuntime.restartRecoveryPending, false);
    const journalResult = JSON.parse(config.files.get(journalPath)).result;
    assert.equal(journalResult.status, 'failed');
    assert.match(journalResult.message, /persist System On attempt journal/);
    assert.deepEqual(recoveredWrites, [{ fc: 6, address: 0x00, value: 2014 }, { fc: 6, address: 0x1c, value: 1 }]);
});

test('a communication failure during restart verification does not send an uncoordinated lease release', async () => {
    const timing = { performance: { now: () => 180000 } };
    const model = loadSolax(historyDisk(), {}, timing);
    const writes = [];
    const runtime = { mode: 'On', state: { ...state, remoteMode: 1, targetW: -250 },
        leaseUntil: now + 30000, leaseUntilMonotonic: 210000,
        nextMonotonic: 0, failures: 0, restart: { status: 'running', phase: 'wait-on', step: 'verify inverter on',
            command: null, attempts: 0, deadlineAt: 180000, failure: null },
        solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, async exchange(pdu) {
            if ([6, 16].includes(pdu[0])) writes.push(pdu[0]);
            throw Object.assign(Error('inverter poll failed'), { code: 'EIO' });
        } } };
    model.context.set('solaxRuntime', runtime);

    await model.run({ topic: 'solax-tick' }, { now }).result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restartControlPaused, true);
    assert.deepEqual(writes, []);
});

test('restart journal acknowledgement rejects wall-clock-fresh but monotonic-stale telemetry', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    let monotonic = 40000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing);
    const runtime = { mode: 'Off', state: { ...state, online: true, at: now, runMode: 2 }, stateMonotonicAt: 0,
        restartJournalBlocked: true, restartJournalTargetMismatch: false, restartRecoveryPending: true,
        restartControlPaused: true, restart: { status: 'failed', phase: 'journal-error', step: 'read restart journal',
            command: null }, solaxTarget: { host: 'fixture', unit: 1 },
        client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    const acknowledgement = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now: now + 10000 });
    await acknowledgement.result;
    assert.equal(acknowledgement.sent.at(-1).payload.restartRequestError,
        'Fresh telemetry confirming the inverter is On is required.');
    assert.equal(config.files.get(journalPath), '{not json');
    assert.equal(runtime.restartRecoveryPending, true);
});

test('restart journal acknowledgement rechecks freshness after cooldown persistence before unlink', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    const delayed = delayPathFsync(config, directory, 0);
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2 }, stateMonotonicAt: 0,
        restartJournalBlocked: true, restartJournalTargetMismatch: false, restartRecoveryPending: true,
        restartControlPaused: true, restart: { status: 'failed', phase: 'journal-error', step: 'read restart journal' },
        solaxTarget: { host: 'fixture', unit: 1 }, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    const acknowledgement = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    monotonic = 30001;
    delayed.release();
    await acknowledgement.result;

    assert.equal(acknowledgement.sent.at(-1).payload.restartRequestError,
        'Fresh telemetry confirming the inverter is On expired before the restart journal was cleared.');
    assert.equal(runtime.restartJournalBlocked, true);
    assert.equal(runtime.restartControlPaused, true);
    assert.equal(config.files.get(journalPath), '{not json');

    const restarted = loadSolax(historyDisk(), config.settings, timing);
    await restarted.run({ topic: 'solax-tick' }, { now }).result;
    const restartedRuntime = restarted.context.get('solaxRuntime');
    assert.equal(restartedRuntime.restartJournalBlocked, true);
    assert.equal(restartedRuntime.restartControlPaused, true);
});

test('restart acknowledgement rechecks freshness after terminal-marker persistence', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs({ [journalPath]: '{not json' });
    const delayed = delayPathFsync(config, directory, 1);
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), delayed.settings, timing);
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2 }, stateMonotonicAt: 0,
        restartJournalBlocked: true, restartJournalTargetMismatch: false, restartRecoveryPending: true,
        restartControlPaused: true, restart: { status: 'failed', phase: 'journal-error', step: 'read restart journal' },
        solaxTarget: { host: 'fixture', unit: 1 }, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    const acknowledgement = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-confirmed');
    monotonic = 30001;
    delayed.release();
    await acknowledgement.result;

    assert.equal(acknowledgement.sent.at(-1).payload.restartRequestError, null);
    assert.equal(runtime.restartJournalBlocked, false);
    assert.equal(runtime.restartControlPaused, true);
    assert.match(runtime.restart.message, /acknowledgement was saved and control remains paused/i);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'on-confirmed');

    const replacement = loadSolax(historyDisk(), delayed.settings, timing, noNetwork);
    await replacement.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture' } }).result;
    const restarted = replacement.context.get('solaxRuntime');
    assert.equal(restarted.restartControlPaused, true);
    const writes = [];
    restarted.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 6 || pdu[0] === 16) writes.push(pdu[0]);
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (pdu[0] === 4 && pdu.readUInt16BE(1) === 0x100) return Array(14).fill(0);
        if (pdu[0] === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
    } };
    restarted.nextMonotonic = 0;
    monotonic = 32000;
    await replacement.run({ topic: 'solax-tick' }, { now: now + 32000 }).result;
    assert.equal(restarted.restartControlPaused, false);
    assert.deepEqual(writes, []);
});

test('stopping during telemetry polling prevents subsequent register reads', async () => {
    const model = loadSolax();
    const requests = [];
    let finishRead;
    const runtime = { mode: 'Off', state: {}, nextMonotonic: 0, client: {
        takeStats: emptyStats,
        exchange(pdu) {
            requests.push(`${pdu[0]}/${pdu.readUInt16BE(1)}`);
            return new Promise(resolve => { finishRead = () => resolve(Array(38).fill(0)); });
        },
        close() { finishRead?.(); }
    } };
    model.context.set('solaxRuntime', runtime);
    const running = model.run({ topic: 'solax-tick' }, { now });
    assert.deepEqual(requests, ['4/0']);
    loadLifecycle('77 SolaX inverter.stop.js', model.context, { now, modules: { flow: model.flow } })();
    await running.result;
    assert.deepEqual(requests, ['4/0']);
});

test('stopping during restart journal fsync prevents the subsequent System Off write', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const config = memoryConfigFs();
    const delayed = delayPathFsync(config, directory, 0);
    const model = loadSolax(historyDisk(), delayed.settings);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true }, stateMonotonicAt: now,
        nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 },
        restart: { status: 'running', phase: 'system-off', step: 'turn system off', command: 'off',
            attempts: 0, startedAt: 0, deadlineAt: null, failure: null },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1), value = pdu.readUInt16BE(3);
            if (fc === 6) { writes.push({ address, value }); return; }
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        }, close() {} } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-tick' }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context, { now, modules: { flow: model.flow } });
    const stopped = stop();
    delayed.reject(Object.assign(Error('directory sync failed while stopping'), { code: 'EIO' }));
    await Promise.all([poll.result, stopped]);

    assert.equal(writes.some(write => write.address === 0x1c && write.value === 0), false);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'off-not-sent');
    assert.equal(runtime.restartRecoveryPending, false);
});

test('stopping during the System On attempt journal fsync prevents the subsequent On write', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const delayed = delayPathFsync(config, directory, 0);
    const model = loadSolax(historyDisk(), delayed.settings);
    const writes = [];
    const runtime = { mode: 'Off', state: { ...state, online: true }, stateMonotonicAt: now,
        nextMonotonic: 0, failures: 0, lastRestartAt: now, restartJournal: journal, restartRecoveryPending: true,
        solaxTarget: { host: 'fixture', unit: 1 },
        restart: { status: 'running', phase: 'system-on', step: 'turn system on', command: 'on',
            attempts: 0, startedAt: 0, deadlineAt: null, failure: null },
        client: { takeStats: emptyStats, async exchange(pdu) {
            if (pdu[0] === 6 && pdu.readUInt16BE(1) === 0x1c) writes.push(pdu.readUInt16BE(3));
        }, close() {} } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-tick' }, { now });
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(delayed.waiting, true);
    loadLifecycle('77 SolaX inverter.stop.js', model.context, { now, modules: { flow: model.flow } })();
    delayed.release();
    await poll.result;

    assert.deepEqual(writes, []);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'off-sent');
    assert.equal(runtime.restartRecoveryPending, true);
});

test('shutdown waits for a durable marker of a failed System On write', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const directory = '/data/home/nodered/grid-control-config';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    const delayed = delayPathFsync(config, directory, 1);
    const model = loadSolax(historyDisk(), delayed.settings);
    let requestOn;
    let failOn;
    let attempts = 0;
    const onRequested = new Promise(resolve => { requestOn = resolve; });
    const onPending = new Promise((_, reject) => { failOn = reject; });
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2 }, stateMonotonicAt: now,
        nextMonotonic: 0, failures: 0, lastRestartAt: now, restartJournal: journal, restartRecoveryPending: true,
        solaxTarget: { host: 'fixture', unit: 1 },
        restart: { status: 'running', phase: 'system-on', step: 'turn system on', command: 'on',
            attempts: 0, startedAt: 0, deadlineAt: null, failure: null },
        client: { takeStats: emptyStats, exchange(pdu) {
            if (pdu[0] === 6 && pdu.readUInt16BE(1) === 0x1c && pdu.readUInt16BE(3) === 1) {
                attempts++;
                requestOn();
                return onPending;
            }
            assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
        }, close() {} } };
    model.context.set('solaxRuntime', runtime);

    const poll = model.run({ topic: 'solax-tick' }, { now });
    await onRequested;
    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
        { now, modules: { flow: model.flow } });
    let stopFinished = false;
    const stopped = stop().then(() => { stopFinished = true; });
    failOn(Object.assign(Error('System On acknowledgement lost during shutdown'), { code: 'EIO' }));
    for (let i = 0; i < 20 && !delayed.waiting; i++) await new Promise(resolve => setImmediate(resolve));
    if (!delayed.waiting) {
        await Promise.all([poll.result, stopped]);
        assert.fail(JSON.stringify({ restart: runtime.restart, journal: JSON.parse(config.files.get(journalPath)),
            fsyncs: config.events.filter(event => event.startsWith('fsync:')) }));
    }
    assert.equal(stopFinished, false);
    delayed.release();
    await Promise.all([poll.result, stopped]);

    const saved = JSON.parse(config.files.get(journalPath));
    assert.equal(saved.phase, 'on-attempted');
    assert.equal(saved.outcome.failure.error, 'EIO');
    assert.equal(attempts, 1);
    assert.equal(stopFinished, true);
});

test('shutdown after the first failed System On write preserves failure for cold verification', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let monotonic = 0;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    const runtime = { mode: 'Off', state: { ...state, online: true, runMode: 2 }, stateMonotonicAt: now,
        nextMonotonic: 0, failures: 0, lastRestartAt: now, restartJournal: journal, restartRecoveryPending: true,
        solaxTarget: { host: 'fixture', unit: 1 },
        restart: { status: 'running', phase: 'system-on', step: 'turn system on', command: 'on',
            attempts: 0, startedAt: 0, deadlineAt: null, failure: null },
        client: { takeStats: emptyStats, exchange(pdu) {
            if (pdu[0] === 6 && pdu.readUInt16BE(1) === 0x1c && pdu.readUInt16BE(3) === 1) {
                const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
                    { now, modules: { flow: model.flow } });
                runtime.stopWork = stop();
                return Promise.reject(Object.assign(Error('first System On acknowledgement lost'), { code: 'EIO' }));
            }
            assert.fail(`Unexpected SolaX request ${pdu[0]}/${pdu.readUInt16BE(1)}`);
        }, close() {} } };
    model.context.set('solaxRuntime', runtime);

    await model.run({ topic: 'solax-tick' }, { now }).result;
    await runtime.stopWork;
    assert.equal(JSON.parse(config.files.get(journalPath)).outcome.failure.error, 'EIO');
    assert.equal(runtime.restart.phase, 'wait-on');
    assert.equal(runtime.restart.failure.step, 'turn system on');

    const replacement = loadSolax(historyDisk(), config.settings, timing, noNetwork);
    await replacement.run({ topic: 'solax-history' }, { now: now + 1000,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const restarted = replacement.context.get('solaxRuntime');
    let onWrites = 0;
    restarted.client = { takeStats: emptyStats, async exchange(pdu) {
        const fc = pdu[0], address = pdu.readUInt16BE(1);
        if (fc === 6 || fc === 16) { onWrites++; return; }
        if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
        if (fc === 4 && address === 0x100) return Array(14).fill(0);
        if (fc === 3) return Array(7).fill(0);
        assert.fail(`Unexpected SolaX request ${fc}/${address}`);
    } };
    monotonic = 1000;
    restarted.nextMonotonic = 0;
    await replacement.run({ topic: 'solax-tick' }, { now: now + 1000 }).result;
    assert.equal(restarted.restart.status, 'failed');
    assert.match(restarted.restart.message, /failed at turn system on/i);
    assert.equal(onWrites, 0, 'cold recovery verifies the durable attempt rather than replaying System On');
});

test('SolaX shutdown waits for pending history persistence', async () => {
    const model = loadSolax();
    let releaseHistory;
    const runtime = { historyWrite: new Promise(resolve => { releaseHistory = resolve; }), client: { close() {} } };
    model.context.set('solaxRuntime', runtime);
    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
        { now, modules: { flow: model.flow } });
    let stopFinished = false;
    const stopped = stop().then(() => { stopFinished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopFinished, false);
    releaseHistory();
    await stopped;
    assert.equal(stopFinished, true);
    assert.equal(model.context.get('solaxRuntime'), undefined);
});

test('a replacement node waits for stopped persistence before reading the recovery journal', async () => {
    const journalPath = '/data/home/nodered/grid-control-config/solax-restart.json';
    const journal = { phase: 'off-sent', offSentAt: now, lastRestartAt: now, host: 'fixture', unit: 1 };
    const config = memoryConfigFs({ [journalPath]: JSON.stringify(journal) });
    let release;
    let waiting = false;
    const settings = { ...config.settings, fsyncSync(handle) {
        const path = config.handles.get(handle);
        if (!waiting && path?.startsWith(`${journalPath}.tmp.`)) {
            waiting = true;
            return new Promise(resolve => {
                release = () => {
                    config.settings.fsyncSync(handle);
                    waiting = false;
                    resolve();
                };
            });
        }
        return config.settings.fsyncSync(handle);
    } };
    const model = loadSolax(historyDisk(), settings, solaxPerf, noNetwork);
    const runtime = { mode: 'Off', state: { ...state, online: true }, stateMonotonicAt: now,
        nextMonotonic: now + 60000, failures: 0, lastRestartAt: now,
        solaxTarget: { host: 'fixture', unit: 1 },
        restartJournal: journal, restartRecoveryPending: true, restartControlPaused: true,
        restart: { status: 'running', phase: 'recovery-unlock', step: 'recover System On',
            command: 'recovery-unlock', attempts: 0, startedAt: now, deadlineAt: null, failure: null },
        client: { takeStats: emptyStats, exchange: assert.fail, close() {} } };
    model.context.set('solaxRuntime', runtime);

    const oldPoll = model.run({ topic: 'solax-tick' }, { now });
    for (let i = 0; i < 20 && !waiting; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(waiting, true);
    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
        { now, modules: { flow: model.flow } });
    let stopFinished = false;
    const stopped = stop().then(() => { stopFinished = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopFinished, false);

    let pollFinished = false;
    const pollResult = oldPoll.result.then(() => { pollFinished = true; });
    for (let i = 0; i < 10 && (!pollFinished || !stopFinished); i++) {
        const releaseSync = release;
        release = undefined;
        releaseSync?.();
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(pollFinished, true);
    assert.equal(stopFinished, true);
    await Promise.all([pollResult, stopped]);
    assert.equal(JSON.parse(config.files.get(journalPath)).phase, 'off-sent');

    const replacementModel = loadSolax(historyDisk(), settings, solaxPerf, noNetwork);
    await replacementModel.run({ topic: 'solax-history' }, { now,
        env: { VICTRON_SOLAX_HOST: 'fixture', VICTRON_SOLAX_UNIT: 1 } }).result;
    const restarted = replacementModel.context.get('solaxRuntime');
    assert.equal(restarted.restartJournal.phase, 'off-sent');
    assert.equal(restarted.restart.phase, 'recovery-delay');
    assert.equal(restarted.restartRecoveryPending, true);
});

test('an old SolaX stop hook does not clear replacement runtime status', async () => {
    const model = loadSolax();
    let releaseHistory;
    const oldRuntime = { historyWrite: new Promise(resolve => { releaseHistory = resolve; }), client: { close() {} } };
    const replacementRuntime = { mode: 'On', client: { close() {} } };
    const replacementStatus = { mode: 'On', online: true };
    model.context.set('solaxRuntime', oldRuntime);
    model.flow.set('solaxStatus', { mode: 'Off', online: false });
    const stop = loadLifecycle('77 SolaX inverter.stop.js', model.context,
        { now, modules: { flow: model.flow } });
    const stopped = stop();
    model.context.set('solaxRuntime', replacementRuntime);
    model.flow.set('solaxStatus', replacementStatus);
    releaseHistory();
    await stopped;
    assert.equal(model.context.get('solaxRuntime'), replacementRuntime);
    assert.equal(model.flow.get('solaxStatus'), replacementStatus);
});

test('node refuses to restart while SolaX push control is active', async () => {
    const model = loadSolax();
    const runtime = { mode: 'On', state: { ...state, remoteMode: 1, targetW: -250 },
        leaseUntil: now + 30000, leaseUntilMonotonic: now + 30000,
        solaxTarget: { host: 'fixture', unit: 1 }, lastCommand: { watts: -250, at: now }, client: {
            takeStats: emptyStats, exchange: assert.fail
        } };
    model.context.set('solaxRuntime', runtime);
    const call = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now });
    await call.result;
    assert.equal(call.sent.at(-1).payload.restart.status, 'idle');
    assert.equal(call.sent.at(-1).payload.restart.message, 'Stop active SolaX push control before restarting.');
});

test('restart push interlock uses monotonic lease state after a forward wall-clock jump', async () => {
    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), {}, timing);
    const runtime = { mode: 'On', state: { ...state, remoteMode: 1, targetW: -250 },
        stateMonotonicAt: monotonic, leaseUntil: now + 30000, leaseUntilMonotonic: monotonic + 30000,
        solaxTarget: { host: 'fixture', unit: 1 },
        lastCommand: { watts: -250, at: now }, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);

    const request = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: now + 3600000 });
    await request.result;
    assert.equal(runtime.restart, undefined);
    assert.equal(request.sent.at(-1).payload.restartRequestError, 'Stop active SolaX push control before restarting.');
});

test('legacy push leases migrate to a bounded monotonic deadline independent of wall time', async () => {
    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const config = memoryConfigFs();
    const model = loadSolax(historyDisk(), config.settings, timing);
    const runtime = { mode: 'On', state: { ...state, online: true, runMode: 2, remoteMode: 0, targetW: 0 },
        stateMonotonicAt: monotonic, leaseUntil: now + 30000,
        solaxTarget: { host: 'fixture', unit: 1 },
        lastCommand: { watts: -250, at: now }, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);
    const wallNow = now + 3600000;
    const request = async at => {
        monotonic = at;
        runtime.stateMonotonicAt = at;
        const call = model.run({ topic: 'solax-restart-ui', payload: { confirmed: true } }, { now: wallNow });
        await call.result;
        return call;
    };

    const initial = await request(1000);
    assert.equal(runtime.leaseUntilMonotonic, 31000);
    assert.equal(runtime.restartRequestError, 'Stop active SolaX push control before restarting.');
    const beforeExpiry = await request(30999);
    assert.equal(runtime.restartRequestError, 'Stop active SolaX push control before restarting.');
    const expired = await request(31000);
    assert.ok(runtime.restart);
    assert.equal(runtime.restartRequestError, null);
    assert.ok(expired.sent.length > 0);
});

test('later confirmed On telemetry clears manual guidance but preserves the failed restart outcome', async () => {
    const model = loadSolax();
    const runtime = { mode: 'Off', state: {}, nextMonotonic: 0, failures: 0,
        solaxTarget: { host: 'fixture', unit: 1 }, restartControlPaused: true,
        restartControlPauseSequence: 0, restart: { status: 'failed', phase: 'system-on', step: 'turn system on',
            command: null, message: 'System On was not acknowledged or confirmed; check the inverter and turn it On locally if it is Off' },
        client: { takeStats: emptyStats, async exchange(pdu) {
            const fc = pdu[0], address = pdu.readUInt16BE(1);
            if (fc === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (fc === 4 && address === 0x100) return Array(14).fill(0);
            if (fc === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${fc}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    const confirmed = model.run({ topic: 'solax-tick' }, { now });
    await confirmed.result;
    assert.equal(runtime.restart.status, 'failed');
    assert.equal(runtime.restart.message, 'System On confirmed; restart failure remains recorded');
    assert.equal(runtime.restartControlPaused, false);
    assert.equal(confirmed.sent.at(-1).payload.restart.message, 'System On confirmed; restart failure remains recorded');
});

test('history writes an Oslo-dated JSONL sample and prunes only files older than 31 calendar days', async () => {
    const at = Date.parse('2026-03-31T22:30:00Z');
    const date = '2026-04-01';
    const folder = '/history';
    const file = `${folder}/${date}.jsonl`;
    const removed = [];
    let text = '';
    let scans = 0;
    const disk = {
        mkdir: async () => {},
        appendFile: async (path, line) => { assert.equal(path, file); text += line; },
        readFile: async path => { assert.equal(path, file); return text; },
        readdir: async () => {
            scans++;
            return ['2026-03-01.jsonl', '2026-03-02.jsonl', '2026-02-30.jsonl', 'README'].map(name =>
                ({ name, isFile: () => true }));
        },
        unlink: async path => { removed.push(path); }
    };
    const sample = solaxHistorySample(at, { ...state, gridV: 230, gridA: 1.2, inverterW: 42, batteryA: -1,
        batteryW: -379, remoteMode: 1, targetW: -250, realW: -200, mode: 'On', stale: false },
    grid, { watts: 0, reason: 'inside deadband' });
    assert.deepEqual(sample, { at, online: true, stale: false, mode: 'On', reason: 'inside deadband', deliveredW: 42,
        gridV: 230, gridA: 1.2, hz: null, inverterW: 42, batteryV: 378.7, batteryA: -1, batteryW: -379,
        soc: 77, useMode: 0, runMode: 2, remoteMode: 1, finish: null, targetW: -250, realW: -200,
        tierW: null, vicBatW: null, vicState: 'n/a', winner: null,
        candidates: { tier: null, shaving: null, charge: null, budget: null },
        decisionW: 0, previewW: null, measuredW: 3300, budgetW: 2000 });
    assert.equal(solaxHistoryDay(at - 3600000), '2026-03-31');
    const writtenDay = await solaxAppendHistory(disk, folder, sample);
    assert.equal(writtenDay, date);
    await solaxAppendHistory(disk, folder, sample, writtenDay);
    assert.deepEqual(removed, [`${folder}/2026-03-01.jsonl`]);
    assert.equal(scans, 1);
    assert.deepEqual(await solaxReadHistory(disk, folder, date, assert.fail), [sample, sample]);
});

test('history derives delivered power for legacy samples without replacing zero or new values', async () => {
    const day = '2026-04-01';
    const at = Date.parse('2026-04-01T10:00:00Z');
    const points = await solaxReadHistory({ readFile: async () => [
        JSON.stringify({ at, inverterW: 500 }),
        JSON.stringify({ at: at + 60000, inverterW: 0 }),
        JSON.stringify({ at: at + 120000, inverterW: 450, deliveredW: 444 })
    ].join('\n') }, '/history', day, assert.fail);
    assert.deepEqual(points.map(point => point.deliveredW), [500, 0, 444]);
});

test('restarting in On requires both resume thresholds before pushing', async () => {
    const model = loadSolax(undefined, { readFileSync: path => path.endsWith('solax-control.json')
        ? '{"mode":"On"}' : missingSyncFile() });
    await model.run({ topic: 'solax-tick' }, { now }).result;
    const runtime = model.context.get('solaxRuntime');
    let battery;
    const targets = [];
    runtime.client = { takeStats: emptyStats, async exchange(pdu) {
        if (pdu[0] === 16) targets.push((pdu.readUInt16BE(12) << 16) | pdu.readUInt16BE(10));
        else return fixtureReply(pdu, battery);
    } };
    for (const [i, soc, volts] of [[0, 61, 3710], [1, 63, 3710], [2, 62, 3721], [3, 63, 3721]]) {
        battery = { soc, volts };
        const at = now + i * 10000;
        model.flow.set('solaxGrid', { ...grid, at });
        await model.run({ topic: 'solax-tick' }, { now: at }).result;
    }
    assert.deepEqual(targets, [0, 0, 0, -250]);
});

test('disabling mode stops an active lease even when saving the setting fails', async () => {
    for (const [mode, failedOperation] of [['Test', 'writeFileSync'], ['Off', 'renameSync']]) {
        const settings = { mkdirSync() {}, writeFileSync() {}, renameSync() {} };
        settings[failedOperation] = () => { throw Error('Read-only disk'); };
        const model = loadSolax(undefined, settings);
        const writes = [];
        const runtime = { mode: 'On', state, nextMonotonic: now + 10000, leaseUntil: now + 30000,
            leaseUntilMonotonic: now + 30000,
            client: { takeStats: emptyStats, async exchange(pdu) { writes.push(pdu.subarray(6)); } } };
        model.context.set('solaxRuntime', runtime);
        const call = model.run({ topic: 'solax-ui', payload: { mode } }, { now });
        await call.result;
        assert.equal(runtime.mode, mode);
        assert.match(call.warnings[0], /could not save the setting for restart/);
        assert.deepEqual(writes, [Buffer.alloc(26)]);
    }
});

test('a lost idle-hold acknowledgement permits release retries only within the possible lease', async () => {
    for (const [reconnectDelay, expected] of [[20000, [1, 0, 0]], [30000, [1, 0]]]) {
        const model = loadSolax();
        const writes = [];
        let connected = false;
        const runtime = { mode: 'On', state, nextMonotonic: 0, failures: 0, client: { takeStats: emptyStats, async exchange(pdu) {
            if (pdu[0] === 16) {
                writes.push(pdu.readUInt16BE(6));
                if (!connected) throw Error('Lost acknowledgement');
            } else return fixtureReply(pdu);
        } } };
        model.context.set('solaxRuntime', runtime);
        await model.run({ topic: 'solax-tick' }, { now }).result;
        assert.deepEqual(writes, [1, 0]);
        runtime.mode = 'Off';
        connected = true;
        await model.run({ topic: 'solax-tick' }, { now: now + reconnectDelay }).result;
        assert.deepEqual(writes, expected);
    }
});

test('history never invents a target on an On transition before the control poll', async () => {
    const samples = [];
    const disk = { ...historyDisk(), appendFile: async (_, line) => samples.push(JSON.parse(line)) };
    const model = loadSolax(disk, { mkdirSync() {}, writeFileSync() {}, renameSync() {} });
    const runtime = { mode: 'Test', floorBlocked: true, state: { ...state, soc: 61, batteryV: 371 },
        stateMonotonicAt: now,
        nextMonotonic: now + 10000, client: { takeStats: emptyStats, exchange: assert.fail } };
    model.context.set('solaxRuntime', runtime);
    model.flow.set('solaxGrid', grid);
    await model.run({ topic: 'solax-ui', payload: { mode: 'On', confirmed: true } }, { now }).result;
    await runtime.historyWrite;
    assert.equal(samples[0].decisionW, null);
    assert.equal(samples[0].reason, 'awaiting control poll');
});

test('history records no hypothetical GX command while restart control is paused', async () => {
    const samples = [];
    const disk = { ...historyDisk(), appendFile: async (_, line) => samples.push(JSON.parse(line)) };
    const model = loadSolax(disk);
    const runtime = { mode: 'On', floorBlocked: false, restartJournalBlocked: true, restartControlPaused: true,
        restartControlPauseSequence: 0, telemetrySequence: 0, nextMonotonic: 0, failures: 0,
        client: { takeStats: emptyStats, async exchange(pdu) {
            const address = pdu.readUInt16BE(1);
            if (pdu[0] === 4 && address === 0) return Object.assign(Array(38).fill(0), { 9: 2, 20: 3787, 28: 77 });
            if (pdu[0] === 4 && address === 0x100) return Array(14).fill(0);
            if (pdu[0] === 3) return Array(7).fill(0);
            assert.fail(`Unexpected SolaX request ${pdu[0]}/${address}`);
        } } };
    model.context.set('solaxRuntime', runtime);
    model.flow.set('solaxGrid', { ...grid, at: now, obsAt: now, measuredW: 3300, budgetW: 2000 });

    await model.run({ topic: 'solax-tick' }, { now }).result;
    await runtime.historyWrite;
    assert.equal(runtime.restartHypotheticalDecision.watts, -250);
    assert.equal(samples[0].decisionW, null);
    assert.equal(samples[0].reason, 'restart control paused');
});

test('history requests reply to the requester without polling and reject unsafe dates', async () => {
    const at = Date.parse('2026-04-01T10:00:00Z');
    const reads = [];
    const model = loadSolax({ readFile: async file => {
        reads.push(file);
        if (file.endsWith('2026-04-01.jsonl')) return `{"at":${at},"batteryW":-150}\nbad json\n`;
        throw Object.assign(Error('Missing'), { code: 'ENOENT' });
    } });
    model.context.set('solaxRuntime', { client: { exchange: assert.fail } });
    async function read(date) {
        const call = model.run({ topic: 'solax-history', socketid: 'requester', payload: { date, requestId: 7 } }, { now: at });
        await call.result;
        const [response] = call.sent;
        assert.equal(response.topic, 'solax-history-result');
        assert.equal(response.socketid, 'requester');
        assert.equal(response.payload.requestId, 7);
        return { payload: response.payload, warnings: call.warnings };
    }
    assert.deepEqual(await read(undefined), {
        payload: { date: '2026-04-01', today: '2026-04-01', requestId: 7, points: [{ at, batteryW: -150, deliveredW: 150 }] },
        warnings: ['SolaX history: skipped 1 invalid sample(s) for 2026-04-01']
    });
    assert.deepEqual((await read('2026-03-31')).payload.points, []);
    assert.equal((await read('../secrets')).payload.error, 'Could not read SolaX history.');
    assert.equal((await read('2026-02-30')).payload.error, 'Could not read SolaX history.');
    assert.equal(reads.length, 2);
    assert.match(reads[0], /\/solax-history\/2026-04-01\.jsonl$/);
});

test('dashboard navigates calendar days, ignores superseded replies and preserves live status', () => {
    let onMessage;
    let confirmResult = false;
    const confirms = [];
    const sent = [];
    const scope = { send: msg => sent.push(msg), $watch: (_, handler) => { onMessage = handler; } };
    const page = readSource('78 SolaX inverter page.html');
    vm.runInNewContext(page.match(/<script>([\s\S]*?)<\/script>/)[1], { scope,
        window: { confirm: message => { confirms.push(message); return confirmResult; } } });
    assert.match(page, /Restart inverter/);
    assert.match(page, /s\.restartCanStart/);
    assert.match(page, /s\.restartCanAcknowledge/);
    assert.match(page, /s\.restartJournalBlocked/);
    assert.match(page, /s\.restartRequestError/);
    assert.match(page, /s\.runMode === 9 \? 'Idle'/);
    scope.solaxRestart();
    assert.deepEqual(sent, []);
    confirmResult = true;
    scope.solaxRestart();
    assert.equal(sent[0].topic, 'solax-restart-ui');
    assert.equal(sent[0].payload.confirmed, true);
    const restartConfirmation = 'Restart the inverter now? Power conversion will be interrupted. Return to service is not guaranteed; be ready to verify locally and turn it On if needed.';
    assert.deepEqual(confirms, [restartConfirmation, restartConfirmation]);
    sent.length = 0;
    confirmResult = false;
    scope.solaxRestartAcknowledge();
    assert.deepEqual(sent, []);
    confirmResult = true;
    scope.solaxRestartAcknowledge();
    assert.equal(sent[0].topic, 'solax-restart-ack-ui');
    assert.equal(sent[0].payload.confirmed, true);
    assert.match(confirms.at(-1), /manually verifying that the inverter is On/);
    sent.length = 0;
    const status = { online: true };
    onMessage({ topic: 'solax-status', payload: status });
    const response = (date, requestId, points = []) => onMessage({ topic: 'solax-history-result',
        payload: { date, today: '2026-04-01', requestId, points } });
    assert.equal(sent[0].payload.date, undefined);
    response('2026-04-01', 1);
    scope.solaxNavigate(-1);
    assert.equal(sent[1].payload.date, '2026-03-31');
    response('2026-03-31', 2, [{ at: Date.parse('2026-03-31T10:00:00Z'), online: true, batteryW: -150 }]);
    assert.match(scope.solaxPlot.series[0].path, /^M/);
    scope.solaxNavigate(1);
    assert.equal(sent[2].payload.date, '2026-04-01');
    scope.solaxNavigate(0);
    response('2026-03-31', 3);
    assert.equal(scope.solaxBusy, true);
    response('2026-04-01', 4);
    assert.equal(scope.solaxDay, '2026-04-01');
    assert.equal(scope.solaxStatus, status);
});

test('published telemetry freshness follows the monotonic sample age across wall-clock jumps', async () => {
    let monotonic = 1000;
    const timing = { performance: { now: () => monotonic } };
    const model = loadSolax(historyDisk(), {}, timing);
    const runtime = { mode: 'Off', state: { ...state, online: true }, stateMonotonicAt: monotonic };
    model.context.set('solaxRuntime', runtime);

    const forwardJump = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now: now + 3600000 });
    assert.equal(forwardJump.sent.at(-1).payload.stale, false);

    monotonic = 31001;
    const backwardJump = model.run({ topic: 'solax-restart-ack-ui', payload: { confirmed: true } },
        { now: now - 3600000 });
    assert.equal(backwardJump.sent.at(-1).payload.stale, true);
});

test('busy and not-due ticks coalesce unchanged status but publish fresh telemetry, stale and offline', async t => {
    const model = loadSolax();
    const flowSet = t.mock.method(model.flow, 'set');
    const nodeStatus = t.mock.fn();
    let fail;
    const runtime = { mode: 'Off', state: { online: true, at: now, gridV: 230 }, stateMonotonicAt: now,
        nextMonotonic: now + 31000,
        failures: 0, client: { takeStats: emptyStats, exchange: () => new Promise((_, reject) => { fail = reject; }) } };
    model.context.set('solaxRuntime', runtime);
    const tick = offset => {
        flowSet.mock.resetCalls();
        nodeStatus.mock.resetCalls();
        return model.run({ topic: 'solax-tick' }, { now: now + offset, onStatus: nodeStatus });
    };
    function effects(call, count) {
        assert.equal(call.sent.length, count);
        assert.equal(flowSet.mock.callCount(), count);
        assert.equal(nodeStatus.mock.callCount(), count);
        if (count) {
            assert.deepEqual(flowSet.mock.calls[0].arguments, ['solaxStatus', call.sent[0].payload]);
            assert.equal(nodeStatus.mock.calls[0].arguments[0], call.status);
        }
    }
    const first = tick(0);
    assert.equal(first.sent[0].payload.gridV, 230);
    effects(first, 1);
    effects(tick(1000), 0);
    runtime.state = { ...runtime.state, gridV: 231 };
    assert.equal(tick(2000).sent[0].payload.gridV, 231);
    runtime.busy = true;
    effects(tick(30000), 0);
    const stale = tick(30001);
    assert.equal(stale.sent[0].payload.stale, true);
    effects(stale, 1);
    runtime.busy = false;
    const poll = tick(31000);
    effects(tick(32000), 0);
    fail(Error('Socket closed'));
    await poll.result;
    assert.equal(poll.sent[0].payload.online, false);
    effects(poll, 1);
    effects(tick(33000), 0);
    const laterPoll = tick(59000);
    const minute = tick(60000);
    effects(minute, 0);
    assert.match(minute.logs.at(-1), /exchanges=0 p95Ms=- maxMs=- timeouts=0 reconnects=0$/);
    fail(Error('Socket closed'));
    await laterPoll.result;
});

test('node 77 uses a 4000 ms timer for its first Modbus exchange', async () => {
    let ms = 0;
    const clock = { hrtime: { bigint: () => BigInt(ms) * 1000000n } };
    const socket = Object.assign(new EventEmitter(), { destroy() {}, write() { ms += 2; } });
    const source = `return (async () => { ${wrapNode(readSource('77 SolaX inverter.js'), 'SolaX inverter')}\n })();`;
    const model = loadNode('77 SolaX inverter.js', source, undefined, {
        net: { createConnection: () => socket }, solaxPerf: { performance: { now: () => ms } }, __perfProcess: clock,
        fs: { readFileSync: path => path.endsWith('solax-control.json')
            ? '{"mode":"Off"}' : path === '/proc/sys/kernel/random/boot_id'
                ? 'timer-test-boot-id\n' : missingSyncFile(), promises: historyDisk() }
    });
    const call = model.run({ topic: 'solax-tick' }, { now, env: { VICTRON_SOLAX_HOST: 'fixture' },
        onStatus: () => { ms += 3; } });
    assert.deepEqual(call.timers.map(timer => timer.ms), [4000]);
    const row = clock.perfNodes.nodes['SolaX inverter'];
    assert.equal(row.syncMs, 2);
    assert.equal(row.calls, 0);
    ms += 4000;
    call.timers[0].cb();
    await call.result;
    assert.match(call.warnings[0], /1 timeout/);
    assert.equal(row.syncMs, 5);
    assert.equal(row.totalMs, 4005);
});

test('Modbus summary drains durations, timeout count and reconnects', async () => {
    let clock = 0, timer, socket, frame;
    const net = { createConnection() {
        socket = new EventEmitter();
        socket.destroy = () => {};
        socket.write = buffer => { frame = buffer; };
        return socket;
    } };
    const source = expand('// #include lib/solax/protocol.js\n// #include lib/solax/client.js', ROOT);
    const model = loadNode('', `${source}\nreturn solaxClient('fixture', 1, 4000, msg.clock);`, undefined, { net });
    const call = model.run({ clock: () => clock });
    const client = call.result;
    const read = request(4, 0, 1);
    function reply() {
        const response = Buffer.from('0000000000050104020908', 'hex');
        frame.copy(response, 0, 0, 2);
        socket.emit('data', response);
    }
    for (let i = 0; i < 19; i++) {
        const pending = client.exchange(read);
        clock += 35;
        reply();
        assert.deepEqual(await pending, [2312]);
    }
    let pending = client.exchange(read);
    ({ cb: timer } = call.timers.at(-1));
    clock += 4000;
    timer();
    await assert.rejects(pending, { code: 'SOLAX_TIMEOUT' });
    pending = client.exchange(read);
    clock += 200;
    reply();
    await pending;
    assert.deepEqual(client.takeStats(), { count: 21, p95Ms: 200, maxMs: 4000, timeouts: 1, reconnects: 1 });
    assert.deepEqual(client.takeStats(), { count: 0, p95Ms: undefined, maxMs: undefined, timeouts: 0, reconnects: 0 });
});

test('SolaX warns only above 50 ms for settings I/O, including a failed save', async () => {
    let clock = 0, slow = false;
    const settings = { readFileSync: path => {
        if (!path.endsWith('solax-control.json')) throw Object.assign(Error('Missing file'), { code: 'ENOENT' });
        clock += 51;
        return '{"mode":"Off"}';
    }, mkdirSync() {}, openSync() { return 1; }, fchmodSync() {}, writeFileSync() { clock += 30; },
    fsyncSync() {}, closeSync() {}, renameSync() {
        clock += slow ? 21 : 20;
        if (slow) throw Error('disk error');
    } };
    const model = loadSolax(historyDisk(), settings, { performance: { now: () => clock } });
    const initial = model.run({ topic: 'solax-tick' });
    await initial.result;
    assert.deepEqual(initial.warnings, ['SolaX settings read took 51.0 ms']);
    const ui = { topic: 'solax-ui', payload: { mode: 'On', confirmed: true } };
    const on = model.run(ui);
    await on.result;
    assert.deepEqual(on.warnings, []);
    slow = true;
    const failed = model.run(ui);
    await failed.result;
    assert.deepEqual(failed.warnings, ['SolaX settings save took 51.0 ms', 'Could not save SolaX setting: disk error'],
        JSON.stringify({ clock, warnings: failed.warnings }));
});

const supportDetail = (sample, previousW = 0) => solaxDecisionDetail({ mode: 'On', now, state, previousW,
    grid: { at: now, measuredW: 4800, budgetW: 6849, tierW: 5000, obsAt: now, ...sample } });

test('support rules act independently and select the strongest request without adding', () => {
    for (const [sample, winner, need] of [
        [{ measuredW: 5010, budgetW: null }, 'tier', 310],
        [{ shavingW: 220, tierW: null }, 'shaving', 110],
        [{ forceCharge: true, batteryW: -140 }, 'charge', 140],
        [{ budgetW: 4320 }, 'budget', 180]
    ]) {
        const detail = supportDetail(sample);
        assert.equal(detail.winner, winner);
        assert.equal(detail.watts, -Math.min(250, need));
        assert.deepEqual(detail.candidates, { ...noNeed.candidates, [winner]: need });
    }
    const mixed = supportDetail({ shavingW: 220, forceCharge: true, batteryW: -140, budgetW: 4320 });
    assert.deepEqual(mixed, { watts: -180, winner: 'budget', candidates: { tier: 0, shaving: 110, charge: 140, budget: 180 } });
});

test('closed-loop shaving shares the unsupported need up to the cap', () => {
    for (const [need, settled] of [[600, -300], [2000, -500]]) {
        let previousW = 0;
        for (const expected of [-250, settled, settled]) {
            // Grid stays at the Victron setpoint, well below the tier, so only the shaving share applies.
            previousW = supportDetail({ shavingW: need + previousW, measuredW: 4000 }, previousW).watts;
            assert.equal(previousW, expected);
        }
    }
});

test('09:57 tier support stays active as measured import falls', () => {
    let previousW = 0;
    for (const expected of [-250, -500, -500]) {
        const detail = supportDetail({ measuredW: 6078 + previousW, forceCharge: true, batteryW: -689, loadW: 5258 }, previousW);
        assert.deepEqual(detail.candidates, { tier: 1378, shaving: 0, charge: 689, budget: 0 });
        assert.equal(detail.winner, 'tier');
        assert.equal(previousW = detail.watts, expected);
    }
});

test('export overrides support; stale observations disable only shaving and charge', () => {
    const live = { shavingW: 600, batteryW: -689, forceCharge: true };
    assert.equal(supportDetail({ ...live, measuredW: -1 }, -500).watts, -250);
    const stale = { ...live, obsAt: now - 10001, measuredW: 5050, budgetW: 4600 };
    assert.deepEqual(supportDetail(stale).candidates, { tier: 350, shaving: 0, charge: 0, budget: 150 });
});

test('Test-mode preview ramps from the preview but measures against the applied push', () => {
    let previewW = 0;
    for (const expected of [-250, -300, -300, -300]) {
        // Nothing is written in Test mode, so the Victron keeps shaving the full 600 W.
        previewW = solaxDecisionDetail({ mode: 'On', now, state, previousW: previewW, appliedW: 0,
            grid: { at: now, measuredW: 4000, budgetW: 6849, tierW: 5000, obsAt: now, shavingW: 600 } }).watts;
        assert.equal(previewW, expected);
    }
});

test('fractional support requests are quantized toward zero', () => {
    const detail = supportDetail({ shavingW: 221.5, measuredW: 4000 });
    assert.equal(detail.candidates.shaving, 110.75);
    assert.equal(detail.watts, -110);
});

test('support fields judge observations at the decision time, not publication time', () => {
    const { solaxSupportFields } = require('../lib/solax/logging');
    const gridAtPoll = { tierW: 5000, obsAt: now, batteryW: 400, shavingW: 300 };
    const decision = { watts: -150, candidates: { tier: 0, shaving: 150, charge: 0, budget: 0 }, winner: 'shaving', at: now };
    assert.deepEqual(solaxSupportFields(gridAtPoll, decision, now + 60000),
        { tierW: 5000, vicBatW: 400, vicState: 'shaving', candidates: decision.candidates, winner: 'shaving' });
});
