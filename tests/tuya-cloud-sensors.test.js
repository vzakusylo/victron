'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'tools', 'tuya-cloud-sensors.js'), 'utf8');
const DIR = '/data/home/nodered/grid-control-config/';
const EVENTS = '/data/home/nodered/grid-control-logs/sensor-events/';
const ID = 'test-motion-sensor';
const NOW = Date.parse('2026-11-14T13:00:00Z');
const meta = { [ID]: { name: 'Motion Sensor', battery: true, cloudOnline: true, dps: { 101: { code: 'pir_state' } } } };

async function run(pages, { previous = {}, files = new Map(), now = NOW, localReading = null,
    metadata = meta, id = ID, rawEvents = false, shadowProperties = [{ dp_id: 101, value: 'none', time: NOW }] } = {}) {
    files = new Map(files);
    files.set(DIR + 'tuya-cloud.json', JSON.stringify({ accessId: 'test-id', accessSecret: 'test-secret', endpoint: 'https://example.invalid' }));
    files.set(DIR + 'tuya-devices-meta.json', JSON.stringify(metadata));
    files.set(DIR + 'tuya-devices-cloud.json', JSON.stringify({ at: 0, devices: { [id]: previous } }));
    files.set(DIR + 'tuya-local-sensors-last.json', JSON.stringify(localReading ? { [id]: localReading } : {}));
    const requests = [];
    const diagnostics = [];
    let page = 0;
    const readFile = (file) => {
        if (!files.has(file)) throw Object.assign(new Error('missing ' + file), { code: 'ENOENT' });
        if (files.get(file) instanceof Error) throw files.get(file);
        return files.get(file);
    };
    await vm.runInNewContext(SOURCE, {
        require: (name) => name !== 'fs' ? require(name) : {
            readFileSync: readFile,
            writeFileSync: (file, text) => files.set(file, text),
            promises: {
                readFile: async file => readFile(file),
                mkdir: async () => {},
                appendFile: async (file, text) => files.set(file, (files.get(file) || '') + text)
            }
        },
        Date: class extends Date { static now() { return now; } },
        URLSearchParams, AbortSignal,
        setTimeout: () => ({ unref() {} }),
        process: { argv: ['node', 'tool', '--now'], env: {}, exit() {} },
        console: { log() {}, error: message => diagnostics.push(String(message)) },
        fetch: async (url) => {
            const request = new URL(url);
            requests.push(request);
            let result;
            if (request.pathname === '/v1.0/token') result = { access_token: 'test-token' };
            else if (request.pathname.endsWith('/shadow/properties')) result = { properties: shadowProperties };
            else {
                assert.equal(request.pathname, '/v2.1/cloud/thing/' + ID + '/report-logs');
                assert.equal(request.searchParams.get('codes'), 'pir_state');
                const value = pages[page++];
                if (value instanceof Error) throw value;
                assert.ok(value, 'unexpected history page');
                result = value;
            }
            return { json: async () => ({ success: true, result }) };
        }
    });
    const events = rawEvents ? [] : [...files.entries()].filter(([file]) => file.startsWith(EVENTS))
        .flatMap(([, text]) => text.trim().split('\n').filter(Boolean).map(JSON.parse));
    return { files, requests, events, diagnostics, state: JSON.parse(files.get(DIR + 'tuya-devices-cloud.json')) };
}

test('PIR history preserves transitions and suppresses repeated state reports', async () => {
    const result = await run([{ hasMore: false, logs: [
        { code: 'pir_state', value: 'none', eventTime: NOW },
        { code: 'pir_state', value: 'pir', eventTime: NOW - 500 },
        { code: 'pir_state', value: 'pir', eventTime: NOW - 1000 }
    ] }], { previous: { logTo: NOW - 500 } });
    assert.deepEqual(result.events.map((e) => [e.t, e.dps['101'], e.source]), [
        [NOW - 1000, 'pir', 'cloud report'], [NOW, 'none', 'cloud report']
    ]);
    assert.equal(result.state.devices[ID].reportTo, NOW);
    assert.equal(result.state.devices[ID].events, 2);
    assert.deepEqual(result.state.warnings, []);
    assert.equal(result.requests.at(-1).searchParams.get('start_time'), String(NOW - 7 * 24 * 3600000),
        'the old online-event cursor must not skip real reports');
});

test('PIR history follows empty pages and keeps the time range and encoded pagination cursor', async () => {
    const cursor = 'cursor+/=';
    const result = await run([
        { hasMore: true, lastRowKey: cursor, logs: [] },
        { has_more: false, logs: [{ code: 'pir_state', value: 'pir', event_time: NOW }] }
    ]);
    assert.equal(result.events.length, 1);
    const history = result.requests.filter((r) => r.pathname.endsWith('/report-logs'));
    assert.equal(history[1].searchParams.get('last_row_key'), cursor);
    assert.equal(history[0].searchParams.get('start_time'), history[1].searchParams.get('start_time'));
    assert.equal(history[0].searchParams.get('end_time'), history[1].searchParams.get('end_time'));
});

test('PIR history deduplicates repeated page entries and replay after restart', async () => {
    const report = { code: 'pir_state', value: 'pir', eventTime: NOW };
    const first = await run([{ hasMore: false, logs: [report, report] }]);
    const second = await run([{ hasMore: false, logs: [report] }], {
        files: first.files, previous: first.state.devices[ID], now: NOW + 1000
    });

    assert.equal(first.events.length, 1);
    assert.equal(second.events.length, 1);
    assert.equal(second.state.devices[ID].events, 0);
});

test('malformed JSONL records warn without exposing contents, block neither new reports nor valid deduplication', async () => {
    const file = EVENTS + '2026-11-14.jsonl';
    const existing = { t: NOW - 1000, id: ID, dps: { 101: 'pir' }, source: 'cloud report' };
    const text = [JSON.stringify(existing), '{"synthetic-sensitive-data":', 'null',
        JSON.stringify({ t: NOW - 2000, id: ID, dps: false })].join('\n');
    const result = await run([{ hasMore: false, logs: [
        { code: 'pir_state', eventTime: NOW - 1000, value: 'pir' },
        { code: 'pir_state', eventTime: NOW, value: 'none' }
    ] }], { files: new Map([[file, text]]), rawEvents: true });
    assert.equal(result.state.error, '');
    assert.equal(result.state.devices[ID].reportTo, NOW);
    assert.equal(result.state.devices[ID].events, 1);
    assert.ok(result.files.get(file).startsWith(text + '\n'), 'keep corrupt contents for diagnosis');
    assert.equal(result.files.get(file).split(JSON.stringify(existing)).length - 1, 1);
    assert.equal(JSON.parse(result.files.get(file).trim().split('\n').at(-1)).dps['101'], 'none');
    assert.equal(result.state.warnings.length, 1);
    assert.equal(result.state.warnings[0].count, 3);
    assert.deepEqual(result.state.warnings[0].lines, [2, 3, 4]);
    assert.ok(result.diagnostics.some(message => message.includes('malformed sensor event JSONL')));
    assert.ok(!result.diagnostics.join('\n').includes('synthetic-sensitive-data'));
});

test('an entirely corrupt day log still accepts a new report with diagnostics', async () => {
    const file = EVENTS + '2026-11-14.jsonl';
    const text = 'not JSON\nnull\n[]';
    const result = await run([{ hasMore: false, logs: [{ code: 'pir_state', eventTime: NOW, value: 'pir' }] }],
        { files: new Map([[file, text]]), rawEvents: true });
    assert.equal(result.state.devices[ID].events, 1);
    assert.equal(result.state.devices[ID].reportTo, NOW);
    assert.equal(result.state.warnings[0].count, 3);
    assert.equal(JSON.parse(result.files.get(file).trim().split('\n').at(-1)).dps['101'], 'pir');
});

test('a real log read error stays fatal to the read and does not advance the history cursor', async () => {
    const file = EVENTS + '2026-11-14.jsonl';
    const denied = Object.assign(new Error('synthetic event log permission denied'), { code: 'EACCES' });
    const result = await run([{ hasMore: false, logs: [{ code: 'pir_state', eventTime: NOW, value: 'pir' }] }], {
        files: new Map([[file, denied]]), previous: { reportTo: NOW - 60000 }, rawEvents: true
    });
    assert.match(result.state.error, /permission denied/);
    assert.equal(result.state.devices[ID].reportTo, NOW - 60000);
    assert.deepEqual(result.state.warnings, []);
    assert.equal(result.files.get(file), denied);
});

test('failed or broken pagination does not append partial history or advance its cursor', async () => {
    for (const next of [new Error('request failed'), { hasMore: true, logs: [] }]) {
        const result = await run([
            { hasMore: true, lastRowKey: 'next', logs: [{ code: 'pir_state', value: 'pir', eventTime: NOW }] },
            next
        ], { previous: { reportTo: NOW - 2000 } });
        assert.equal(result.events.length, 0);
        assert.equal(result.state.devices[ID].reportTo, NOW - 2000);
        assert.match(result.state.error, /request failed|pagination cursor/);
    }
});

test('battery-only local wakes do not suppress PIR history fallback, but real PIR reports do', async () => {
    const fallback = await run([{ hasMore: false, logs: [{ code: 'pir_state', eventTime: NOW, value: 'pir' }] }], {
        localReading: { t: NOW, pirSeenAt: 0, reportedDps: { 102: 'high' } }
    });
    assert.equal(fallback.events.length, 1);
    const local = await run([], { localReading: { t: NOW, pirSeenAt: NOW, reportedDps: { 101: 'pir' } } });
    assert.equal(local.requests.length, 0);
});

test('battery-only room wakes do not suppress cloud fallback for a stale temperature', async () => {
    const roomMeta = { [ID]: { name: 'Room sensor', battery: true, cloudOnline: true,
        dps: { 101: { code: 'temp_current' }, 102: { code: 'battery_percentage' } } } };
    const stale = await run([], { metadata: roomMeta, localReading: {
        t: NOW, temperatureObservedAt: NOW - 2 * 24 * 3600000, dps: { 101: '210', 102: 88 }, reportedDps: { 102: 88 }
    } });
    assert.ok(stale.requests.some(request => request.pathname.endsWith('/shadow/properties')),
        'the new activity timestamp cannot hide an old temperature from the cloud fallback');

    const fresh = await run([], { metadata: roomMeta, localReading: {
        t: NOW, temperatureObservedAt: NOW, dps: { 101: '210', 102: 88 }, reportedDps: { 101: '210' }
    } });
    assert.equal(fresh.requests.length, 0, 'a fresh local temperature still suppresses cloud polling');
});

test('cloud room temperature keeps its DP observation time separate from device activity', async () => {
    const roomMeta = { [ID]: { name: 'Room sensor', battery: true, cloudOnline: true,
        dps: { 101: { code: 'temp_current' }, 102: { code: 'battery_percentage' } } } };
    const temperatureAt = NOW - 2 * 24 * 3600000;
    const result = await run([], { metadata: roomMeta, shadowProperties: [
        { dp_id: 101, value: '210', time: temperatureAt },
        { dp_id: 102, value: 5, time: NOW }
    ] });
    const device = result.state.devices[ID];
    assert.equal(device.t, NOW, 'device activity still follows its newest property');
    assert.deepEqual(device.dpObservedAt, { 101: temperatureAt, 102: NOW });
    assert.deepEqual(device.temperatureObservedAtByDp, { 101: temperatureAt });
    assert.equal(device.temperatureObservedAt, temperatureAt);

    const unknown = await run([], { metadata: roomMeta, shadowProperties: [
        { dp_id: 101, value: '210' }, { dp_id: 102, value: 5, time: NOW }
    ] });
    assert.equal(unknown.state.devices[ID].temperatureObservedAt, 0);
    assert.deepEqual(unknown.state.devices[ID].temperatureObservedAtByDp, {});
});

test('setup recognizes a sleeping PIR sensor and preserves its known endpoint while asleep', async () => {
    const files = new Map();
    const setup = fs.readFileSync(path.join(__dirname, '..', 'tools', 'tuya-devices-setup.js'), 'utf8');
    await vm.runInNewContext(setup, {
        require: (name) => {
            if (name === 'child_process') return { execSync: () => '' };
            if (name !== 'fs') return require(name);
            return {
                readFileSync: (file) => JSON.stringify(file.endsWith('tuya-devices-meta.json')
                    ? { [ID]: { ip: '192.0.2.66', version: '3.4', mac: '00:00:00:00:00:01' } }
                    : { accessId: 'test-id', accessSecret: 'test-secret', endpoint: 'https://example.invalid' }),
                writeFileSync: (file, text) => files.set(file, text)
            };
        },
        Date, process: { argv: ['node', 'setup'], env: {}, exit() {} },
        console: { log() {} },
        fetch: async (url) => {
            const request = new URL(url);
            let result;
            if (request.pathname === '/v1.0/token') result = { access_token: 'test-token' };
            else if (request.pathname.includes('/users/')) result = [{ id: ID, name: 'Motion Sensor', category: 'tdq', online: true, local_key: 'test-key' }];
            else if (request.pathname.endsWith('/factory-infos')) result = [{ id: ID, mac: '00:00:00:00:00:01' }];
            else if (request.pathname.endsWith('/shadow/properties')) result = { properties: [
                { dp_id: 101, code: 'pir_state' }, { dp_id: 102, code: 'battery_state' }
            ] };
            else if (request.pathname.endsWith('/specifications')) result = { status: [] };
            else result = { uid: 'test-user' };
            return { json: async () => ({ success: true, result }) };
        }
    });
    assert.equal(JSON.parse(files.get(DIR + 'tuya-devices-meta.json'))[ID].battery, true);
    assert.equal(JSON.parse(files.get(DIR + 'tuya-devices.json'))[ID].battery, true);
    assert.equal(JSON.parse(files.get(DIR + 'tuya-devices-meta.json'))[ID].ip, '192.0.2.66');
    assert.equal(JSON.parse(files.get(DIR + 'tuya-devices.json'))[ID].version, '3.4');
});

test('known-IP PIR listener waits for PIR after a battery-first packet and shares the wake cooldown', async () => {
    const { EventEmitter } = require('node:events');
    const files = new Map([
        [DIR + 'tuya-local-sensors.json', '{}'],
        [DIR + 'tuya-devices.json', JSON.stringify({
            [ID]: { battery: true, key: 'test-key', name: 'Motion Sensor', ip: '192.0.2.66', version: '3.4', dps: { 101: { code: 'pir_state' } } }
        })]
    ]);
    const source = fs.readFileSync(path.join(__dirname, '..', 'tools', 'tuya-local-sensors.js'), 'utf8');
    let probes = 0;
    let now = NOW;
    const locks = new Map();
    let nextFd = 0;
    const lockFiles = new Map();
    const openFiles = new Map();
    function worker() {
        const timers = [];
        let tick;
        let device;
        const messages = [];
        class Device extends EventEmitter {
            constructor(options) {
                super();
                assert.equal(options.ip, '192.0.2.66');
                assert.equal(options.version, '3.4');
                device = this;
            }
            connect() { return Promise.resolve(); }
            get() { return Promise.resolve({ dps: { 102: 'high' } }); }
            disconnect() {}
        }
        vm.runInNewContext(source, {
            require: (name) => {
                if (name.startsWith('/')) return Device;
                if (name === 'dgram') return { createSocket: () => Object.assign(new EventEmitter(), { bind() {} }) };
                if (name === 'net') return {
                    createConnection: ({ host, port }) => {
                        assert.equal(host, '192.0.2.66');
                        assert.equal(port, 6668);
                        probes++;
                        const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
                        queueMicrotask(() => socket.emit('connect'));
                        return socket;
                    }
                };
                if (name !== 'fs') return require(name);
                const missing = () => Object.assign(new Error('missing file'), { code: 'ENOENT' });
                return {
                    readFileSync: (file) => {
                        if (lockFiles.has(file)) return lockFiles.get(file).token;
                        if (!files.has(file)) throw missing();
                        return files.get(file);
                    },
                    statSync: (file) => {
                        if (lockFiles.has(file)) return { mtimeMs: lockFiles.get(file).mtimeMs };
                        if (locks.has(file)) return { mtimeMs: locks.get(file).mtimeMs };
                        throw missing();
                    },
                    unlinkSync: (file) => { if (!lockFiles.delete(file)) throw missing(); },
                    openSync: (file) => {
                        if (lockFiles.has(file)) throw Object.assign(new Error('locked'), { code: 'EEXIST' });
                        lockFiles.set(file, { token: '', mtimeMs: now });
                        const fd = ++nextFd;
                        openFiles.set(fd, file);
                        return fd;
                    },
                    writeSync: (fd, token) => { lockFiles.get(openFiles.get(fd)).token = token; },
                    closeSync: (fd) => openFiles.delete(fd),
                    mkdirSync: (file) => {
                        if (locks.has(file)) throw Object.assign(new Error('locked'), { code: 'EEXIST' });
                        locks.set(file, { mtimeMs: now });
                    },
                    rmdirSync: (file) => { if (!locks.delete(file)) throw missing(); },
                    writeFileSync: (file, value) => files.set(file, value),
                    promises: {
                        mkdir: async () => {},
                        appendFile: async (file, value) => files.set(file, (files.get(file) || '') + value)
                    }
                };
            },
            Date: class extends Date { static now() { return now; } },
            process: { argv: ['node', 'listener'], pid: process.pid, kill: process.kill.bind(process),
                env: {}, stdout: { write: (text) => messages.push(JSON.parse(text)) }, exit() {} },
            setInterval: (fn) => { tick = fn; },
            setTimeout: (fn, delay) => timers.push({ fn, delay }),
            clearTimeout() {}
        });
        return { tick: () => tick(), timers, messages, emitPir: (state = 'pir') => device.emit('data', { dps: { 101: state } }) };
    }
    const first = worker();
    first.tick();
    await new Promise(setImmediate);
    assert.ok(!first.timers.some(timer => timer.delay === 1500), 'a battery packet must not end the PIR collection early');
    first.emitPir();
    first.timers.find((timer) => timer.delay === 1500).fn();
    await new Promise(setImmediate);
    const reading = first.messages.find((message) => message.kind === 'reading');
    assert.equal(reading.dps['101'], 'pir');
    assert.equal(reading.dps['102'], 'high');
    assert.equal(reading.pirSeenAt, NOW);
    assert.equal(reading.reportedDps['101'], 'pir');
    assert.ok(![...files.keys()].some(file => file.startsWith(EVENTS)));
    await first.timers.find(timer => timer.delay === 20000).fn();
    const event = [...files.entries()].find(([file]) => file.startsWith(EVENTS));
    assert.equal(JSON.parse(event[1]).source, 'local');
    assert.equal(JSON.parse(event[1]).dps['101'], 'pir');
    const second = worker();
    second.tick();
    await new Promise(setImmediate);
    assert.equal(probes, 1, 'the overlapping listener must not connect during the same wake');
    now += 21000;
    first.tick();
    await new Promise(setImmediate);
    first.emitPir();
    first.timers.findLast(timer => timer.delay === 1500).fn();
    await new Promise(setImmediate);
    assert.equal(first.timers.filter(timer => timer.delay === 20000).length, 1, 'unchanged PIR requires no append');
    assert.equal(first.messages.filter(message => message.kind === 'reading').length, 2, 'the live reading still updates');
    now += 21000;
    first.tick();
    await new Promise(setImmediate);
    first.emitPir('none');
    first.timers.findLast(timer => timer.delay === 1500).fn();
    await new Promise(setImmediate);
    await first.timers.findLast(timer => timer.delay === 20000).fn();
    assert.deepEqual(files.get(event[0]).trim().split('\n').map(line => JSON.parse(line).dps['101']), ['pir', 'none']);
});
