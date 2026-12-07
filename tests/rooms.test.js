const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadNode } = require('./harness');

const now = Date.UTC(2026, 11, 3);
const minute = 60_000;

test('Rooms orders sensors, attaches humidity, and ages real samples', () => {
    const node = loadNode('71 Rooms model.js');
    const env = { VICTRON_ROOM_ORDER: 'bed' };
    const run = (topic, payload, offset = 0) =>
        node.run({ topic, payload }, { now: now + offset, env }).result[0].payload.rooms;
    const sensor = (key, name, value, t) => ({ key: key + ':Temperature', name, value, t });
    const payload = {
        devices: [{ id: 'bed', name: 'Bedroom', values: [{ k: 'Humidity', v: '53 %' }] }],
        temperatureSensors: [sensor('attic', 'Attic', 18, now), sensor('bed', 'Bedroom', 20, now),
            sensor('air-monitor', 'Air', 21, now)]
    };
    assert.deepEqual(run('model', payload).map(r => r.name), ['Bedroom', 'Air', 'Attic']);
    payload.temperatureSensors[1] = sensor('bed', 'Bedroom', 21, now + 5 * minute);
    const [bed] = run('model', payload, 5 * minute);
    assert.equal(bed.trend, 1);
    assert.equal(bed.humidity, '53 %');
    assert.equal(run('rooms-tick', null, 20 * minute)[0].stale, false);
    const [stale] = run('rooms-tick', null, 20 * minute + 1);
    assert.equal(stale.stale, true);
    assert.equal(stale.trend, null);
});

test('Rooms skips offline Smart Life catalogue entries without a temperature but keeps real readings', () => {
    const devices = loadNode('50 Devices model.js');
    const rooms = loadNode('71 Rooms model.js');
    const names = ['EV Charger', 'In inverter', 'Leaf', 'MakeSkyBlue-MPPT', 'Out inverter', 'Temp hp', 'Bedroom'];
    const meta = Object.fromEntries(names.map((name, i) => [`device-${i}`, {
        name, cloudOnline: name === 'Bedroom', dps: { 1: { code: 'temp_current', scale: 1 } }
    }]));
    const poll = { 'device-5': { t: now - 60 * minute, dps: { 1: 240 } } };
    const { result: [model] } = devices.run({ topic: 'read', payload:
        `@@META\n${JSON.stringify(meta)}\n@@ROOM_EXCLUSIONS\n[]\n@@POLL\n${JSON.stringify(poll)}`
    }, { now });
    assert.equal(model.payload.devices.filter(d => d.group === 'smartlife-off').length, 6);
    assert.equal(model.payload.temperatureSensors.filter(s => s.key.startsWith('device-')).length, names.length);
    const { result: [{ payload }] } = rooms.run(model, { now });
    assert.deepEqual(payload.rooms.filter(r => r.id.startsWith('device-')).map(r => [r.name, r.value]), [
        ['Bedroom', null], ['Temp hp', 24]
    ]);
});

test('Rooms only writes allowed, observed switches and confirms from device feedback', () => {
    const node = loadNode('71 Rooms model.js');
    const run = (topic, payload, offset = 0) => node.run({ topic, payload }, {
        now: now + offset, env: { VICTRON_VOKSEN_SWITCH_DPS: '7,9,11,13' }
    });
    const set = (p, offset) => run('rooms-set', p, offset);
    for (const p of [{ switch: 5, on: true }, { switch: 1, on: 'true' }, { switch: 1, on: true, dps: 7 }]) {
        assert.equal(set(p).result, null);
        assert.match(set(p).warnings[0], /rejected/);
    }
    assert.equal(set({ switch: 2, on: true }).result[1], null);
    run('rooms-status', { state: 'CONNECTED' });
    assert.equal(set({ switch: 2, on: true }).result[1], null, 'no reported state yet');
    run('rooms-data', { data: { dps: { 7: true, 9: false, 11: true, 13: false } } });
    const [waiting, write] = set({ switch: 2, on: true }).result;
    assert.deepEqual(write.payload, { operation: 'SET', dps: 9, set: true });
    assert.deepEqual(waiting.payload.heater.states, [true, false, true, false]);
    assert.equal(set({ switch: 1, on: false }).result[1], null, 'pending write cannot be replaced');
    const [confirmed] = run('rooms-data', { data: { dps: { 9: true } } }).result;
    assert.match(confirmed.payload.heater.result, /Switch 2 on confirmed/);
    set({ switch: 1, on: false });
    assert.match(run('rooms-tick', null, 15_000).result[0].payload.heater.result, /no matching/);
    const [offline] = run('rooms-status', { state: 'DISCONNECTED' }, 15_001).result;
    assert.deepEqual(offline.payload.heater.states, [null, null, null, null]);
    assert.equal(set({ switch: 2, on: false }, 15_001).result[1], null);
});
