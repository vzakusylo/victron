const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode } = require('./harness');

test('the virtual boiler uses Victron WaterHeater temperature type', () => {
    const boiler = require('../flows.json').find(node => node.id === 'virtual_boiler_temperature');
    assert.equal(boiler.device, 'temperature');
    assert.equal(boiler.temperature_type, 5);
});

const now = Date.parse('2026-12-06T12:00:00Z');
const air = { key: 'air-monitor:Temperature', value: 21.4, t: now };
const temperature = Temperature => ({ payload: { Temperature } });

test('a live Qingping temperature with a slow device clock reaches the virtual device', () => {
    const receiver = loadNode('52 Air monitor.js');
    const devices = loadNode('50 Devices model.js');
    const rooms = loadNode('71 Rooms model.js');
    const virtual = loadNode('74 Virtual devices.js');
    const topic = 'qingping/020000000001/up';
    const report = (type, timestamp, values, at) => receiver.run({
        topic, payload: { type, sensorData: [{ timestamp: timestamp / 1000, ...values }] }
    }, { now: at });
    const publish = at => {
        devices.flow.set('airMonitor', receiver.flow.get('airMonitor'));
        const model = devices.run({ topic: 'read', payload: '@@ROOM_EXCLUSIONS\n[]' }, { now: at, env: { VICTRON_AIR_MONITOR_MAC: '020000000001' } }).result[0];
        const view = rooms.run(model, { now: at }).result[0];
        return virtual.run(view, { now: at }).result;
    };
    const slowClock = now - 3_600_000;
    report('17', slowClock - 1000, { temperature: 19 }, now - 1000);
    assert.equal(publish(now - 1000)[0], null, 'historical backlog does not become fresh');
    report('12', slowClock, { temperature: 21.4 }, now);
    const output = publish(now);
    assert.deepEqual(output[0], temperature(21.4));
    assert.equal(output[3].payload[0].at, now);

    const expired = now + 900_001;
    report('12', slowClock, { temperature: 21.4 }, expired);
    report('12', slowClock + 1000, { humidity: 42 }, expired);
    receiver.run({ topic, payload: { type: '13' } }, { now: expired });
    assert.equal(publish(expired)[0], null, 'replay, humidity and heartbeat do not refresh temperature');
});

function fixture() {
    const node = loadNode('74 Virtual devices.js');
    const hp = { state: 'CONNECTED', dps: { '103': '-2.5', '108': 48 },
        dpObservedAt: { '103': now, '108': now } };
    node.flow.set('heatPump', { hp });
    const sample = (rooms, at = now) => node.run({ payload: { rooms } }, { now: at }).result;
    return { hp, sample, run: (rooms, at) => sample(rooms, at).slice(0, 3) };
}

test('routes each temperature and throttles independently for ten seconds', () => {
    const { hp, run } = fixture();
    hp.dpObservedAt['108'] = now + 1;
    assert.deepEqual(run([air]), [temperature(21.4), temperature(-2.5), null]);
    assert.deepEqual(run([air], now + 1), [null, null, temperature(48)]);
    assert.deepEqual(run([air], now + 9999), [null, null, null]);
    assert.deepEqual(run([air], now + 10000), [temperature(21.4), temperature(-2.5), null]);
});

test('ignores stale, missing, unconfigured and non-finite samples', () => {
    const { hp, run } = fixture();
    hp.dpObservedAt['103'] = now - 180001;
    hp.dps['108'] = NaN;
    assert.deepEqual(run([{ ...air, t: now - 900001 }, { ...air, key: 'other:Temperature' }]), [null, null, null]);
    hp.state = 'DISCONNECTED';
    hp.dpObservedAt['103'] = now;
    hp.dps['108'] = 48;
    assert.deepEqual(run([{ ...air, value: NaN }]), [null, null, null]);
});

test('gives Influx the original sample times and invalidates a disconnected pump', () => {
    const { hp, sample } = fixture();
    hp.state = 'DISCONNECTED';
    const batch = sample([air])[3];
    assert.equal(batch.topic, 'influx-temperatures');
    assert.deepEqual(batch.payload.map(({ key, value, at }) => [key, value, at]), [
        ['air', 21.4, now], ['outdoor', null, now], ['boiler', null, now]
    ]);
});
