'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { loadNode, loadHeatPumpState, readSource } = require('./harness');
const { assertFlagOffMatchesMaster, registry } = require('./flag-contract');

const NOW = Date.parse('2026-11-16T19:00:00Z');
const DAY = 24 * 3600000;
// Routing IDs recognized by 44 and 46; the stub supplies all readings and never runs either exec.
const ACC = 'bfe0dd97b76a98f454a8bt';
const PLATE = 'bfe949ce996182ffb9b1zl';
const LOCAL_TOOL = fs.readFileSync(path.join(__dirname, '..', 'tools', 'tuya-local-sensors.js'), 'utf8');

function localSensorTool(t, behaviors, {
    root: sharedRoot, role = 'plate', id = 'fixture-sensor', pirDp, dps = {}, devices = {}, initialLast = {}, initialNow = NOW,
    fsModule = require('fs'), autoBeacon = true, enabled = true
} = {}) {
    const root = sharedRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'tuya-local-sensor-test-'));
    if (!sharedRoot) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const keys = path.join(root, 'keys.json');
    const last = path.join(root, 'last.json');
    const inventory = path.join(root, 'devices.json');
    const lockDir = path.join(root, 'locks');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(keys, JSON.stringify({ [id]: { role, key: 'fixture-key', ...(pirDp ? { pirDp } : {}), dps } }));
    fs.writeFileSync(inventory, JSON.stringify(devices));
    if (!sharedRoot || Object.keys(initialLast).length) fs.writeFileSync(last, JSON.stringify(initialLast));

    const beaconKey = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
    const cipher = crypto.createCipheriv('aes-128-ecb', beaconKey, null);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify({ gwId: id, ip: 'fixture-host', version: '3.3' })), cipher.final()]);
    const beacon = Buffer.concat([Buffer.from('000055aa', 'hex'), Buffer.alloc(16), encrypted, Buffer.alloc(8)]);
    let now = initialNow, timerId = 0, instanceIndex = 0, active = 0, maxActive = 0, disconnects = 0;
    const timers = new Map(), instances = [], output = [];
    const setTimeout = (callback, delay) => {
        const id = ++timerId;
        timers.set(id, { callback, due: now + delay });
        return id;
    };
    const clearTimeout = id => timers.delete(id);
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const advance = async delay => {
        await flush();
        const end = now + delay;
        for (;;) {
            const next = [...timers.entries()].sort((a, b) => a[1].due - b[1].due)[0];
            if (!next || next[1].due > end) break;
            now = next[1].due;
            timers.delete(next[0]);
            next[1].callback();
            await flush();
        }
        now = end;
        await flush();
    };
    class FakeSocket extends EventEmitter {
        constructor(behavior) {
            super();
            this.behavior = behavior;
            this.destroyed = false;
            this.closed = false;
        }
        destroy() {
            if (this.destroyed) return this;
            this.destroyed = true;
            setTimeout(() => {
                if (this.closed) return;
                this.closed = true;
                active--;
                this.emit('close');
            }, this.behavior.closeDelay || 0);
            return this;
        }
    }
    class FakeTuyAPI extends EventEmitter {
        constructor() {
            super();
            this.behavior = behaviors[instanceIndex++] || {};
            if (this.behavior.construct) throw this.behavior.construct;
            this.client = new FakeSocket(this.behavior);
            instances.push(this);
        }
        connect() {
            active++;
            maxActive = Math.max(maxActive, active);
            return Promise.resolve().then(() => this.behavior.connect?.(this));
        }
        get() {
            for (const push of this.behavior.pushes || []) {
                setTimeout(() => this.emit(push.event || 'data', push.data), push.after);
            }
            if (Number.isFinite(this.behavior.getDelay)) {
                return new Promise(resolve => setTimeout(() => resolve(this.behavior.getResult || null), this.behavior.getDelay));
            }
            return Promise.resolve().then(() => this.behavior.get?.(this) || null);
        }
        disconnect() {
            disconnects++;
            this.behavior.disconnect?.(this);
        }
    }
    const socket = new EventEmitter();
    socket.bind = () => { if (autoBeacon) socket.emit('message', beacon); };
    const sandbox = {
        require(name) {
            if (name === 'fixture-tuyapi') return FakeTuyAPI;
            if (name === 'dgram') return { createSocket: () => socket };
            if (name === 'fs') return fsModule;
            return require(name);
        },
        Buffer,
        process: {
            argv: ['node', 'tuya-local-sensors.js', '60', ...(enabled ? ['--hp-local-sensor-retry'] : [])],
            pid: process.pid,
            kill: process.kill.bind(process),
            env: { TUYAPI: 'fixture-tuyapi', TUYA_LOCAL_KEYS: keys, TUYA_LOCAL_LAST: last,
                TUYA_LOCAL_LOCK_DIR: lockDir, TUYA_DEVICES: inventory, TUYA_EVENT_DIR: path.join(root, 'events') },
            stdout: { write: text => output.push(text) },
            exit() {}
        },
        Date: class extends Date { static now() { return now; } },
        setTimeout,
        clearTimeout,
        setInterval: () => 1,
        clearInterval() {}
    };
    vm.runInNewContext(LOCAL_TOOL, sandbox, { filename: 'tuya-local-sensors.js' });
    return {
        advance,
        root,
        trigger: () => socket.emit('message', beacon),
        output: () => output.join('').trim().split('\n').filter(Boolean).map(JSON.parse),
        stats: () => ({ active, maxActive, disconnects, instances,
            listeners: instances.map(dev => dev.eventNames().reduce((count, name) => count + dev.listenerCount(name), 0)),
            pendingTimers: timers.size })
    };
}

function loadLocalNode(enabled = true) {
    const local = loadNode('46 Heat pump local sensors.js');
    local.global.set('featureFlags', enabled ? { 'hp-local-sensor-retry': { enabled: true } } : {});
    return local;
}

function fixture({ cloudEnabled = false } = {}) {
    const state = loadHeatPumpState();
    const cloudFile = '44 Heat pump cloud sensors.js';
    const cloud = loadNode(cloudFile, cloudEnabled
        ? readSource(cloudFile).replace('const CLOUD_ENABLED = false;', 'const CLOUD_ENABLED = true;')
        : undefined);
    const local = loadLocalNode();
    function feed(bridge, topic, payload, now = NOW) {
        bridge.flow.set('heatPump', state.flow.get('heatPump'));
        const { result } = bridge.run({ topic, payload }, { now });
        for (const msg of result?.[0] || []) state.run(msg, { now });
        return result;
    }
    return {
        cloud: (payload, now) => feed(cloud, 'cloud', payload, now),
        pollCloud: now => feed(cloud, 'poll', undefined, now),
        local: (payload, now) => feed(local, 'local', payload, now),
        seedCloud: (role, temp) => state.run({ topic: role, payload: { data: { dps: { temp } }, source: 'cloud' } }, { now: NOW }),
        state: role => state.flow.get('heatPump')?.[role],
        summary: () => state.flow.get('heatPumpModel').summary,
        localFreshness: role => local.flow.get('localSensors')?.[role],
        refreshView: now => state.run({ topic: 'hp', payload: { state: 'DISCONNECTED' } }, { now })
    };
}

test('hp-local-sensor-retry stays default-OFF and Node 46 passes its state to the reader', () => {
    assert.equal(registry['hp-local-sensor-retry'].default, false);
    const enabled = loadLocalNode(true).run({ topic: 'local', payload: 'tick' }, { now: NOW });
    const disabled = loadLocalNode(false).run({ topic: 'local', payload: 'tick' }, { now: NOW });
    assert.equal(enabled.result[1].payload, '--hp-local-sensor-retry');
    assert.equal(disabled.result[1].payload, '');
});

test('hp-local-sensor-retry OFF skips PIR metadata lookup for unrelated devices', t => {
    const tool = localSensorTool(t, [], { enabled: false, autoBeacon: false,
        devices: { unrelated: { dps: { '1': null } } } });
    assert.equal(tool.output()[0].kind, 'start');
    assert.equal(tool.output().some(line => line.kind === 'error'), false);

    assert.throws(() => localSensorTool(t, [], { enabled: false, autoBeacon: false,
        devices: { eligible: { battery: true, key: 'fixture-key', ip: '192.0.2.1', version: '3.4', dps: { '1': null } } } }),
    error => error.name === 'TypeError' && /Cannot read properties of null/.test(error.message),
    'OFF retains master behavior for an eligible device with a null DP descriptor');
    const enabled = localSensorTool(t, [], { enabled: true, autoBeacon: false,
        devices: { eligible: { battery: true, key: 'fixture-key', ip: '192.0.2.1', version: '3.4', dps: { '1': null } } } });
    assert.equal(enabled.output()[0].kind, 'start', 'ON safely ignores malformed descriptors during metadata and PIR discovery');
});

test('hp-local-sensor-retry ON skips malformed inventory entries and keeps valid devices working', async t => {
    const tool = localSensorTool(t, [{ get: () => ({ dps: { '2': 'high' } }) }], {
        id: 'valid-device', role: 'dev',
        devices: {
            'valid-device': { battery: true, key: 'inventory-secret', dps: { '1': { code: 'temp_current' } } },
            nullEntry: null,
            malformedEntry: 'not-an-object'
        }
    });
    await tool.advance(2000);

    const output = tool.output();
    assert.deepEqual(output.find(line => line.kind === 'start').devices, ['dev']);
    assert.equal(output.filter(line => line.kind === 'error').length, 1);
    assert.deepEqual(output.find(line => line.kind === 'error'), {
        kind: 'error', t: NOW, error: 'malformed device inventory entries skipped', count: 2
    });
    assert.equal(JSON.stringify(output).includes('inventory-secret'), false);
    assert.equal(output.find(line => line.kind === 'reading')?.reportedDps['2'], 'high',
        'a valid device remains readable beside malformed inventory entries');
});

test('hp-local-sensor-retry ON tolerates missing descriptors and malformed PIR descriptors', t => {
    const tool = localSensorTool(t, [], { autoBeacon: false,
        devices: {
            missingDescriptors: { battery: true, key: 'fixture-key' },
            malformedPir: { battery: true, key: 'fixture-key', ip: '192.0.2.2', version: '3.4',
                dps: { '101': null } }
        }
    });
    const output = tool.output();
    assert.deepEqual(output.find(line => line.kind === 'start').devices, ['plate', 'dev', 'dev']);
    assert.equal(output.some(line => line.kind === 'error'), false);
});

test('hp-local-sensor-retry OFF preserves master failure on a null inventory entry', t => {
    assert.throws(() => localSensorTool(t, [], { enabled: false, autoBeacon: false,
        devices: { malformed: null } }),
    error => error.name === 'TypeError' && /Cannot read properties of null/.test(error.message));
});

function reading(id, t, fields = {}) {
    const value = { kind: 'reading', id, t, ...fields };
    if (!value.cached && !Object.hasOwn(value, 'reportedDps') && typeof value.temp === 'number' && Number.isFinite(value.temp)) {
        value.reportedDps = { '1': value.temp * 10 };
    }
    return JSON.stringify(value) + '\n';
}

test('the buffered partial line does not retain processed stdout', () => {
    execFileSync(process.execPath, ['--expose-gc', '-e', `
        const assert = require('node:assert/strict');
        const { loadNode } = require(${JSON.stringify(require.resolve('./harness'))});
        const sensor = loadNode('46 Heat pump local sensors.js');
        const now = ${NOW};
        const line = ${JSON.stringify(reading(ACC, NOW, { temp: 24 }))};
        const split = 30;
        function feedLargeChunk() {
            return sensor.run({ topic: 'local',
                payload: ' '.repeat(8 * 1024 * 1024) + '\\n' + line.slice(0, split) }, { now }).result;
        }
        global.gc();
        const before = process.memoryUsage().heapUsed;
        assert.equal(feedLargeChunk(), null);
        global.gc();
        assert.ok(process.memoryUsage().heapUsed - before < 4 * 1024 * 1024,
            'a short buffered line must not pin the 8 MiB stdout string');
        assert.equal(sensor.context.get('buf'), line.slice(0, split));
        const { result } = sensor.run({ topic: 'local', payload: line.slice(split) }, { now });
        assert.equal(result[0][0].payload.data.dps.temp, 24);
    `]);
});

test('disabled cloud polling drops cached cloud readings but leaves local readings alone', () => {
    const gx = fixture();
    gx.seedCloud('acc', 24);
    gx.local(reading(PLATE, NOW, { temp: 33 }));
    assert.equal(gx.summary().accTemp, 24);
    assert.deepEqual(gx.pollCloud(NOW + 1000), [[{ topic: 'acc', payload: { state: 'DISCONNECTED' } }], null]);
    assert.equal(gx.summary().accTemp, null);
    assert.equal(gx.summary().plateTemp, 33);
    assert.equal(gx.pollCloud(NOW + 2000), null, 'no repeat disconnect or exec request');
    gx.local(reading(ACC, NOW + 3000, { bat: 90 }), NOW + 3000);
    assert.equal(gx.summary().accTemp, null, 'a local battery report must not expose the dropped cloud temperature');
});

test('cloud failure and missing devices leave the corresponding temperatures unavailable', () => {
    for (const payload of ['', '{"ok":', '{"ok":false,"error":"synthetic timeout"}',
        '{"ok":true,"devices":{}}']) {
        const gx = fixture({ cloudEnabled: true });
        gx.cloud(JSON.stringify({ ok: true, devices: { [ACC]: { temp: 24 }, [PLATE]: { temp: 33 } } }));
        assert.equal(gx.summary().accTemp, 24);
        assert.equal(gx.summary().plateTemp, 33);
        const [, exec] = gx.cloud(payload, NOW + 1000);
        assert.equal(exec, null);
        const status = payload.includes('"ok":true') ? 'DISCONNECTED' : 'ERROR';
        assert.equal(gx.state('acc').state, status);
        assert.equal(gx.state('plate').state, status);
        assert.equal(gx.summary().accTemp, null);
        assert.equal(gx.summary().plateTemp, null);
    }
});

test('local stdout chunks keep partial readings, reject stale replies, and expire silent sensors', () => {
    const gx = fixture();
    const line = reading(ACC, NOW, { temp: 24, hum: 52, bat: 91 });
    assert.equal(gx.local(Buffer.from(line.slice(0, 20))), null);
    gx.local(Buffer.from(line.slice(20) + reading(PLATE, NOW, { bat: 83 })));
    assert.equal(gx.summary().accTemp, 24);
    assert.equal(gx.summary().plateTemp, null, 'a wake without a temperature does not create one');
    assert.equal(gx.local(reading(ACC, NOW - 1000, { temp: 3 }) + reading(ACC, NOW, { temp: 4 }), NOW + 1000), null);
    assert.equal(gx.local('not JSON\n' + reading(ACC, 'invalid time', { temp: 5 }), NOW + 2000), null);
    assert.equal(gx.state('acc').lastData, NOW);
    gx.local(reading(ACC, NOW + 3000, { temp: 25, hum: null, bat: null }), NOW + 3000);
    assert.deepEqual(gx.state('acc').dps, { temp: 25, hum: 52, bat: 91 });
    gx.refreshView(NOW + DAY + 3001);
    assert.equal(gx.summary().accTemp, null);
});

test('TGX7-CLOUD-LATE: cloud off drops late replies without overwriting local readings', () => {
    const gx = fixture();
    gx.local(reading(ACC, NOW, { temp: 24 }));
    assert.equal(gx.pollCloud(NOW + 1000), null);
    gx.cloud(JSON.stringify({ ok: true, t: NOW - 2 * DAY, devices: { [ACC]: { temp: 8 } } }), NOW + 2000);
    assert.equal(gx.summary().accTemp, 24);
    assert.equal(gx.state('acc').source, 'local');
    assert.equal(gx.cloud('{"ok":false,"error":"synthetic timeout"}', NOW + 3000), null);
    assert.equal(gx.state('acc').state, 'CONNECTED');
});

test('TGX7-LOCAL-AGE: a battery-only wake does not refresh an expired temperature', () => {
    const gx = fixture();
    gx.local(reading(ACC, NOW, { temp: 24, bat: 91 }));
    const later = NOW + DAY + 1000;
    gx.refreshView(later);
    assert.equal(gx.summary().accTemp, null);
    gx.local(reading(ACC, later, { bat: 88 }), later);
    assert.equal(gx.state('acc').dps.bat, 88);
    assert.equal(gx.state('acc').lastData, later);
    assert.equal(gx.summary().accTemp, null);
    gx.local(reading(ACC, later + 1000, { temp: 0 }), later + 1000);
    assert.equal(gx.summary().accTemp, 0);
    assert.equal(gx.state('acc').dps.bat, 88);
});

test('TGX7-LOCAL-NULL: a null line does not prevent the next reading in a chunk', () => {
    const gx = fixture();
    gx.local(reading(ACC, NOW, { temp: 24 }));
    gx.local('null\n' + reading(ACC, NOW + 1000, { temp: 25 }), NOW + 1000);
    assert.equal(gx.summary().accTemp, 25);
});

test('a transient connection error retries promptly while the sensor wake is still open', async t => {
    const tool = localSensorTool(t, [
        { connect: dev => dev.emit('error', Object.assign(new Error('reset by remote host'), { code: 'ECONNRESET' })), closeDelay: 200 },
        { get: () => ({ dps: { '1': '232', '2': '51' } }) }
    ]);
    await tool.advance(0);
    await tool.advance(100);
    tool.trigger();
    await tool.advance(0);
    assert.equal(tool.stats().instances.length, 1, 'a second beacon cannot overlap pending socket closure');
    await tool.advance(1000);
    const output = tool.output();
    assert.equal(output.filter(line => line.kind === 'reading').length, 1, JSON.stringify({ output, stats: tool.stats() }));
    assert.equal(output.find(line => line.kind === 'reading').temp, 23.2);
    assert.equal(output.some(line => line.kind === 'error'), false);
    const stats = tool.stats();
    assert.equal(stats.instances.length, 2);
    assert.equal(stats.maxActive, 1);
    assert.equal(stats.active, 0);
    assert.equal(stats.disconnects, 2);
    assert.deepEqual(stats.listeners, [0, 0]);
    assert.equal(stats.pendingTimers, 1, 'only the listener lifetime timer remains');
});

test('late disconnect errors stay handled until asynchronous socket closure', async t => {
    const tool = localSensorTool(t, [
        {
            disconnect: dev => dev.emit('error', new Error('late transport error')),
            connect: () => new Promise(() => {}),
            closeDelay: 100
        },
    ]);
    await tool.advance(6000);
    tool.trigger();
    await tool.advance(0);
    assert.equal(tool.stats().instances.length, 1, 'the pending handshake remains exclusive during cleanup');
    await tool.advance(100);
    const stats = tool.stats();
    assert.equal(tool.output().filter(line => line.kind === 'error').length, 1);
    assert.equal(stats.instances.length, 1, 'a read timeout does not retry outside the wake window');
    assert.equal(stats.active, 0);
    assert.equal(stats.disconnects, 1);
    assert.deepEqual(stats.listeners, [0]);
});

test('recoverable query errors are followed by pushed plate, room and PIR readings', async t => {
    const cases = [
        { role: 'plate', dps: { '1': '221', '2': '49' }, wait: 700 },
        { role: 'dev', dps: { '1': '221', '2': '49' }, wait: 1700 },
        { role: 'dev', pirDp: '101', dps: { '101': 'pir' }, wait: 2200 }
    ];
    for (const [index, item] of cases.entries()) {
        const pushes = item.pirDp
            ? [{ after: 100, data: { dps: { '102': 'high' } } }, { after: 400, event: 'dp-refresh', data: { dps: item.dps } }]
            : [{ after: 100, data: { dps: item.dps } }];
        const tool = localSensorTool(t, [{
            get: dev => { dev.emit('error', 'json obj data unvalid'); return null; }, pushes
        }], { role: item.role, id: 'fixture-sensor-' + index, pirDp: item.pirDp });
        await tool.advance(item.pirDp ? 1200 : item.wait);
        if (item.pirDp) assert.equal(tool.output().filter(line => line.kind === 'reading').length, 0,
            'battery data alone is not a PIR reading');
        await tool.advance(item.pirDp ? 1000 : 0);
        const output = tool.output();
        assert.equal(output.filter(line => line.kind === 'reading').length, 1, item.role);
        assert.equal(output.some(line => line.kind === 'error'), false, item.role);
    }
});

test('delayed pushes remain inside the full six-second collection window', async t => {
    const cases = [
        { role: 'plate', dps: { '1': '221', '2': '49' }, finishAfter: 500 },
        { role: 'dev', dps: { '1': '221', '2': '49' }, finishAfter: 1500 },
        { role: 'dev', pirDp: '101', dps: { '101': 'pir' }, finishAfter: 1500 }
    ];
    for (const [index, item] of cases.entries()) {
        const tool = localSensorTool(t, [{
            get: dev => { dev.emit('error', 'json obj data unvalid'); return null; },
            pushes: [{ after: 3500, data: { dps: item.dps } }]
        }], { role: item.role, id: 'delayed-sensor-' + index, pirDp: item.pirDp });
        await tool.advance(3000);
        assert.equal(tool.output().filter(line => line.kind === 'reading' || line.kind === 'error').length, 0,
            item.role + ' should still be collecting');
        await tool.advance(3500 + item.finishAfter - 3000);
        const output = tool.output();
        assert.equal(output.filter(line => line.kind === 'reading').length, 1, item.role);
        assert.equal(output.some(line => line.kind === 'error'), false, item.role);
    }
});

test('PIR devices ignore temperature and humidity DPs until a valid PIR state arrives', async t => {
    const tool = localSensorTool(t, [{
        get: () => ({ dps: { '1': '221', '2': '49' } }),
        pushes: [{ after: 900, data: { dps: { '101': 'pir' } } }]
    }], { role: 'dev', id: 'late-pir', pirDp: '101' });
    await tool.advance(2300);
    assert.equal(tool.output().filter(line => line.kind === 'reading').length, 0,
        'the 1.5-second PIR completion delay starts only after valid PIR data');
    await tool.advance(200);
    const output = tool.output();
    assert.equal(output.filter(line => line.kind === 'reading').length, 1);
    assert.equal(output.find(line => line.kind === 'reading').reportedDps['101'], 'pir');
    assert.equal(output.some(line => line.kind === 'error'), false);
});

test('an invalid temperature DP does not stop collection of a later valid push', async t => {
    const tool = localSensorTool(t, [{
        get: () => ({ dps: { '1': null, '2': '50' } }),
        pushes: [{ after: 900, data: { dps: { '1': '237', '2': '51' } } }]
    }], { role: 'plate', id: PLATE });
    await tool.advance(1400);
    const output = tool.output();
    assert.equal(output.filter(line => line.kind === 'reading').length, 1);
    assert.equal(output.find(line => line.kind === 'reading').temp, 23.7);
    assert.equal(output.some(line => line.kind === 'error'), false);
});

test('flag-ON reader publishes battery-only data without refreshing heat-pump temperature', async t => {
    const batteryReader = localSensorTool(t, [{ get: () => ({ dps: { '3': 'high' } }) }], {
        id: PLATE, enabled: true
    });
    await batteryReader.advance(6000);
    const battery = batteryReader.output().find(line => line.kind === 'reading' && !line.cached);
    assert.ok(battery, JSON.stringify(batteryReader.output()));
    assert.equal(battery.temp, null);
    assert.equal(battery.bat, 'high');
    assert.deepEqual(battery.dps, { '3': 'high' });

    const gx = fixture();
    gx.local(reading(PLATE, NOW, { temp: 22 }), NOW);
    const baseline = gx.state('plate');
    const messages = gx.local(JSON.stringify(battery) + '\n', battery.t);
    assert.equal(messages[0][0].payload.data.dps.bat, 'high');
    assert.equal(messages[0][0].payload.data.dps.temp, undefined);
    assert.equal(gx.state('plate').lastTempAt, baseline.lastTempAt,
        'battery-only data does not advance heat-pump temperature freshness');
    assert.equal(gx.summary().plateTemp, 22);
    assert.equal(gx.localFreshness('plate'), NOW,
        'battery-only data does not postpone local temperature fallback');

    const invalidReader = localSensorTool(t, [{ get: () => ({ dps: { '1': 'bad', '3': 'high' } }) }], {
        id: PLATE, enabled: true
    });
    await invalidReader.advance(6000);
    assert.equal(invalidReader.output().some(line => line.kind === 'reading'), false,
        'an invalid reported DP 1 is not republished as battery-only data');
    assert.equal(invalidReader.output().some(line => line.kind === 'error'), true);
});

test('battery-only reports preserve the temperature cache across ON and ON-to-OFF restarts', async t => {
    const temperatureReader = localSensorTool(t, [{
        get: () => ({ dps: { '1': '220', '2': '50' } })
    }], { id: PLATE, enabled: true });
    await temperatureReader.advance(500);
    const temperature = temperatureReader.output().find(line => line.kind === 'reading' && !line.cached);
    assert.ok(temperature);
    const lastPath = path.join(temperatureReader.root, 'last.json');
    const cachedBeforeBattery = JSON.parse(fs.readFileSync(lastPath, 'utf8'))[PLATE];
    assert.equal(cachedBeforeBattery.temp, 22);
    assert.equal(cachedBeforeBattery.t, temperature.t);

    const lockPath = path.join(temperatureReader.root, 'locks', 'tuya-local-read-' + encodeURIComponent(PLATE) + '.lock');
    const expiredAt = new Date(NOW - 30000);
    fs.utimesSync(lockPath, expiredAt, expiredAt);
    const batteryReader = localSensorTool(t, [{
        get: () => ({ dps: { '3': 'high' } })
    }], { id: PLATE, root: temperatureReader.root, enabled: true });
    const onRestart = batteryReader.output().find(line => line.kind === 'reading' && line.cached);
    assert.equal(onRestart.temp, 22);
    assert.equal(onRestart.t, temperature.t);
    await batteryReader.advance(6000);
    const battery = batteryReader.output().find(line => line.kind === 'reading' && !line.cached);
    assert.equal(battery.bat, 'high');
    assert.equal(battery.temp, null);
    assert.deepEqual(JSON.parse(fs.readFileSync(lastPath, 'utf8'))[PLATE], cachedBeforeBattery,
        'battery-only data is published but does not replace the persistent temperature cache');

    const offRestart = localSensorTool(t, [], {
        id: PLATE, root: temperatureReader.root, enabled: false, autoBeacon: false
    });
    const replay = offRestart.output().find(line => line.kind === 'reading' && line.cached);
    assert.equal(replay.temp, 22, 'OFF restart still replays the last temperature');
    assert.equal(replay.t, temperature.t, 'OFF replay retains the temperature observation timestamp');
});

test('cached heat-pump readings must agree with raw DP 1 and keep their observation timestamp', t => {
    const invalidAt = NOW - 10000;
    const malformedDps = [null, 0, [], ['unused', 0], {}, { '2': '50' }];
    for (const dps of malformedDps) {
        const invalid = localSensorTool(t, [], { id: PLATE, autoBeacon: false,
            initialLast: { [PLATE]: { t: invalidAt, temp: 0, dps } } });
        assert.equal(invalid.output().filter(line => line.kind === 'reading').length, 0, JSON.stringify(dps));
        assert.equal(invalid.output().find(line => line.kind === 'error').error, 'invalid cached temperature', JSON.stringify(dps));
    }

    const cachedAt = NOW - 5000;
    const valid = localSensorTool(t, [], { id: PLATE, autoBeacon: false,
        initialLast: { [PLATE]: { t: cachedAt, temp: 0, dps: { '1': 0 } } } });
    const replay = valid.output().find(line => line.kind === 'reading');
    assert.equal(replay.temp, 0);
    assert.equal(replay.t, cachedAt, 'cache replay retains the original observation time');

    const gx = fixture();
    gx.local(reading(PLATE, NOW, { temp: 18, dps: { '1': '180' } }));
    const original = gx.state('plate');
    for (const dps of malformedDps) {
        const result = gx.local(reading(PLATE, NOW + 1000, { temp: 0, cached: true, dps }), NOW + 1000);
        assert.equal(result, null, 'malformed cached DP container is discarded: ' + JSON.stringify(dps));
        assert.equal(gx.state('plate').lastData, original.lastData);
        assert.equal(gx.state('plate').lastTempAt, original.lastTempAt);
    }

    const zeroCache = gx.local(reading(PLATE, NOW + 1000, { temp: 0, cached: true, dps: { '1': 0 } }), NOW + 1000);
    assert.equal(zeroCache[0][0].payload.data.dps.temp, 0, 'a real zero with raw DP 1 remains valid');
    assert.equal(gx.summary().plateTemp, 0);
});

test('Node 46 revalidates an in-flight OFF-reader temperature after the flag turns ON', async t => {
    const oldReader = localSensorTool(t, [{ get: () => ({ dps: { '1': null, '2': '50' } }) }], {
        id: PLATE, enabled: false
    });
    await oldReader.advance(500);
    const legacy = oldReader.output().find(line => line.kind === 'reading' && !line.cached);
    assert.equal(legacy.temp, 0, 'the OFF reader converts null DP 1 to zero');
    assert.equal(legacy.reportedDps['1'], null);

    const local = loadLocalNode(false);
    const state = loadHeatPumpState();
    const feed = (payload, now) => {
        local.flow.set('heatPump', state.flow.get('heatPump'));
        const { result } = local.run({ topic: 'local', payload }, { now });
        for (const msg of result?.[0] || []) state.run(msg, { now });
        return result;
    };
    const baselineAt = NOW - 1000;
    feed(reading(PLATE, baselineAt, { temp: 23 }), baselineAt);
    assert.equal(state.flow.get('heatPump').plate.lastTempAt, baselineAt);
    assert.equal(local.flow.get('localSensors').plate, baselineAt);

    local.global.set('featureFlags', { 'hp-local-sensor-retry': { enabled: true } });
    const error = JSON.stringify({ kind: 'error', id: PLATE, role: 'plate', error: 'fixture failure' }) + '\n';
    assert.equal(local.run({ topic: 'local', payload: error }, { now: NOW }).warnings.length, 1);
    assert.equal(feed(JSON.stringify(legacy) + '\n', legacy.t), null,
        'an in-flight output from the OFF reader is rejected under the enabled flag');
    assert.equal(state.flow.get('heatPump').plate.lastTempAt, baselineAt);
    assert.equal(local.flow.get('localSensors').plate, baselineAt,
        'an invalid live temperature cannot advance local freshness');
    assert.equal(local.run({ topic: 'local', payload: error }, { now: NOW + 1 }).warnings.length, 0,
        'an invalid live temperature cannot clear the sensor warning');

    const zeroAt = NOW + 2;
    const validZero = reading(PLATE, zeroAt, { temp: 0, dps: { '1': 0 }, reportedDps: { '1': 0 } });
    assert.ok(feed(validZero, zeroAt));
    assert.equal(state.flow.get('heatPump').plate.lastTempAt, zeroAt);
    assert.equal(local.run({ topic: 'local', payload: error }, { now: NOW + 3 }).warnings.length, 1,
        'a valid raw zero temperature clears and re-arms the warning');
});

test('Node 46 validates raw DP 1 after OFF-to-ON and keeps battery-only reports', async t => {
    const oldReader = localSensorTool(t, [{ get: () => ({ dps: { '1': 'bad', '2': '50' } }) }], {
        id: PLATE, enabled: false
    });
    await oldReader.advance(500);
    const legacy = oldReader.output().find(line => line.kind === 'reading' && !line.cached);
    assert.ok(legacy);
    assert.equal(legacy.temp, null);
    assert.equal(legacy.reportedDps['1'], 'bad');

    const local = loadLocalNode(false);
    const baselineAt = NOW - 1000;
    const baseline = local.run({ topic: 'local', payload: reading(PLATE, baselineAt, { temp: 23 }) }, { now: baselineAt });
    assert.equal(baseline.result[0][0].payload.data.dps.temp, 23);
    assert.equal(local.flow.get('localSensors').plate, baselineAt);

    local.global.set('featureFlags', { 'hp-local-sensor-retry': { enabled: true } });
    const invalidMessages = [
        { ...legacy, t: NOW, temp: null },
        { kind: 'reading', id: PLATE, role: 'plate', t: NOW + 1, temp: 23 },
        { kind: 'reading', id: PLATE, role: 'plate', t: NOW + 2, temp: 23, reportedDps: { '2': '50' } }
    ];
    for (const invalid of invalidMessages) {
        const rejected = local.run({ topic: 'local', payload: JSON.stringify(invalid) + '\n' }, { now: invalid.t });
        assert.equal(rejected.result, null, 'reported temperature without valid matching DP 1 is rejected');
        assert.equal(local.flow.get('localSensors').plate, baselineAt);
    }

    const validAt = NOW + 3;
    const valid = local.run({ topic: 'local', payload: JSON.stringify({
        kind: 'reading', id: PLATE, role: 'plate', t: validAt, temp: 24, reportedDps: { '1': '240' }
    }) + '\n' }, { now: validAt });
    assert.equal(valid.result[0][0].payload.data.dps.temp, 24, 'a matching valid raw DP 1 is accepted');
    assert.equal(local.flow.get('localSensors').plate, validAt);

    const batteryAt = validAt + 1;
    const batteryOnly = { kind: 'reading', id: PLATE, role: 'plate', t: batteryAt, temp: null,
        reportedDps: { '2': 'high' }, cached: false };
    const accepted = local.run({ topic: 'local', payload: JSON.stringify(batteryOnly) + '\n' }, { now: batteryAt });
    assert.equal(accepted.result[0][0].payload.data.dps.temp, undefined,
        'a report without DP 1 is not rejected by the temperature validator');
    assert.equal(local.flow.get('localSensors').plate, validAt,
        'battery-only reports do not advance temperature freshness');
});

test('invalid PIR follow-ups cancel completion and preserve collection for a later valid state', async t => {
    const tool = localSensorTool(t, [{
        get: () => ({ dps: { '101': 'pir' } }),
        pushes: [
            { after: 200, data: { dps: { '101': null } } },
            { after: 900, data: { dps: { '101': 'none' } } }
        ]
    }], { role: 'dev', id: 'pir-invalid-followup', pirDp: '101', dps: { '101': { code: 'pir_state' } } });
    await tool.advance(1600);
    assert.equal(tool.output().filter(line => line.kind === 'reading' || line.kind === 'error').length, 0);
    await tool.advance(800);
    const result = tool.output().find(line => line.kind === 'reading');
    assert.equal(result.reportedDps['101'], 'none');
    assert.equal(tool.output().some(line => line.kind === 'error'), false);
});

test('overlapping local sensor listeners share the per-device connection lock', async t => {
    const first = localSensorTool(t, [{}]);
    await first.advance(0);
    const second = localSensorTool(t, [{ get: () => ({ dps: { '1': '221', '2': '49' } }) }], { root: first.root });
    await second.advance(0);
    assert.equal(first.stats().active, 1);
    assert.equal(second.stats().instances.length, 0);
    assert.equal(first.stats().maxActive + second.stats().maxActive, 1);
});

test('two listeners serialize takeover of an expired wake lock', async t => {
    let second;
    let raced = false;
    const fsModule = new Proxy(fs, {
        get(target, property) {
            if (property === 'mkdirSync') return (directory, options) => {
                if (!raced && String(directory).endsWith('.takeover')) {
                    raced = true;
                    second.trigger();
                }
                return target.mkdirSync(directory, options);
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
        }
    });
    const first = localSensorTool(t, [{ get: () => ({ dps: { '1': '221', '2': '49' } }) }], {
        fsModule, autoBeacon: false
    });
    second = localSensorTool(t, [{ get: () => ({ dps: { '1': '222', '2': '50' } }) }], {
        root: first.root, autoBeacon: false
    });
    const lockDir = path.join(first.root, 'locks');
    const lockFile = path.join(lockDir, 'tuya-local-read-fixture-sensor.lock');
    fs.writeFileSync(lockFile, 'expired-owner');
    const takeover = lockFile + '.takeover';
    fs.mkdirSync(takeover);
    fs.writeFileSync(path.join(takeover, 'owner'), JSON.stringify({ pid: 2147483647, token: 'terminated-reader' }));
    const old = new Date(NOW - 60_000);
    fs.utimesSync(lockFile, old, old);
    first.trigger();
    await first.advance(0);
    await second.advance(0);
    await second.advance(500);
    assert.equal(raced, true);
    assert.equal(first.stats().instances.length + second.stats().instances.length, 1);
    assert.equal(first.stats().active + second.stats().active, 0);
    assert.equal(first.output().filter(line => line.kind === 'reading').length +
        second.output().filter(line => line.kind === 'reading').length, 1);
    assert.equal(fs.existsSync(takeover), false, 'the abandoned takeover gate is recovered and removed');
});

test('a sleeping sensor produces one final warning after the collection window without retrying', async t => {
    const tool = localSensorTool(t, [{}]);
    await tool.advance(5999);
    assert.equal(tool.output().filter(line => line.kind === 'error').length, 0,
        'the wake deadline limits retries, not the collection window');
    await tool.advance(1);
    const errors = tool.output().filter(line => line.kind === 'error');
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /no data \(read timed out\)/);
    assert.doesNotMatch(errors[0].error, /fixture-host|fixture-key|fixture-sensor/);
    const stats = tool.stats();
    assert.equal(stats.maxActive, 1);
    assert.equal(stats.active, 0);
    assert.equal(stats.disconnects, 1);
    assert.deepEqual(stats.listeners, [0]);
    assert.equal(stats.pendingTimers, 1);
});

test('unexpected errors use a generic safe diagnostic instead of free-form text', async t => {
    const tool = localSensorTool(t, [
        { connect: () => { throw Object.assign(new Error('local-key=fixture-key! host=fixture-host ipv6=2001:db8::1'), { code: 'PRIVATE_HOST_ERROR' }); } },
    ]);
    await tool.advance(0);
    const errors = tool.output().filter(line => line.kind === 'error');
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /device error/);
    assert.doesNotMatch(errors[0].error, /fixture-host|fixture-key|fixture-sensor|\[object Object\]|\{\}/);
    assert.equal(tool.stats().disconnects, 1);
});

test('constructor failures are caught and late get results cannot publish after cleanup', async t => {
    const constructor = localSensorTool(t, [{ construct: new Error('constructor contains fixture-key and fixture-host') }]);
    await constructor.advance(0);
    const errors = constructor.output().filter(line => line.kind === 'error');
    assert.equal(errors.length, 1);
    assert.match(errors[0].error, /sensor read failed \(device error\)/);
    assert.equal(constructor.stats().disconnects, 0);

    const late = localSensorTool(t, [{ getDelay: 6500, getResult: { dps: { '1': '221' } } }]);
    await late.advance(6500);
    assert.equal(late.output().filter(line => line.kind === 'reading').length, 0);
    assert.equal(late.output().filter(line => line.kind === 'error').length, 1);
    assert.equal(late.stats().pendingTimers, 1, 'late data cannot schedule a completion timer after cleanup');
});

test('local no-data leaves reading age unchanged and successful recovery clears warning throttling', () => {
    const gx = fixture();
    gx.local(reading(ACC, NOW, { temp: 24 }));
    gx.local(JSON.stringify({ kind: 'error', role: 'acc', error: 'no data (read timed out)' }) + '\n', NOW + 1000);
    assert.equal(gx.state('acc').lastData, NOW);
    assert.equal(gx.summary().accTemp, 24);
    gx.refreshView(NOW + DAY + 1);
    assert.equal(gx.summary().accTemp, null, 'staleness still follows the last actual reading');

    const local = loadLocalNode();
    const error = JSON.stringify({ kind: 'error', role: 'plate', error: {} }) + '\n';
    const first = local.run({ topic: 'local', payload: error }, { now: NOW });
    assert.match(first.warnings[0], /sensor read failed/);
    assert.doesNotMatch(first.warnings[0], /\[object Object\]|\{\}/);
    assert.deepEqual(local.run({ topic: 'local', payload: error }, { now: NOW + 10 * 60 * 1000 }).warnings, []);
    local.run({ topic: 'local', payload: reading(PLATE, NOW + 11 * 60 * 1000, { temp: 32 }) }, { now: NOW + 11 * 60 * 1000 });
    const afterRecovery = local.run({ topic: 'local', payload: error }, { now: NOW + 11 * 60 * 1000 + 1 });
    assert.match(afterRecovery.warnings[0], /sensor read failed/);
});

test('warning throttles are per sensor and only fresh valid readings recover them', () => {
    const local = loadLocalNode();
    const error = (id, role) => JSON.stringify({ kind: 'error', id, role, error: 'device error' }) + '\n';
    const plate = local.run({ topic: 'local', payload: error(PLATE, 'plate') }, { now: NOW });
    assert.equal(plate.warnings.length, 1);
    const acc = local.run({ topic: 'local', payload: error(ACC, 'acc') }, { now: NOW + 1 });
    assert.equal(acc.warnings.length, 1, 'a plate failure must not suppress accumulator warnings');

    const recoveredAccAt = NOW + 10 * 60 * 1000;
    local.run({ topic: 'local', payload: reading(ACC, recoveredAccAt, { temp: 24 }) }, { now: recoveredAccAt });
    assert.equal(local.run({ topic: 'local', payload: error(ACC, 'acc') }, { now: recoveredAccAt + 1 }).warnings.length, 1,
        'a fresh accumulator reading re-arms only its own warning');
    const cachedAt = NOW + 20 * 60 * 1000;
    local.run({ topic: 'local', payload: reading(PLATE, cachedAt, { temp: 32, cached: true }) }, { now: cachedAt });
    const stillThrottledAt = NOW + 29 * 60 * 1000;
    assert.equal(local.run({ topic: 'local', payload: error(PLATE, 'plate') }, { now: stillThrottledAt }).warnings.length, 0,
        'a cached replay must not count as plate recovery');
    const recoveredPlateAt = NOW + 32 * 60 * 1000;
    local.run({ topic: 'local', payload: reading(PLATE, recoveredPlateAt, { temp: 33 }) }, { now: recoveredPlateAt });
    assert.equal(local.run({ topic: 'local', payload: error(PLATE, 'plate') }, { now: recoveredPlateAt + 1 }).warnings.length, 1,
        'a fresh valid plate temperature re-arms the plate warning');
});

test('hp-local-sensor-retry OFF matches the master battery-only PIR reader and warning contract', async t => {
    const id = 'pir-battery-only-off';
    const pirSeenAt = NOW - 10000;
    const initialLast = { [id]: { t: pirSeenAt, role: 'dev', id, dps: { '101': 'pir', '2': 'middle' },
        reportedDps: { '101': 'pir' }, pirSeenAt } };
    const masterGolden = {
        reading: { role: 'dev', dps: { '2': 'high', '101': 'pir' }, reportedDps: { '2': 'high' },
            pirSeenAt, cached: false, temp: null, hum: null, bat: null },
        warnings: [['Heat pump local sensors: dev: device error'], []]
    };
    const replay = async flags => {
        const enabled = flags?.['hp-local-sensor-retry']?.enabled === true;
        const tool = localSensorTool(t, [{ get: () => ({ dps: { '2': 'high' } }) }], {
            role: 'dev', id, pirDp: '101', dps: { '101': { code: 'pir_state' }, '2': { code: 'battery_state' } },
            initialLast, enabled
        });
        await tool.advance(6000);
        const line = tool.output().find(item => item.kind === 'reading' && !item.cached);
        const local = loadNode('46 Heat pump local sensors.js');
        local.global.set('featureFlags', flags);
        const error = JSON.stringify({ kind: 'error', id, role: 'dev', error: 'device error' }) + '\n';
        const first = local.run({ topic: 'local', payload: error }, { now: NOW });
        local.run({ topic: 'local', payload: reading(id, line.t, line) }, { now: line.t });
        const stillThrottled = local.run({ topic: 'local', payload: error }, { now: line.t + 1 });
        return {
            reading: line && { role: line.role, dps: line.dps, reportedDps: line.reportedDps,
                pirSeenAt: line.pirSeenAt, cached: line.cached, temp: line.temp, hum: line.hum, bat: line.bat },
            warnings: [first.warnings, stillThrottled.warnings]
        };
    };
    // Golden behavior is from origin/master 4be8b0cdf4a922cc51b3f3d9ee4d66aa764f2eda.
    await assertFlagOffMatchesMaster('hp-local-sensor-retry', masterGolden, replay);
});

test('hp-local-sensor-retry OFF preserves the master cache replay and global warning throttle', async t => {
    const cachedAt = NOW - 5000;
    const initialLast = { [PLATE]: { t: cachedAt, role: 'plate', id: PLATE, temp: 25, dps: { '1': null } } };
    const masterGolden = { cached: { t: cachedAt, temp: 25, raw: null }, outputs: 1,
        warnings: [['Heat pump local sensors: plate: device error'], [], []] };
    const replay = async flags => {
        const tool = localSensorTool(t, [], { id: PLATE, autoBeacon: false, initialLast, enabled: false });
        const cached = tool.output().find(line => line.kind === 'reading');
        const local = loadNode('46 Heat pump local sensors.js');
        local.global.set('featureFlags', flags);
        const first = local.run({ topic: 'local', payload: JSON.stringify({ kind: 'error', id: PLATE, role: 'plate', error: 'device error' }) + '\n' }, { now: NOW });
        const output = local.run({ topic: 'local', payload: reading(PLATE, cached.t, cached) }, { now: cached.t });
        const second = local.run({ topic: 'local', payload: JSON.stringify({ kind: 'error', id: ACC, role: 'acc', error: 'device error' }) + '\n' }, { now: cached.t + 1 });
        local.run({ topic: 'local', payload: reading(ACC, cached.t + 2, { temp: 24 }) }, { now: cached.t + 2 });
        const third = local.run({ topic: 'local', payload: JSON.stringify({ kind: 'error', id: PLATE, role: 'plate', error: 'device error' }) + '\n' }, { now: cached.t + 3 });
        return {
            cached: { t: cached.t, temp: cached.temp, raw: cached.dps['1'] },
            outputs: output.result[0].length,
            warnings: [first.warnings, second.warnings, third.warnings]
        };
    };
    // Golden behavior is from origin/master 4be8b0cdf4a922cc51b3f3d9ee4d66aa764f2eda.
    await assertFlagOffMatchesMaster('hp-local-sensor-retry', masterGolden, replay);

    const enabled = localSensorTool(t, [], { id: PLATE, autoBeacon: false, initialLast, enabled: true });
    assert.equal(enabled.output().some(line => line.kind === 'reading'), false,
        'the enabled reader rejects a cached temperature inconsistent with raw DP 1');
    assert.equal(enabled.output().find(line => line.kind === 'error').error, 'invalid cached temperature');
});

test('battery-only PIR readings remain cached without advancing freshness or clearing warnings', async t => {
    const id = 'pir-battery-only-on';
    const pirSeenAt = NOW - 10000;
    const tool = localSensorTool(t, [{ get: () => ({ dps: { '2': 'high' } }) }], {
        role: 'dev', id, pirDp: '101', dps: { '101': { code: 'pir_state' }, '2': { code: 'battery_state' } },
        initialLast: { [id]: { t: pirSeenAt, role: 'dev', id, dps: { '101': 'pir', '2': 'middle' },
            reportedDps: { '101': 'pir' }, pirSeenAt } }
    });
    await tool.advance(6000);
    const battery = tool.output().find(line => line.kind === 'reading' && !line.cached);
    assert.ok(battery, JSON.stringify(tool.output()));
    assert.equal(battery.reportedDps['2'], 'high');
    assert.equal(battery.dps['2'], 'high');
    assert.equal(battery.dps['101'], 'pir', 'the previous PIR state remains cached');
    assert.equal(battery.pirSeenAt, pirSeenAt, 'a battery report does not advance PIR freshness');
    assert.equal(JSON.parse(fs.readFileSync(path.join(tool.root, 'last.json'), 'utf8'))[id].pirSeenAt, pirSeenAt);

    const local = loadLocalNode();
    const error = JSON.stringify({ kind: 'error', id, role: 'dev', error: 'device error' }) + '\n';
    assert.equal(local.run({ topic: 'local', payload: error }, { now: NOW }).warnings.length, 1);
    local.run({ topic: 'local', payload: reading(id, battery.t, battery) }, { now: battery.t });
    assert.equal(local.run({ topic: 'local', payload: error }, { now: battery.t + 1 }).warnings.length, 0,
        'a battery-only report does not clear the PIR warning');

    local.run({ topic: 'local', payload: reading(id, battery.t + 1000, {
        role: 'dev', pirDp: '101', reportedDps: { '101': 'none' }
    }) }, { now: battery.t + 1000 });
    assert.equal(local.run({ topic: 'local', payload: error }, { now: battery.t + 1001 }).warnings.length, 1,
        'only a fresh valid PIR state clears and re-arms the warning');
});

test('invalid temperature DPs never publish or refresh heat-pump freshness; genuine zero recovers warnings', async t => {
    const invalidValues = [null, '', true, false, 'not-a-temperature'];
    const gx = fixture();
    gx.local(reading(PLATE, NOW, { temp: 18 }));
    const original = { ...gx.state('plate') };
    const warnings = loadLocalNode();
    const errorLine = JSON.stringify({ kind: 'error', id: PLATE, role: 'plate', error: 'no data (read timed out)' }) + '\n';
    assert.equal(warnings.run({ topic: 'local', payload: errorLine }, { now: NOW }).warnings.length, 1);

    for (const [index, value] of invalidValues.entries()) {
        const tool = localSensorTool(t, [{ get: () => ({ dps: { '1': value, '2': '50' } }) }], { role: 'plate', id: PLATE });
        await tool.advance(6000);
        const output = tool.output();
        assert.equal(output.filter(line => line.kind === 'reading').length, 0, JSON.stringify(value));
        assert.equal(output.filter(line => line.kind === 'error').length, 1, JSON.stringify(value));
        if (index === 0) {
            const failure = JSON.stringify(output.find(line => line.kind === 'error')) + '\n';
            gx.local(failure, NOW + 6000);
            assert.equal(gx.state('plate').lastData, original.lastData);
            assert.equal(gx.state('plate').lastTempAt, original.lastTempAt);
            assert.equal(gx.summary().plateTemp, 18);
            assert.equal(warnings.run({ topic: 'local', payload: failure }, { now: NOW + 1 }).warnings.length, 0,
                'an invalid reading cannot clear a throttled warning');
        }
    }

    const zero = localSensorTool(t, [{ get: () => ({ dps: { '1': 0, '2': '50' } }) }], { role: 'plate', id: PLATE });
    await zero.advance(500);
    const validZero = zero.output().find(line => line.kind === 'reading');
    assert.ok(validZero);
    assert.equal(validZero.temp, 0);
    gx.local(JSON.stringify(validZero) + '\n', validZero.t);
    assert.equal(gx.state('plate').lastTempAt, validZero.t);
    assert.equal(gx.summary().plateTemp, 0);
    warnings.run({ topic: 'local', payload: JSON.stringify(validZero) + '\n' }, { now: validZero.t });
    assert.equal(warnings.run({ topic: 'local', payload: errorLine }, { now: validZero.t + 1 }).warnings.length, 1,
        'a valid zero-degree report is accepted and re-arms the warning');
});
