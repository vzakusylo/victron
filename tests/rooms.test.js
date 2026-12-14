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

function heaterHarness({ dps = '7,9,11,13', states = [false, false, false, false], outdoor = -2,
    outHeld = false, includeHeld = true } = {}) {
    const flowData = { dhwView: { at: now, outAvg: outdoor, ...(includeHeld && { outHeld }) } };
    const flow = { get: key => flowData[key], set: (key, value) => { flowData[key] = value; } };
    const node = loadNode('71 Rooms model.js', undefined, flow);
    const env = { VICTRON_VOKSEN_SWITCH_DPS: dps };
    const run = (topic, payload, offset = 0, { refresh = true } = {}) => {
        const at = now + offset;
        if (refresh && flowData.dhwView) flowData.dhwView.at = at;
        return node.run({ topic, payload }, { now: at, env });
    };
    const report = (values, offset = 0, opts) => run('rooms-data', { data: { dps: Object.fromEntries(
        Object.entries(values).map(([index, value]) => [dps.split(',')[Number(index)].trim(), value])) } }, offset, opts);
    const connect = (offset = 0) => run('rooms-status', { state: 'CONNECTED' }, offset);
    const setOutdoor = (offset, value, held = false) => {
        flowData.dhwView = { at: now + offset, outAvg: value, outHeld: held };
    };
    connect();
    report(Object.fromEntries(states.map((state, index) => [index, state])));
    return { node, run, report, connect, setOutdoor, flowData };
}

const heaterWrite = call => call.result?.[1]?.payload;
const heaterStates = call => call.result?.[0]?.payload.heater.states;

test('Rooms rejects invalid commands and never writes the fourth configured DP', () => {
    const h = heaterHarness({ states: [true, false, false, false] });
    for (const p of [{ switch: 5, on: true }, { switch: 1, on: 'true' }, { switch: 1, on: true, dps: 7 }]) {
        assert.equal(h.run('rooms-set', p).result, null);
        assert.match(h.run('rooms-set', p).warnings[0], /rejected/);
    }
    assert.match(h.report({ 3: true }).warnings[0], /Switch 4/);
    assert.deepEqual(h.report({ 3: true }).warnings, [], 'Switch 4 warning is logged only once');
    for (const on of [true, false]) {
        const call = h.run('rooms-set', { switch: 4, on });
        assert.equal(heaterWrite(call), undefined);
        assert.match(call.result[0].payload.heater.result, /Switch 4 is never commanded/);
    }
    const transition = h.run('rooms-tick', null, 600_000);
    assert.deepEqual(heaterWrite(transition), { operation: 'SET', dps: 7, set: false });
    assert.notEqual(heaterWrite(transition).dps, 13);
});

test('Rooms anchors mode and dwell on the first observed state and classifies initial temperatures', () => {
    for (const [outdoor, mode] of [[-9, 3], [-8.999, 2], [0, 2], [0.001, 1]]) {
        const h = heaterHarness({ outdoor });
        assert.equal(heaterWrite(h.run('rooms-tick', null, 599_999)), undefined, 'dwell is not rounded up');
        const call = h.run('rooms-tick', null, 600_000);
        assert.deepEqual(heaterWrite(call), { operation: 'SET', dps: [7, 9, 11][mode - 1], set: true });
        assert.deepEqual(heaterStates(call), [false, false, false, false], 'command issuance is not feedback');
    }
});

test('Rooms applies cold-entry and warm-release hysteresis bands, including direct jumps', () => {
    const cases = [
        [1, -8.999, 2], [1, -9, 3], [1, 0, 2], [1, 0.001, 1],
        [2, -8.999, 2], [2, -9, 3], [2, 1, 2], [2, 1.001, 1],
        [3, -8, 3], [3, -7.999, 2], [3, 1, 2], [3, 1.001, 1]
    ];
    for (const [mode, outdoor, target] of cases) {
        const states = [false, false, false, false];
        states[mode - 1] = true;
        const h = heaterHarness({ states, outdoor });
        const call = h.run('rooms-tick', null, 600_000);
        if (target === mode) assert.equal(heaterWrite(call), undefined, `mode ${mode} is stable at ${outdoor}`);
        else {
            assert.deepEqual(heaterWrite(call), { operation: 'SET', dps: [7, 9, 11][mode - 1], set: false });
            const make = h.report({ [mode - 1]: false }, 600_001);
            assert.deepEqual(heaterWrite(make), { operation: 'SET', dps: [7, 9, 11][target - 1], set: true });
            const done = h.report({ [target - 1]: true }, 600_002);
            assert.deepEqual(heaterStates(done).slice(0, 3), [0, 1, 2].map(index => index === target - 1));
        }
    }
    const h = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    const off = h.run('rooms-tick', null, 600_000);
    assert.deepEqual(heaterWrite(off), { operation: 'SET', dps: 7, set: false });
    const make = h.report({ 0: false }, 600_001);
    assert.deepEqual(heaterWrite(make), { operation: 'SET', dps: 11, set: true }, 'jumps directly from mode 1 to mode 3');
    const done = h.report({ 2: true }, 600_002);
    assert.deepEqual(heaterStates(done).slice(0, 3), [false, false, true]);
    assert.equal(heaterWrite(h.run('rooms-tick', null, 1_200_001)), undefined, 'handoff remains one change');
    assert.equal(heaterWrite(h.run('rooms-tick', null, 1_200_002)), undefined, 'cold mode remains selected');

    const changed = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(changed.run('rooms-tick', null, 600_000)),
        { operation: 'SET', dps: 7, set: false });
    changed.setOutdoor(600_001, 10);
    const restore = changed.report({ 0: false }, 600_001);
    assert.deepEqual(heaterWrite(restore), { operation: 'SET', dps: 7, set: true },
        'reselects from the latest average and the last established mode before making');
    assert.deepEqual(heaterStates(changed.report({ 0: true }, 600_002)).slice(0, 3), [true, false, false]);
});

test('Rooms freezes automatic and manual switching for invalid, missing, stale, or held snapshots', () => {
    const snapshots = [
        undefined,
        { at: now, outHeld: false },
        { at: now, outAvg: Number.NaN, outHeld: false },
        { at: now, outAvg: -10 },
        { at: now, outAvg: -10, outHeld: true },
        { at: now - 300_001, outAvg: -10, outHeld: false }
    ];
    for (const snapshot of snapshots) {
        const h = heaterHarness({ states: [true, false, false, false] });
        h.flowData.dhwView = snapshot;
        assert.equal(heaterWrite(h.run('rooms-tick', null, 600_000, { refresh: false })), undefined);
        const manual = h.run('rooms-set', { switch: 2, on: true }, 600_001, { refresh: false });
        assert.equal(heaterWrite(manual), undefined);
    }
    for (const [outdoor, held, hasHold] of [[-10, true, true], [null, false, true], [-10, false, false]]) {
        const h = heaterHarness({ states: [true, false, false, false], outdoor, outHeld: held, includeHeld: hasHold });
        assert.equal(heaterWrite(h.run('rooms-tick', null, 600_000)), undefined);
    }
});

test('Rooms rechecks the hold between off confirmation and make, then resumes the handoff', () => {
    const h = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(h.run('rooms-tick', null, 600_000)), { operation: 'SET', dps: 7, set: false });
    h.setOutdoor(600_001, -10, true);
    const held = h.report({ 0: false }, 600_001);
    assert.equal(heaterWrite(held), undefined);
    assert.deepEqual(heaterStates(held), [false, false, false, false]);
    h.setOutdoor(600_002, -10, false);
    assert.deepEqual(heaterWrite(h.run('rooms-tick', null, 600_002)), { operation: 'SET', dps: 11, set: true });
});

test('Rooms finalizes target-on feedback during a hold and starts the next dwell at confirmation', () => {
    const h = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(h.run('rooms-set', { switch: 2, on: true }, 600_000)),
        { operation: 'SET', dps: 7, set: false });
    assert.deepEqual(heaterWrite(h.report({ 0: false }, 600_001)), { operation: 'SET', dps: 9, set: true });
    h.setOutdoor(600_002, -10, true);
    const partial = h.report({ 0: false, 1: true, 2: null }, 600_002);
    assert.equal(heaterWrite(partial), undefined);
    assert.equal(partial.result[0].payload.heater.busy, true,
        'a matching target report cannot finalize while another relay is unknown');
    const confirmed = h.report({ 0: false, 1: true, 2: false }, 600_003);
    assert.equal(heaterWrite(confirmed), undefined);
    assert.equal(confirmed.result[0].payload.heater.busy, false);
    assert.match(confirmed.result[0].payload.heater.result, /paused for 2 hours/);
    assert.equal(heaterWrite(h.run('rooms-set', { switch: 3, on: true }, 1_200_002, { refresh: false })), undefined);
    assert.match(h.run('rooms-tick', null, 1_200_002, { refresh: false }).result[0].payload.heater.result,
        /dwell is active/);
    h.setOutdoor(1_200_003, -10);
    assert.deepEqual(heaterWrite(h.run('rooms-set', { switch: 3, on: true }, 1_200_003)),
        { operation: 'SET', dps: 9, set: false });
});

test('Rooms manual mode changes serialize observed relays, pause automation, and preserve one-hot state', () => {
    const h = heaterHarness({ states: [true, false, true, false], outdoor: -10 });
    const first = h.run('rooms-set', { switch: 2, on: true }, 600_000);
    assert.deepEqual(heaterWrite(first), { operation: 'SET', dps: 7, set: false });
    assert.deepEqual(heaterStates(first), [true, false, true, false]);
    assert.equal(heaterWrite(h.run('rooms-set', { switch: 1, on: false }, 600_001)), undefined, 'outstanding SET blocks writes');
    const second = h.report({ 0: false }, 600_002);
    assert.deepEqual(heaterWrite(second), { operation: 'SET', dps: 11, set: false });
    const third = h.report({ 2: false }, 600_003);
    assert.deepEqual(heaterWrite(third), { operation: 'SET', dps: 9, set: true });
    const done = h.report({ 1: true }, 600_004);
    assert.deepEqual(heaterStates(done), [false, true, false, false]);
    assert.match(done.result[0].payload.heater.result, /paused for 2 hours/);
    assert.equal(heaterWrite(h.run('rooms-tick', null, 7_800_003)), undefined, 'manual pause has not elapsed');
    assert.deepEqual(heaterWrite(h.run('rooms-tick', null, 7_800_004)), { operation: 'SET', dps: 9, set: false });
});

test('Rooms manual OFF records the observed mode when the kept relay also turns off', () => {
    const h = heaterHarness({ states: [true, false, true, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(h.run('rooms-set', { switch: 1, on: false }, 600_000)),
        { operation: 'SET', dps: 7, set: false });
    h.setOutdoor(600_001, -10, true);
    const done = h.report({ 0: false, 2: false }, 600_001);
    assert.equal(heaterWrite(done), undefined);
    assert.deepEqual(heaterStates(done), [false, false, false, false]);
    assert.equal(done.result[0].payload.heater.busy, false);
    assert.equal(h.node.context.get('heater').mode, null);
    assert.equal(h.node.context.get('heater').autoPauseUntil, now + 600_001 + 2 * 60 * minute);
});

test('Rooms starts a second manual change only at the confirmed-change dwell deadline', () => {
    const h = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(h.run('rooms-set', { switch: 2, on: true }, 600_000)),
        { operation: 'SET', dps: 7, set: false });
    assert.deepEqual(heaterWrite(h.report({ 0: false }, 600_001)), { operation: 'SET', dps: 9, set: true });
    h.report({ 1: true }, 600_002);
    const early = h.run('rooms-set', { switch: 3, on: true }, 1_200_001);
    assert.equal(heaterWrite(early), undefined);
    assert.match(early.result[0].payload.heater.result, /10-minute heater dwell/);
    const eligible = h.run('rooms-set', { switch: 3, on: true }, 1_200_002);
    assert.deepEqual(heaterWrite(eligible), { operation: 'SET', dps: 9, set: false });
});

test('Rooms preserves manual pause through disconnect and still enforces reconnect dwell', () => {
    const h = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(h.run('rooms-set', { switch: 2, on: true }, 600_000)),
        { operation: 'SET', dps: 7, set: false });
    h.report({ 0: false }, 600_001);
    h.report({ 1: true }, 600_002);
    h.run('rooms-status', { state: 'DISCONNECTED' }, 6_000_000);
    h.connect(7_000_000);
    h.report({ 0: false, 1: true, 2: false }, 7_000_001);
    assert.equal(heaterWrite(h.run('rooms-tick', null, 7_600_001)), undefined,
        'the reconnect dwell has elapsed but the preserved manual pause has not');
    assert.deepEqual(heaterWrite(h.run('rooms-tick', null, 7_800_002)),
        { operation: 'SET', dps: 9, set: false });

    const reconnect = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(reconnect.run('rooms-set', { switch: 2, on: true }, 600_000)),
        { operation: 'SET', dps: 7, set: false });
    reconnect.report({ 0: false }, 600_001);
    reconnect.report({ 1: true }, 600_002);
    reconnect.run('rooms-status', { state: 'DISCONNECTED' }, 7_900_000);
    reconnect.connect(7_901_000);
    reconnect.report({ 0: false, 1: true, 2: false }, 7_901_001);
    reconnect.setOutdoor(8_500_000, 10);
    assert.equal(heaterWrite(reconnect.run('rooms-tick', null, 8_501_000)), undefined,
        'reconnect dwell blocks automatic switching even after manual pause expires');
    assert.deepEqual(heaterWrite(reconnect.run('rooms-tick', null, 8_501_001)),
        { operation: 'SET', dps: 9, set: false });
});

test('Rooms does not write with unknown relays, disconnected heater, invalid mapping, or an unconfirmed timeout', () => {
    const unknown = heaterHarness({ states: [false, false, false, false], outdoor: -10 });
    unknown.report({ 0: true, 1: null });
    assert.equal(heaterWrite(unknown.run('rooms-tick', null, 600_000)), undefined);

    const disconnected = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    disconnected.run('rooms-status', { state: 'DISCONNECTED' }, 1_000);
    assert.equal(heaterWrite(disconnected.run('rooms-tick', null, 600_000)), undefined,
        'automatic writes remain disabled while disconnected');
    disconnected.connect(601_000);
    disconnected.report({ 0: true, 1: false, 2: false }, 602_000);
    assert.equal(heaterWrite(disconnected.run('rooms-tick', null, 1_201_999)), undefined);
    assert.deepEqual(heaterWrite(disconnected.run('rooms-tick', null, 1_202_000)), { operation: 'SET', dps: 7, set: false });

    const invalid = heaterHarness({ dps: '7,7,11,13', states: [true, false, false, false], outdoor: -10 });
    assert.equal(heaterWrite(invalid.run('rooms-tick', null, 600_000)), undefined);
    assert.deepEqual(heaterStates(invalid.run('rooms-tick', null, 600_001)), [null, null, null, null]);

    const timeout = heaterHarness({ states: [true, false, false, false], outdoor: -10 });
    assert.deepEqual(heaterWrite(timeout.run('rooms-set', { switch: 2, on: true }, 600_000)),
        { operation: 'SET', dps: 7, set: false });
    const resync = timeout.run('rooms-tick', null, 615_000);
    assert.deepEqual(resync.result[1].payload, { operation: 'GET', schema: true });
    assert.deepEqual(heaterStates(resync), [null, null, null, null]);
    assert.equal(heaterWrite(timeout.report({ 0: true, 1: false, 2: false }, 615_001)), undefined);
});
