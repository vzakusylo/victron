const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { loadNode } = require('./harness');
const flows = require('../flows.json');

function model() {
    const node = loadNode('69 Anenji inverter.js');
    return (topic, payload, now, extra) => {
        const call = node.run({ topic, payload, ...extra }, { now });
        const [result = null, command = null] = call.result || [];
        return { ...call, result, command };
    };
}

test('parses only recognized state topics and rejects malformed readings', () => {
    const run = model();
    assert.equal(run('solar_assistant/inverter_1/pv_power/set', '30', 0).result, null);
    assert.equal(run('solar_assistant/inverter_1/unknown/state', '30', 0).result, null);
    assert.equal(run('solar_assistant/inverter_1/pv_power/state', '30 W', 0).warnings.length, 1);
    const pv = run('solar_assistant/inverter_1/pv_power/state', ' 30.5 ', 0).result.payload;
    assert.deepEqual(pv.metrics['inverter_1/pv_power'], { value: 30.5, unit: 'W', receivedAt: 0 });
    const mode = run('solar_assistant/inverter_1/device_mode/state', 'Line', 2000).result.payload;
    assert.equal(mode.metrics['inverter_1/device_mode'].value, 'Line');
});

test('emits the latest reading after the rate limit and refreshes only on change', () => {
    const run = model();
    const topic = 'solar_assistant/inverter_1/pv_power/state';
    const state = run(topic, '0', 0).result.payload;
    assert.equal(run(topic, '10', 1000).result, null);
    assert.equal(state.metrics['inverter_1/pv_power'].value, 0);
    assert.equal(run('anenji-refresh', null, 2000).result.payload.metrics['inverter_1/pv_power'].value, 10);
    assert.equal(run('anenji-refresh', null, 4000).result, null);
    assert.equal(run('anenji-refresh', null, 61000).result.payload.status, 'stale');
    assert.equal(run('anenji-refresh', null, 301000).result.payload.status, 'offline');
    assert.equal(run(topic, '5', 303000).result.payload.status, 'online');
});

test('real capture yields corrected PV readings, metadata, explicit availability and battery direction', () => {
    const run = model();
    const capture = fs.readFileSync(path.join(__dirname, 'fixtures', 'solar-assistant-topics-2026-12-03.txt'), 'utf8');
    const samples = capture.trim().split(/\r?\n/).map(line => line.split(' = '));
    assert.equal(samples.length, 58);
    for (const [topic, value] of samples) assert.equal(run(topic, value, 0).command, null);
    const view = run('anenji-refresh', null, 2000).result.payload;
    for (const [key, value] of Object.entries({
        'inverter_1/pv_voltage': 23.6, 'inverter_1/pv_current': 0.2, 'battery_1/capacity': 10,
        'battery_1/current': -0.7, 'battery_1/power': -37, 'inverter_1/load_percentage': 0,
        'inverter_1/ac_output_voltage': 229.7, 'inverter_1/ac_output_frequency': 50.01,
        'inverter_1/device_mode': 'Solar/Battery', 'inverter_1/remote_switch': 'On',
        'inverter_1/output_source_priority': 'Solar/Utility/Battery',
        'inverter_1/charger_source_priority': 'Solar and utility simultaneously',
        'total/pv_energy': 2.3, 'total/load_energy': 0, 'total/grid_energy_in': 0,
        'total/grid_energy_out': 0, 'total/battery_energy_in': 0.1, 'total/battery_energy_out': 0.1
    })) assert.equal(view.metrics[key].value, value, key);
    assert.equal(view.batteryDirection, 'Discharging');
    assert.equal(view.status, 'online');
    assert.equal(run('solar_assistant/battery_1/power/state', '25', 4000).result.payload.batteryDirection, 'Charging');
    assert.equal(run('solar_assistant/battery_1/power/state', '0', 6000).result.payload.batteryDirection, 'Idle');
    assert.equal(run('anenji-refresh', null, 67000).result.payload.status, 'stale');
    assert.equal(run('anenji-refresh', null, 306000).result.payload.status, 'offline');
    assert.equal(run('solar_assistant/inverter_1/pv_power/state', '20', 310000).result.payload.status, 'online');
    assert.equal(run('solar_assistant/status', 'offline', 312000).result.payload.status, 'offline');
    assert.equal(run('solar_assistant/inverter_1/pv_power/state', '21', 314000).result.payload.status, 'offline');
    assert.equal(run('solar_assistant/status', 'online', 316000).result.payload.status, 'online');
    const disconnect = run(undefined, undefined, 408000, {
        status: { source: { id: 'anenji-input-status' }, text: 'node-red:common.status.disconnected' }
    });
    assert.equal(disconnect.result.payload.status, 'offline');
});

test('private environment credentials are sent only as an MQTT connect action', () => {
    const node = loadNode('69 Anenji inverter.js');
    const msg = { topic: 'anenji-connect' };
    assert.equal(node.run(msg).warnings.length, 1);
    assert.deepEqual(node.run(msg, { env: {
        VICTRON_SOLAR_ASSISTANT_HOST: 'test-broker', VICTRON_SOLAR_ASSISTANT_USER: 'test-user',
        VICTRON_SOLAR_ASSISTANT_PASSWORD: 'test-password'
    } }).result, [null, { action: 'connect', broker: { username: 'test-user', password: 'test-password' } }]);
});

test('SolarAssistant subscribes only to state and has no dashboard command path', () => {
    assert.equal(flows.find(node => node.id === 'anenji-broker').type, 'mqtt-broker');
    const clients = flows.filter(node => node.broker === 'anenji-broker');
    const inputs = clients.filter(node => node.type === 'mqtt in');
    assert.deepEqual(inputs.map(node => node.topic).sort(),
        [...['battery_1', 'inverter_1', 'total'].map(source => `solar_assistant/${source}/+/state`), 'solar_assistant/status'].sort());
    for (const node of inputs) {
        assert.deepEqual(node.wires, [['anenji-model']]);
    }
    assert.deepEqual(clients.filter(node => node.type !== 'mqtt in').map(node => [node.id, node.type]),
        [['anenji-output', 'mqtt out']]);
    assert.deepEqual(flows.find(node => node.id === 'anenji-model').wires, [['anenji-page'], ['anenji-output']]);
    assert.deepEqual(flows.find(node => node.id === 'anenji-page').wires, [[]]);
});
