'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { loadNode, ROOT } = require('./harness');
const { poll, createPollWorker } = require('../tools/tuya-local-poll');

const MIN = 60000;
const at = Date.parse('2026-12-07T14:00:00Z');
const helper = (file, names) => new Function(fs.readFileSync(path.join(ROOT, 'lib', file), 'utf8') +
    `\nreturn { ${names} };`)();

test('generated Devices flow loads the Tuya poll module on a production tick', () => {
    const devices = require('../flows.json').find(node => node.id === 'dv-fn-01');
    assert.ok(devices.libs.some(lib => lib.var === 'deviceModule' && lib.module === 'module'));
    let polled = 0;
    const node = loadNode('50 Devices model.js', undefined, undefined, {
        deviceModule: { createRequire: () => () => ({ async requestPoll() { polled++; } }) }
    });

    node.run({ topic: 'tick' }, { now: at });
    assert.equal(polled, 1);
    const missing = loadNode('50 Devices model.js');
    assert.match(missing.run({ topic: 'tick' }, { now: at }).warnings.join(), /module binding missing/);
    assert.deepEqual(missing.run({ topic: 'tick' }, { now: at + MIN }).warnings, []);
});

test('Tuya poll worker survives successful polls, coalesces requests and is replaced after a crash', async () => {
    const children = [];
    const worker = createPollWorker(() => {
        const child = Object.assign(new EventEmitter(), {
            connected: true, channel: { unref() {} }, unref() {}, send() {},
            disconnect() { this.connected = false; }
        });
        children.push(child);
        return child;
    });
    const complete = child => child.emit('message', { type: 'poll-result' });
    const first = worker.requestPoll();
    assert.equal(worker.requestPoll(), first);
    complete(children[0]);
    await first;
    const second = worker.requestPoll();
    assert.equal(children.length, 1);
    children[0].emit('exit', 1, null);
    await assert.rejects(second, /worker exited/);
    const third = worker.requestPoll();
    assert.equal(children.length, 2);
    complete(children[1]);
    await third;
    worker.stopWorker();
    assert.equal(children[1].connected, false);
});

test('file list caches page opens, coalesces manual refreshes and allows retry after a failed scan', () => {
    const dashboard = loadNode('04 Manage root files dashboard.js');
    const run = (msg, minutes) => dashboard.run(msg, { now: at + minutes * MIN }).result;
    const refresh = minutes => run({ topic: 'files-refresh' }, minutes);
    const open = minutes => run({ topic: 'load-root-files-ui-state-request' }, minutes);
    assert.match(refresh(0)[3].payload, /node -e/);
    assert.equal(refresh(0)[3], null);
    const listed = run({ topic: 'root-files-list',
        payload: '@@FILES\n10\t/data/home/nodered/grid-control-logs/a.log\n' }, 1);
    assert.equal(listed[1].payload.count, 1);
    assert.equal(open(29)[3], null);
    assert.equal(open(29)[1].payload.count, 1);
    assert.ok(refresh(29)[3]);
    assert.equal(refresh(29)[3], null);
    const failed = run({ topic: 'root-files-list', payload: '@@SCAN_ERROR timeout' }, 29);
    assert.equal(failed[1].payload.status, 'scan-failed');
    assert.equal(failed[1].payload.count, 1);
    assert.ok(open(29)[3]);
    assert.equal(refresh(29)[3], null);
});

test('bounded async scan walks real files without following symlinks or returning an incomplete list', async t => {
    const { scanRootFiles } = helper('root-files/scan.js', 'scanRootFiles');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-storage-scan-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'a.log'), 'abc');
    fs.writeFileSync(path.join(dir, 'sub', 'b.log'), 'abcde');
    if (process.platform !== 'win32') fs.symlinkSync(path.join(dir, 'sub'), path.join(dir, 'alias'));
    const result = await scanRootFiles(fs.promises, dir);
    assert.match(result, /3\t.*\/a\.log\n5\t.*\/sub\/b\.log$/);
    assert.doesNotMatch(result, /alias/);
    await assert.rejects(scanRootFiles(fs.promises, dir, { maxEntries: 1 }), /scan limit/);
});

test('local Tuya polls share one in-flight cycle and persist only polled mains devices', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-local-poll-')) + path.sep;
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(dir + 'tuya-devices.json', JSON.stringify({
        mains: { ip: 'fixture', key: 'fake' }, battery: { ip: 'fixture', battery: true },
        palette: { ip: 'fixture', node: true }
    }));
    const calls = [];
    class FakeTuya extends EventEmitter {
        constructor(options) { super(); calls.push(options.id); }
        async connect() {}
        async get() { return { dps: { '1': true } }; }
        disconnect() { calls.push('disconnect'); }
    }
    const first = poll({ dir, TuyAPI: FakeTuya });
    assert.equal(poll({ dir, TuyAPI: FakeTuya }), first);
    await first;
    assert.deepEqual(calls, ['mains', 'disconnect']);
    const last = JSON.parse(fs.readFileSync(dir + 'tuya-devices-last.json', 'utf8'));
    assert.deepEqual(Object.keys(last), ['mains']);
    assert.deepEqual(last.mains.dps, { '1': true });
});

test('palette retries back off per device, cap at five minutes, and reset on connection', () => {
    const handler = loadNode('76 Back off Tuya reconnects.js');
    const call = (id, fill, text) => handler.run({ status: { fill, text, source: { id } } }).result;
    const stua = 'stua-tuya-01', pump = 'hp-tuya-pump-01';
    assert.equal(call(stua, 'yellow', 'connecting'), null);
    for (const value of [10000, 20000, 40000, 80000, 160000, 300000]) {
        assert.equal(call(stua, 'red', 'error'), null);
        assert.deepEqual(call(stua, 'yellow', 'connecting'), [null, null, null, null, {
            payload: { operation: 'CONTROL', action: 'SET_RETRY_TIMEOUT', value }
        }]);
        assert.equal(call(stua, 'yellow', 'connecting'), null);
    }
    call(stua, 'red', 'error');
    assert.equal(call(stua, 'yellow', 'connecting')[4].payload.value, 300000);
    assert.equal(call(pump, 'yellow', 'connecting'), null);
    for (const id of [pump, 'hp-tuya-valve-01', 'hp-tuya-bypass-01']) {
        for (const value of [10000, 20000, 40000, 60000, 60000]) {
            call(id, 'red', 'error');
            assert.equal(call(id, 'yellow', 'connecting').find(Boolean).payload.value, value);
        }
    }
    assert.equal(call(stua, 'green', 'connected')[4].payload.value, 5000);
    assert.equal(call('hp-tuya-meter-01', 'green', 'connected'), null);
});

test('host CPU warns on three of five low-idle samples and ranks process deltas without reusing PIDs', () => {
    const { gxCpuCounters, gxProcessCounters, recordGxCpu } = helper('gx-cpu-health.js', 'gxCpuCounters, gxProcessCounters, recordGxCpu');
    const state = {};
    const process = (started, ticks) => gxProcessCounters(
        `42 (node-red) R ${Array(10).fill(0).join(' ')} ${ticks} 0 0 0 0 0 0 0 ${started}`);
    let idle = 0;
    const record = (index, delta, started = '10') => {
        idle += delta;
        const totals = gxCpuCounters(`cpu ${index * 100 - idle} 0 0 ${idle} 0 0 0 0 90 0\n`);
        return recordGxCpu(state, { ...totals, processes: new Map([['42', process(started, index * 20)]]) }, at + index * MIN);
    };
    assert.equal(record(0, 0), null);
    for (const [i, n] of [9, 10, 0, 25].entries()) assert.equal(record(i + 1, n).level, 'WAIT');
    const saturated = record(5, 9);
    assert.deepEqual(saturated.top, [{ name: 'node-red', pct: 20 }]);
    assert.equal(saturated.level, 'WARN');
    const reused = record(6, 9, '20');
    assert.equal(reused.level, 'WARN');
    assert.deepEqual(reused.top, []);
    assert.equal(record(7, 20).level, 'WARN');
    assert.equal(record(8, 20).level, 'OK');
    assert.equal(record(10, 20), null);
});

test('host CPU counter gaps, resets, duplicate and stale samples clear the window without interpolation', () => {
    const { recordGxCpu } = helper('gx-cpu-health.js', 'recordGxCpu');
    const state = {};
    const sample = (total, idle, timestamp) => recordGxCpu(state,
        { total, idle, processes: new Map() }, timestamp);
    assert.equal(sample(100, 50, at), null);
    assert.equal(state.reason, 'baseline');
    assert.equal(sample(100, 50, at + 1000), null);
    assert.equal(state.reason, 'stale');
    assert.equal(sample(110, 55, at + 1000), null);
    assert.equal(state.reason, 'duplicate');
    assert.equal(sample(120, 60, at + 2000).idlePct, 50);
    assert.equal(state.samples.length, 1);
    assert.equal(sample(5, 2, at + 3000), null);
    assert.equal(state.reason, 'reset');
    assert.deepEqual(state.samples, []);
    assert.equal(sample(15, 9, at + 4000).idlePct, 70);
    assert.equal(sample(25, 17, at + 94001), null);
    assert.equal(state.reason, 'gap');
    assert.deepEqual(state.samples, []);
    assert.equal(sample(35, 24, at + 101000).idlePct, 70);
});

test('host CPU sample timing excludes variable process enumeration after aggregate counters', async () => {
    const { readGxCpu, recordGxCpu } = helper('gx-cpu-health.js', 'readGxCpu, recordGxCpu');
    let now = at, scans = 0, scanDelay = 23000;
    const fakeFs = {
        async readFile(filename) {
            if (filename === '/proc/stat') {
                scans++;
                const total = scans * 600;
                return `cpu ${total / 2} 0 0 ${total / 2} 0 0 0 0\n`;
            }
            now += scanDelay;
            return `42 (node-red) R ${Array(10).fill(0).join(' ')} ${scans * 20} 0 0 0 0 0 0 0 ${scans}`;
        },
        async readdir() { return ['42']; }
    };
    const state = {};
    const first = await readGxCpu(fakeFs, () => now);
    assert.equal(first.at, at);
    assert.equal(recordGxCpu(state, first, first.at), null);
    assert.equal(state.reason, 'baseline');
    assert.equal(now, at + 23000, 'process enumeration completes after the counter sample');

    now = at + 60000;
    scanDelay = 58000;
    const second = await readGxCpu(fakeFs, () => now);
    assert.equal(second.at, at + 60000);
    assert.equal(now, at + 118000);
    assert.equal(recordGxCpu(state, second, second.at).idlePct, 50);
    assert.equal(state.reason, null, 'the 60-second counter interval is not rejected as a 95-second gap');
});

test('invalid host counters cannot seed the next utilization delta', () => {
    const { recordGxCpu } = helper('gx-cpu-health.js', 'recordGxCpu');
    const state = {};
    const sample = (total, idle, time) => recordGxCpu(state, { total, idle, processes: new Map() }, time);
    assert.equal(sample(100, 101, at), null);
    assert.equal(state.reason, 'unavailable');
    assert.equal(sample(200, 120, at + MIN), null);
    assert.equal(state.reason, 'baseline');
    assert.equal(sample(300, 160, at + 2 * MIN).idlePct, 40);
});

test('aggregate CPU parsing rejects negative and unsafe counters', () => {
    const { gxCpuCounters } = helper('gx-cpu-health.js', 'gxCpuCounters');
    for (const raw of ['cpu 1 0 0 -1', `cpu ${Number.MAX_SAFE_INTEGER} 1 0 0`, 'cpu 1 0']) {
        assert.throws(() => gxCpuCounters(raw), /CPU counter/);
    }
});
