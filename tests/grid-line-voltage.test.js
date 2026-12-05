'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode, readSource } = require('./harness');

const start = Date.parse('2026-12-04T17:00:00Z');
const file = '01 Battery + Grid Controller.js';

function controller() {
    const node = loadNode(file);
    const send = (topic, payload, seconds = 0) => node.run({ topic, payload }, { now: start + seconds * 1000 });
    send('battery-voltage', 53);
    send('battery-consumed-ah', -40);
    return { volts: (v, s) => send('Grid L1 voltage', v, s),
        decision: s => send('grid-control-tick', null, s).result[7].tick.decision };
}

test('measured voltage changes the rounded current limit, with nominal fallback', () => {
    for (const [voltage, expected, amp] of [[207, 207, 26.5], [217, 217, 25], [230, 230, 23.5], [245, 245, 22],
        [190, 200, 27], [255, 250, 22], [100, 230, 23.5], [270, 230, 23.5], [null, 230, 23.5]]) {
        const node = controller();
        node.volts(voltage, 0);
        const decision = node.decision(0);
        assert.deepEqual(decision.lineVoltage, { volts: expected, measured: voltage >= 180 && voltage <= 260 });
        assert.equal(decision.gridCurrentLimitA, amp);
        assert.deepEqual(node.decision(61).lineVoltage, { volts: 230, measured: false });
    }
});

test('one outlier does not move the median and samples outside five minutes expire', () => {
    const node = controller();
    for (const t of [0, 10, 20]) node.volts(217, t);
    node.volts(250, 30);
    assert.equal(node.decision(30).lineVoltage.volts, 217);
    node.volts(230, 331);
    assert.equal(node.decision(331).lineVoltage.volts, 230);
});

test('changed VE.Bus limits are rate-limited to one write per minute', () => {
    const source = readSource(file).split('const now = new Date();')[0];
    const node = loadNode(file, `${source}\nreturn gridWritePlan(feedbackChannels[2], 2, msg.previous, msg.value, msg.at, msg.hour);`);
    const previous = { value: 23.5, sent: 0, phase: 'verified', hour: 'day' };
    const plan = (at, value, hour = 'day') => node.run({ at, value, hour, previous }).result;
    assert.equal(plan(2000, 25).command, null);
    assert.equal(plan(59999, 24, 'next').command, null);
    assert.equal(plan(60000, 25).command.payload, 25);
    assert.equal(plan(65000, 23.5).command, null, 'no same-hour refresh for an unchanged limit');
});
