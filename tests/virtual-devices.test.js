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
