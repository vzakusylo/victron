const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadNode } = require('./harness');

const start = Date.UTC(2026, 11, 4);
const minute = 60_000;
function setup() {
    const node = loadNode('73 Stua socket model.js');
    const run = (topic, payload, at) => node.run({ topic, payload }, { now: start + at * minute }).result;
    const action = (value, at) => run('stua-action', value, at);
    const sample = (value, at, age = 0) => run('model', { temperatureSensors: [
        { key: 'id:Temperature', name: 'stue / Temperature', value, online: true, t: start + (at - age) * minute }
    ] }, at);
    const report = (on, at) => run('stua-data', { data: { dps: { 1: on } } }, at);
    run('stua-status', { state: 'CONNECTED' }, 0);
    report(false, 0);
    return { run, action, sample, report };
}
const set = on => ({ payload: { operation: 'SET', dps: 1, set: on } });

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
