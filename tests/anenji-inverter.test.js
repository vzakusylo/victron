const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode } = require('./harness');
const flows = require('../flows.json');

function model() {
    const node = loadNode('69 Anenji inverter.js');
    return (topic, payload, now) => node.run({ topic, payload }, { now });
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

test('SolarAssistant subscribes only to state and can reach only the dashboard', () => {
    assert.equal(flows.find(node => node.id === 'anenji-broker').type, 'mqtt-broker');
    const clients = flows.filter(node => node.broker === 'anenji-broker');
    assert.deepEqual(clients.map(node => node.topic).sort(),
        ['battery_1', 'inverter_1', 'total'].map(source => `solar_assistant/${source}/+/state`));
    for (const node of clients) {
        assert.equal(node.type, 'mqtt in');
        assert.deepEqual(node.wires, [['anenji-model']]);
    }
    assert.deepEqual(flows.find(node => node.id === 'anenji-model').wires, [['anenji-page']]);
    assert.deepEqual(flows.find(node => node.id === 'anenji-page').wires, [[]]);
});
