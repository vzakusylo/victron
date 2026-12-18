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

const NOW = Date.parse('2026-11-16T19:00:00Z');
const DAY = 24 * 3600000;
// Routing IDs recognized by 44 and 46; the stub supplies all readings and never runs either exec.
const ACC = 'bfe0dd97b76a98f454a8bt';
const PLATE = 'bfe949ce996182ffb9b1zl';
const LOCAL_TOOL = fs.readFileSync(path.join(__dirname, '..', 'tools', 'tuya-local-sensors.js'), 'utf8');

function localSensorTool(t, behaviors, {
    root: sharedRoot, role = 'plate', id = 'fixture-sensor', pirDp, fsModule = require('fs'), autoBeacon = true
} = {}) {
    const root = sharedRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'tuya-local-sensor-test-'));
    if (!sharedRoot) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const keys = path.join(root, 'keys.json');
    const last = path.join(root, 'last.json');
    const lockDir = path.join(root, 'locks');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(keys, JSON.stringify({ [id]: { role, key: 'fixture-key', ...(pirDp ? { pirDp } : {}) } }));
    fs.writeFileSync(last, JSON.stringify({}));

    const beaconKey = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();
    const cipher = crypto.createCipheriv('aes-128-ecb', beaconKey, null);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify({ gwId: id, ip: 'fixture-host', version: '3.3' })), cipher.final()]);
    const beacon = Buffer.concat([Buffer.from('000055aa', 'hex'), Buffer.alloc(16), encrypted, Buffer.alloc(8)]);
    let now = NOW, timerId = 0, instanceIndex = 0, active = 0, maxActive = 0, disconnects = 0;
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
            argv: ['node', 'tuya-local-sensors.js', '60'],
            env: { TUYAPI: 'fixture-tuyapi', TUYA_LOCAL_KEYS: keys, TUYA_LOCAL_LAST: last,
                TUYA_LOCAL_LOCK_DIR: lockDir, TUYA_EVENT_DIR: path.join(root, 'events') },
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

function fixture({ cloudEnabled = false } = {}) {
    const state = loadHeatPumpState();
    const cloudFile = '44 Heat pump cloud sensors.js';
    const cloud = loadNode(cloudFile, cloudEnabled
        ? readSource(cloudFile).replace('const CLOUD_ENABLED = false;', 'const CLOUD_ENABLED = true;')
        : undefined);
    const local = loadNode('46 Heat pump local sensors.js');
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
        refreshView: now => state.run({ topic: 'hp', payload: { state: 'DISCONNECTED' } }, { now })
    };
}

function reading(id, t, fields = {}) {
    return JSON.stringify({ kind: 'reading', id, t, ...fields }) + '\n';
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
    await tool.advance(3000);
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
});

test('a sleeping sensor produces one final warning without retrying beyond its wake deadline', async t => {
    const tool = localSensorTool(t, [{}]);
    await tool.advance(3000);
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

    const late = localSensorTool(t, [{ getDelay: 3500, getResult: { dps: { '1': '221' } } }]);
    await late.advance(3500);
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

    const local = loadNode('46 Heat pump local sensors.js');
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
    const local = loadNode('46 Heat pump local sensors.js');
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
