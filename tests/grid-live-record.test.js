'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode, readSource } = require('./harness');

const start = Date.parse('2026-11-16T12:59:30Z');

test('controller records completed windows, maxima, and measured peak shaving across the hour', () => {
    const control = loadNode('01 Battery + Grid Controller.js');
    const send = (topic, payload, seconds) => control.run({ topic, payload }, { now: start + seconds * 1000 });
    const tick = seconds => send('grid-control-tick', undefined, seconds);
    send('battery-voltage', 53, 0);
    send('battery-consumed-ah', -40, 0);
    send('grid-power', 4200, 0);
    send('ac-load-power', 6000, 0);
    send('Grid live battery current', -30, 0);
    tick(0);
    send('grid-power', 11000, 8);
    send('ac-load-power', 12000, 9);
    send('grid-power', 4200, 10);
    send('ac-load-power', 6000, 11);
    tick(28);
    assert.equal(control.context.get('gridLiveModel'), undefined);
    send('Grid live battery current', 10, 30);
    tick(30);
    send('Grid live battery current', null, 60);
    tick(60);
    tick(90);
    const model = control.context.get('gridLiveModel');
    const [shaving, charging, missing] = control.context.get('gridLiveState').records;
    assert.equal(shaving.at, start);
    assert.equal(shaving.gridW, 4200);
    assert.equal(shaving.loadW, 6000);
    assert.equal(shaving.voltage, 53);
    assert.equal(shaving.batteryA, 30);
    assert.equal(shaving.batteryW, 1590);
    assert.equal(shaving.setpointW, 4850);
    assert.equal(shaving.tierW, 5000);
    assert.equal(typeof shaving.window, 'string');
    assert.ok(Array.isArray(shaving.flags));
    assert.equal(shaving.maxGridW, 11000);
    assert.equal(shaving.maxLoadW, 12000);
    assert.equal(shaving.peakShaving, true);
    assert.equal(charging.peakShaving, false);
    assert.equal(charging.batteryW, -530);
    assert.equal(missing.batteryW, null);
    assert.equal(missing.peakShaving, false);
    assert.deepEqual(model.bands, [start]);
    assert.equal(model.hours[0].gridKWh, 4200 / 120000);
    assert.equal(model.hours[0].shavedKWh, 1150 / 120000);
    assert.equal(model.hours[1].shavedKWh, 0);
});

test('discharge is not credited when grid exceeds its target or load does not exceed it', () => {
    const control = loadNode('01 Battery + Grid Controller.js');
    const send = (topic, payload, seconds) => control.run({ topic, payload }, { now: start + seconds * 1000 });
    send('battery-voltage', 53, 0);
    send('battery-consumed-ah', -40, 0);
    send('Grid live battery current', -50, 0);
    send('ac-load-power', 6000, 0);
    send('grid-power', 5200, 0);
    send('grid-control-tick', null, 0);
    send('ac-load-power', 4000, 30);
    send('grid-power', 4000, 30);
    send('grid-control-tick', null, 30);
    send('ac-load-power', 6000, 60);
    send('Grid live battery current', -0.5, 60);
    send('grid-control-tick', null, 60);
    send('grid-control-tick', null, 90);
    assert.deepEqual(control.context.get('gridLiveModel').bands, []);
    assert.equal(control.context.get('gridLiveState').records.length, 3);
});

test('batch storage rotates at Oslo midnight, retains local days and caps a daily file', async () => {
    const source = readSource('01 Battery + Grid Controller.js').split('const now = new Date();')[0];
    const before = Date.parse('2026-11-16T22:59:30Z');
    const files = new Map([
        ['2026-11-03.jsonl', 40], ['2026-11-04.jsonl', 40],
        ['2026-11-17.jsonl', 2 * 1024 * 1024], ['unrelated.txt', 50]
    ]);
    const basename = path => path.split('/').at(-1);
    const gridLiveFs = { promises: {
        mkdir: async () => {},
        stat: async path => {
            if (!files.has(basename(path))) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
            return { size: files.get(basename(path)) };
        },
        appendFile: async (path, text) => files.set(basename(path), Buffer.byteLength(text)),
        readdir: async () => [...files.keys()],
        unlink: async path => files.delete(basename(path))
    } };
    const node = loadNode('01 Battery + Grid Controller.js', source + `
        return gridLivePersist(msg.state, msg.at);`, undefined, { gridLiveFs });
    const state = { nextFlush: before + 30000, pending: [{ at: before }, { at: before + 30000 }] };
    const early = node.run({ state, at: before });
    await early.result;
    assert.equal(state.pending.length, 2);
    const batch = node.run({ state, at: before + 30000 });
    await batch.result;
    assert.deepEqual([...files.keys()].sort(), ['2026-11-04.jsonl', '2026-11-16.jsonl', '2026-11-17.jsonl', 'unrelated.txt']);
    assert.equal(files.get('2026-11-17.jsonl'), 2 * 1024 * 1024);
    assert.deepEqual(state.pending, []);
    assert.match(batch.warnings[0], /daily size limit/);
});
