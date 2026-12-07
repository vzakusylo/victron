const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadNode, readSource } = require('./harness');

const start = Date.UTC(2026, 11, 4);
const minute = 60_000;
function setup() {
    const file = '73 Stua socket model.js';
    const source = readSource(file).replace('if (stuaDeviceDisabled()) {', 'if (false) {');
    const node = loadNode(file, source);
    const run = (topic, payload, at) => node.run({ topic, payload }, { now: start + at * minute }).result;
    const action = (value, at) => run('stua-action', value, at);
    const sample = (value, at, age = 0) => run('model', { temperatureSensors: [
        { key: 'id:Temperature', name: 'stue / Temperature', value, online: true, t: start + (at - age) * minute }
    ] }, at);
    const report = (on, at) => run('stua-data', { data: { dps: { 1: on } } }, at);
    const outdoor = (value, at, age = 0, state = 'CONNECTED') => node.flow.set('heatPump', {
        hp: { state, dps: { 103: value }, dpObservedAt: { 103: start + (at - age) * minute } }
    });
    run('stua-status', { state: 'CONNECTED' }, 0);
    report(false, 0);
    return { run, action, sample, report, outdoor, flow: node.flow };
}
const set = on => ({ payload: { operation: 'SET', dps: 1, set: on } });

test('Stua is disabled in the generated flow and ignores automatic, cold and manual control', () => {
    const flows = require('../flows.json');
    const socket = flows.find(n => n.id === 'stua-tuya-01');
    assert.equal(socket.d, true);
    const { stuaAvailability } = require('../tools/rooms-topology');
    const enabledSocket = { ...socket, d: false };
    assert.equal(stuaAvailability([enabledSocket], true), 1);
    assert.equal(enabledSocket.d, false);
    assert.equal(stuaAvailability([enabledSocket]), 1);
    assert.equal(stuaAvailability([enabledSocket]), 0);

    const node = loadNode('73 Stua socket model.js');
    const settings = { enabled: true, target: 23, coldEnabled: true, coldTarget: 24 };
    node.context.set('settings', settings);
    for (const [topic, payload] of [
        ['stua-status', { state: 'CONNECTED' }],
        ['stua-data', { data: { dps: { 1: true } } }],
        ['stua-action', 'enable'], ['stua-action', 'cold-enable'],
        ['stua-action', 'on'], ['stua-action', 'off'],
        ['model', 19], ['tick', null]
    ]) {
        const { result: [view, command], sent } = node.run({ topic, payload });
        assert.equal(command, null, topic);
        assert.deepEqual(sent, [], topic);
        assert.equal(view.payload.connection, 'DISABLED');
        assert.equal(view.payload.on, null);
        assert.equal(view.payload.coldActive, false);
    }
    assert.deepEqual(node.context.get('settings'), { enabled: true, target: 23, coldEnabled: true, coldTarget: 24 });
});

test('Stua requires opt-in, fresh temperatures, strict thresholds and ten minutes between transitions', () => {
    const { run, action, sample, report } = setup();
    assert.equal(sample(20, 10)[1], null);
    action('enable', 10);
    assert.equal(sample(20, 10, 16)[1], null);
    assert.equal(sample(20.5, 10)[1], null);
    assert.deepEqual(sample(20.49, 10)[1], set(true));
    report(true, 10);
    assert.equal(sample(22, 19)[1], null);
    assert.equal(sample(22, 20, 16)[1], null, 'stale readings must not switch off an energized socket');
    assert.equal(sample(21.5, 20)[1], null);
    assert.deepEqual(sample(21.51, 20)[1], set(false));
    report(false, 20);
    run('stua-status', { state: 'DISCONNECTED' }, 30);
    const [view, command] = sample(20, 30);
    assert.match(view.payload.reason, /Socket offline/);
    assert.equal(command, null);
});

test('Stua manual override survives repeated samples, releases on a new crossing and rejects unlisted actions', () => {
    const { action, sample, report } = setup();
    action('enable', 1);
    assert.deepEqual(sample(20, 10)[1], set(true));
    report(true, 10);
    sample(20, 20);
    assert.deepEqual(action('off', 20)[1], set(false));
    report(false, 20);
    assert.equal(sample(20, 30)[1], null);
    assert.equal(sample(21, 31)[1], null);
    assert.deepEqual(sample(20, 32)[1], set(true));
    assert.equal(action({ operation: 'SET', dps: 9, set: true }, 32), null);
    assert.equal(action('up', 33)[0].payload.target, 21.5);
    assert.equal(action('down', 33)[0].payload.target, 21);
    assert.equal(action('disable', 33)[0].payload.enabled, false);
});

test('cold mode is opt-in, uses strict entry and 1 °C exit hysteresis, and drops stale or missing outdoor values', () => {
    const { action, sample, outdoor } = setup();
    action('enable', 1);
    outdoor(-12, 1);
    assert.equal(sample(21, 2)[0].payload.effectiveTarget, 21);
    outdoor(-10, 2);
    action('cold-enable', 2);
    const target = at => sample(21, at)[0].payload.effectiveTarget;
    outdoor(-10, 3);
    assert.equal(target(3), 21);
    outdoor('-10.1', 4);
    assert.equal(target(4), 22);
    outdoor(-9.1, 5);
    assert.equal(target(5), 22);
    outdoor(-9, 6);
    assert.equal(target(6), 21);
    outdoor(-12, 7);
    assert.equal(target(7), 22);
    outdoor(-12, 8, 16);
    assert.equal(target(8), 21);
    outdoor(-12, 9, 0, 'DISCONNECTED');
    assert.equal(target(9), 21);
    outdoor(undefined, 10);
    assert.equal(target(10), 21);
    outdoor(-12, 11);
    assert.deepEqual(sample(21, 11)[1], set(true));
});

test('cold settings persist independently of the normal target and can be disabled', () => {
    const { action, sample, outdoor } = setup();
    action('cold-enable', 1);
    action('cold-below-down', 1);
    action('cold-target-up', 1);
    outdoor(-12, 2);
    const { coldEnabled, coldBelow, coldTarget, effectiveTarget, target } = sample(21, 2)[0].payload;
    assert.deepEqual({ coldEnabled, coldBelow, coldTarget, effectiveTarget, target },
        { coldEnabled: true, coldBelow: -11, coldTarget: 22.5, effectiveTarget: 22.5, target: 21 });
    assert.equal(action('cold-disable', 3)[0].payload.effectiveTarget, 21);
});

test('the first model update after cold opt-in can start the socket before the next explicit sample', () => {
    const { action, sample, outdoor, report } = setup();
    action('enable', 1);
    assert.equal(sample(21, 12)[1], null);
    outdoor(-12, 13);
    assert.equal(action('cold-enable', 13)[1], null);
    assert.deepEqual(sample(21, 13)[1], set(true));
    report(true, 13);
    assert.equal(sample(21, 14)[1], null);
    assert.equal(sample(23, 15)[1], null);
    assert.deepEqual(sample(23, 26)[1], set(false));
});

test('grid risk blocks automatic and manual starts but never ends an on cycle before dwell', () => {
    const { action, sample, outdoor, report, flow } = setup();
    action('enable', 1);
    action('cold-enable', 1);
    outdoor(-12, 10);
    flow.set('gridFlexibleLoadAtRisk', true);
    assert.equal(sample(21, 10)[1], null);
    assert.equal(action('on', 10)[1], null);
    flow.set('gridFlexibleLoadAtRisk', false);
    assert.deepEqual(sample(21, 11)[1], set(true));
    assert.equal(sample(23, 11)[1], null, 'the start has not been confirmed');
    report(true, 11);
    flow.set('gridFlexibleLoadAtRisk', true);
    assert.equal(sample(23, 20)[1], null);
    assert.equal(action('off', 20)[1], null);
    assert.deepEqual(sample(23, 21)[1], set(false));
});
