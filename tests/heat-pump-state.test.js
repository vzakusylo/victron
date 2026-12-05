'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadHeatPumpState, loadNode } = require('./harness');

const NOW = Date.parse('2026-11-22T12:00:00Z');

test('heat pump state merges partial DPs and publishes the model on the first output only', () => {
    const gx = loadHeatPumpState();
    gx.run({ topic: 'hp', payload: { data: { dps: {
        1: true, 2: 'mute', 5: 'heat', 15: 1, 101: 30, 102: 35, 108: 44, 112: 4, 115: 45, 116: 0, 999: 'extra'
    } } } }, { now: NOW });
    const { result, status } = gx.run({ topic: 'hp', payload: { data: { dps: { 102: 36 } } } }, { now: NOW + 1000 });
    const model = gx.flow.get('heatPumpModel');
    assert.deepEqual(result, [{ payload: model }, null, null]);
    assert.deepEqual(Object.keys(model), ['updated', 'readOnly', 'controls', 'devices', 'summary', 'curveChart',
        'curveChanges', 'pause', 'dhwChart', 'heatCtl', 'status', 'items', 'unknown']);
    assert.deepEqual(model.devices.map(device => device.role), ['hp', 'valve', 'bypass', 'meter', 'acc', 'plate']);
    const { supply, ret, tank, compressorPowerW, mode, workMode, faults, defrostSign } = model.summary;
    assert.deepEqual({ supply, ret, tank, compressorPowerW, mode, workMode, faults, defrostSign }, {
        supply: 36, ret: 30, tank: 44, compressorPowerW: 880, mode: 'Silent', workMode: 'Heating', faults: ['Er03'], defrostSign: true
    });
    assert.deepEqual(model.unknown, [{ dp: '999', value: 'extra' }]);
    assert.deepEqual(status, { fill: 'yellow', shape: 'dot', text: 'out 36° tank 44° 45 Hz' });
    assert.equal(gx.flow.get('heatPump').hp.lastData, NOW + 1000);
    assert.equal(gx.flow.get('heatPump').hp.dps['101'], 30);
});

test('heat pump meter readings age out without erasing the retained meter state', () => {
    const gx = loadHeatPumpState();
    const packet = Buffer.alloc(8);
    packet.writeUInt16BE(2305, 0);
    packet.writeUIntBE(1975, 2, 3);
    packet.writeUIntBE(420, 5, 3);
    const { result: [{ payload: { summary } }] } = gx.run({ topic: 'meter',
        payload: { data: { dps: { 1: 1234, 6: packet.toString('base64') } } } }, { now: NOW });
    const power = ({ powerW, powerV, powerA, powerEnergyKwh, powerSource }) => [powerW, powerV, powerA, powerEnergyKwh, powerSource];
    assert.deepEqual(power(summary), [420, 230.5, 1.975, 12.34, 'DP 6']);
    const { result: [{ payload: stale }] } = gx.run({ topic: 'meter', payload: { state: 'DISCONNECTED' } },
        { now: NOW + 5 * 60000 + 1000 });
    assert.deepEqual(power(stale.summary), [null, null, null, null, 'DP 6']);
    assert.equal(stale.devices.find(device => device.role === 'meter').ageSeconds, 301);
    assert.equal(gx.flow.get('heatPump').meter.reading.powerW, 420);
});

test('only connected SA1 meters are polled; offline transitions are logged once and retries back off', () => {
    const gx = loadNode('34 Heat pump state.js');
    const run = (topic, payload, offset = 0) => {
        const call = gx.run({ topic, payload }, { now: NOW + offset });
        call.timers[0]?.cb();
        return call;
    };
    const status = (state, offset) => run('meter-status', { state }, offset);
    const poll = offset => run('meter-poll', undefined, offset);
    const data = (dps, offset) => run('meter', { data: { dps } }, offset);
    assert.equal(poll(0).result, null);
    const connecting = status('CONNECTING', 1000);
    assert.equal(connecting.warnings.length, 1);
    assert.equal(connecting.result, null);
    status('DISCONNECTED', 2000);
    for (const [i, delay] of [60000, 120000, 300000, 300000].entries()) {
        const at = 3000 + i * 300000;
        const retry = status('CONNECTING', at);
        assert.deepEqual(retry.result[1], { payload: { operation: 'CONTROL', action: 'SET_RETRY_TIMEOUT', value: delay } });
        assert.equal(status('ERROR', at + 1).warnings.length, 0);
        assert.equal(poll(at + 2).result, null);
        assert.equal(poll(at + 2).warnings.length, 0);
    }
    const connected = status('CONNECTED', 1300000);
    assert.equal(connected.logs.length, 1);
    assert.equal(connected.result[1].payload.value, 30000);
    assert.equal(status('CONNECTED', 1300100).logs.length, 0);
    assert.deepEqual(poll(1300200).result, [null, { payload: { operation: 'GET', schema: true } }, null]);
    data({ 19: 4200 }, 1301000);
    assert.equal(gx.flow.get('heatPumpModel').summary.powerW, 420);
    assert.equal(status('DISCONNECTED', 1302000).warnings.length, 1);
    assert.equal(gx.flow.get('heatPumpModel').summary.powerW, null);
    assert.equal(gx.flow.get('heatPumpModel').summary.meterOfflineSince, NOW + 1302000);
    data({ 19: 4200 }, 1303000);
    assert.equal(poll(1304000).result, null);
    status('CONNECTED', 1305000);
    assert.equal(gx.flow.get('heatPumpModel').summary.powerW, null);
    data({ 19: 1230 }, 1306000);
    assert.equal(gx.flow.get('heatPumpModel').summary.powerW, 123);
});

test('the 30-second inject reaches SA1 only through the collector, without gating other devices', () => {
    const flows = require('../flows.json');
    const byId = id => flows.find(node => node.id === id);
    const meter = byId('hp-tuya-meter-01');
    const collector = byId('hp-state-fn-01');
    assert.deepEqual(byId('hp-poll-inject-01').wires[0], [
        'hp-tuya-pump-01', 'hp-tuya-valve-01', 'hp-tuya-bypass-01', 'hp-meter-poll-01'
    ]);
    assert.deepEqual(byId('hp-meter-poll-01').wires[0], [collector.id]);
    assert.deepEqual(byId(meter.wires[1][0]).wires[0], [collector.id]);
    assert.deepEqual(collector.wires[1], [meter.id]);
    assert.equal(Number(meter.retryTimeout), 30000);
});
