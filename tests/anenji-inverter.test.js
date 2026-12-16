const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { loadNode } = require('./harness');
const flows = require('../flows.json');

function model() {
    const files = new Map();
    const node = loadNode('69 Anenji inverter.js', undefined, undefined, { fs: {
        readFileSync(file) {
            if (!files.has(file)) throw Object.assign(Error('Missing file'), { code: 'ENOENT' });
            return files.get(file);
        },
        mkdirSync() {},
        writeFileSync(file, value) { files.set(file, value); },
        renameSync(src, dst) { files.set(dst, files.get(src)); files.delete(src); }
    } });
    const run = (topic, payload, now, extra = {}) => {
        const call = node.run({ topic, payload, ...extra }, { now });
        const [view = null, command = null] = call.result || [];
        return { ...call, result: view, command };
    };
    run.connect = now => run(undefined, undefined, now, { status: {
        source: { id: 'anenji-input-status' }, text: 'node-red:common.status.connected'
    } });
    return run;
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

test('parses the captured topics and displays discharge, charge and explicit availability', () => {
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
    assert.equal(view.gate.socMin, 20);
    assert.equal(run('solar_assistant/battery_1/power/state', '25', 4000).result.payload.batteryDirection, 'Charging');
    assert.equal(run('solar_assistant/battery_1/power/state', '0', 6000).result.payload.batteryDirection, 'Idle');
    assert.equal(run('anenji-refresh', null, 67000).result.payload.status, 'stale');
    assert.equal(run('anenji-refresh', null, 306000).result.payload.status, 'offline');
    assert.equal(run('solar_assistant/inverter_1/pv_power/state', '20', 310000).result.payload.status, 'online');
    assert.equal(run('solar_assistant/status', 'offline', 312000).result.payload.status, 'offline');
    assert.equal(run('solar_assistant/inverter_1/pv_power/state', '21', 314000).result.payload.status, 'offline');
    assert.equal(run('solar_assistant/status', 'online', 316000).result.payload.status, 'online');
    const disconnect = run(undefined, undefined, 318000, {
        status: { source: { id: 'anenji-input-status' }, text: 'node-red:common.status.disconnected' }
    });
    assert.equal(disconnect.result.payload.status, 'offline');
});

test('startup uses environment credentials only for the MQTT connect action', () => {
    const node = loadNode('69 Anenji inverter.js');
    const msg = { topic: 'anenji-connect' };
    assert.equal(node.run(msg).warnings.length, 1);
    assert.deepEqual(node.run(msg, { env: {
        VICTRON_SOLAR_ASSISTANT_HOST: 'test-broker', VICTRON_SOLAR_ASSISTANT_USER: 'test-user',
        VICTRON_SOLAR_ASSISTANT_PASSWORD: 'test-password'
    } }).result, [null, { action: 'connect', broker: { username: 'test-user', password: 'test-password' } }]);
});

const lib = fs.readFileSync(path.join(__dirname, '..', 'lib', 'anenji', 'pv-charge-gate.js'), 'utf8');
test('startup records only host presence and check time, independent of credentials and telemetry', () => {
    const node = loadNode('69 Anenji inverter.js');
    for (const [env, configured] of [
        [{ VICTRON_SOLAR_ASSISTANT_HOST: 'synthetic-broker' }, true],
        [{ VICTRON_SOLAR_ASSISTANT_HOST: '' }, false],
        [{}, false]
    ]) {
        node.run({ topic: 'anenji-connect' }, { now: 123, env });
        assert.equal(JSON.stringify(node.context.get('solarAssistantConfig')), JSON.stringify({ configured, checkedAt: 123 }));
        assert.equal(node.context.get('telemetry'), undefined);
    }
});

const { decidePvGate, pvAverage, GATE_DEFAULTS } =
    new Function(lib + '\nreturn { decidePvGate, pvAverage, GATE_DEFAULTS };')();

test('time-weighted PV requires a complete window without telemetry gaps', () => {
    const values = Array.from({ length: 21 }, (_, i) => ({ at: i * 30000, watts: i < 10 ? 100 : 200 }));
    assert.equal(pvAverage(values, 599999), null);
    assert.equal(pvAverage(values, 600000), 150);
    assert.ok(pvAverage(values, 631000) > 155);
    assert.equal(pvAverage(values.filter((v, i) => i !== 4), 600000), null);
    assert.equal(pvAverage(values, 660000), null);
});

test('gate requires a continuous hold, hysteresis and a minimum interval; SoC limits request wait', () => {
    const cfg = GATE_DEFAULTS;
    const wait = { state: 'wait', lastChange: null };
    const at = (average, previous, now, fields) =>
        decidePvGate({ soc: 88, socMin: 20, average, ...fields }, cfg, previous, now);
    const start = at(140, wait, 0);
    assert.equal(start.nextAt, 600000);
    assert.equal(at(140, { ...wait, ...start }, 599999).change, null);
    assert.equal(at(140, { ...wait, ...start }, 600000).change, 'charge');
    assert.equal(at(130, { ...wait, ...start }, 300000).desired, null);
    const charge = { state: 'charge', lastChange: 600000 };
    assert.equal(at(100, charge, 700000).desired, null);
    const stop = at(99, charge, 700000);
    assert.equal(stop.nextAt, 1500000);
    assert.equal(at(99, { ...charge, ...stop }, 1499999).change, null);
    assert.equal(at(99, { ...charge, ...stop }, 1500000).change, 'wait');
    assert.equal(at(200, charge, 1500000, { soc: 20 }).change, 'wait');
    assert.equal(at(200, charge, 1500000, { soc: 95 }).change, 'wait');
    assert.equal(at(200, wait, 1500000, { soc: 20 }).change, null);
    assert.equal(at(200, wait, 1500000, { socMin: null }).change, null);
    assert.equal(at(200, charge, 1500000, { soc: 20, blocked: 'stale' }).change, null);
});

const setting = 'solar_assistant/inverter_1/remote_switch';
const ui = (run, now, payload) => run('anenji-ui', payload, now);
const sample = (run, now, watts, soc, target) => {
    const calls = [
        run('solar_assistant/battery_1/state_of_charge/state', String(soc), now),
        run('solar_assistant/inverter_1/pv_power/state', String(watts), now)
    ];
    if (target) calls.push(run(setting + '/state', target, now));
    return calls;
};

test('Test logs transitions without publishing; Off neither changes state nor publishes', () => {
    const run = model();
    run.connect(0);
    run('solar_assistant/status', 'online', 0);
    run('solar_assistant/inverter_1/shutdown_battery_capacity/state', '15', 0);
    const calls = [];
    for (let t = 0; t <= 1200000; t += 30000) calls.push(...sample(run, t, 155, 80));
    assert.equal(calls.some(c => c.command), false);
    assert.equal(calls.flatMap(c => c.logs).filter(line => line.includes('Would set charge')).length, 1);
    assert.equal(ui(run, 1201000, { action: 'mode', mode: 'On', confirmed: true }).result.payload.gate.mode, 'Test');
    ui(run, 1202000, { action: 'mode', mode: 'Off' });
    for (let t = 1230000; t <= 2700000; t += 30000) {
        assert.ok(sample(run, t, 0, 10).every(c => !c.command && !c.logs.length));
    }
});

function armGate() {
    const run = model();
    run.connect(0);
    run('solar_assistant/status', 'online', 0);
    run('solar_assistant/inverter_1/shutdown_battery_capacity/state', '15', 0);
    sample(run, 0, 0, 80, 'On');
    const settings = { ...GATE_DEFAULTS, target: 'remote_switch', waitValue: 'Off', chargeValue: 'On' };
    assert.equal(ui(run, 1, { action: 'save', settings: { ...settings, target: '../arbitrary' } }).warnings.length, 1);
    assert.equal(ui(run, 1, { action: 'save', settings: { ...settings, waitValue: 'Disabled' } }).warnings.length, 1);
    ui(run, 2, { action: 'save', settings });
    assert.equal(ui(run, 3, { action: 'mode', mode: 'On' }).result.payload.gate.mode, 'Test');
    assert.equal(ui(run, 4, { action: 'mode', mode: 'On', confirmed: true }).result.payload.gate.mode, 'On');
    const calls = sample(run, 30000, 0, 20);
    const [write] = calls.map(c => c.command).filter(Boolean);
    assert.deepEqual(write, { topic: setting + '/set', payload: 'Off', qos: 0, retain: false });
    return run;
}

test('On uses one selected topic and confirms only a live read-back', () => {
    const run = armGate();
    run(setting + '/state', 'Off', 31000, { retain: true });
    assert.match(run('anenji-refresh', null, 32000).result.payload.gate.status, /Awaiting/);
    assert.equal(run(setting + '/state', 'Off', 34000).result.payload.gate.status, 'Confirmed wait');
    assert.equal(run('anenji-refresh', null, 60000).command, null);
});

test('On retries once after missing or mismatched read-back and then interlocks', () => {
    const run = armGate();
    assert.equal(run(setting + '/state', 'On', 34000).command, null);
    assert.equal(run('anenji-refresh', null, 59999).command, null);
    assert.equal(run('anenji-refresh', null, 60000).command.topic, setting + '/set');
    sample(run, 65000, 0, 20);
    const failed = run('anenji-refresh', null, 90000);
    assert.equal(failed.command, null);
    assert.match(failed.warnings[0], /Unconfirmed wait/);
    assert.match(failed.result.payload.gate.status, /disarm/);
    assert.ok(sample(run, 1000000, 0, 19, 'On').every(c => !c.command));
});

test('offline messages or missing live telemetry suppress writes and retries', () => {
    const run = armGate();
    run('solar_assistant/status', 'offline', 35000);
    const timedOut = run('anenji-refresh', null, 60000);
    assert.equal(timedOut.command, null);
    assert.match(timedOut.result.payload.gate.reason, /offline/);
    const stale = model();
    stale.connect(0);
    stale('solar_assistant/inverter_1/shutdown_battery_capacity/state', '15', 0);
    const saved = { ...GATE_DEFAULTS, target: 'remote_switch', waitValue: 'Off', chargeValue: 'On' };
    ui(stale, 0, { action: 'save', settings: saved });
    sample(stale, 30000, 0, 80, 'On');
    ui(stale, 30001, { action: 'mode', mode: 'On', confirmed: true });
    const noPv = stale('solar_assistant/battery_1/state_of_charge/state', '10', 100000);
    assert.equal(noPv.command, null);
    assert.match(noPv.result.payload.gate.reason, /stale/);
});

test('SolarAssistant has only the dedicated model, dashboard and MQTT writer', () => {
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
    assert.deepEqual(flows.find(node => node.id === 'anenji-page').wires, [['anenji-model']]);
});
