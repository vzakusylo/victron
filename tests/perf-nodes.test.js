'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode } = require('./harness');
const { wrapNode } = require('../tools/perf/wrap-node');

test('wrapper preserves returns, sends and errors while timing each invocation', () => {
    let ns = 0n;
    const clock = { hrtime: { bigint: () => (ns += 250000n) } };
    const source = wrapNode('node.send(msg); if (msg.error) throw msg.error; return msg.result;', 'example');
    const subject = loadNode('', source, undefined, { __perfProcess: clock });
    const msg = { result: [{ payload: 1 }, null] };
    const call = subject.run(msg, { now: 1 });
    assert.equal(call.result, msg.result);
    assert.deepEqual(call.sent, [msg]);
    assert.equal(subject.run({ result: null }, { now: 2 }).result, null);
    const error = new Error('test failure');
    assert.throws(() => subject.run({ error }, { now: 3 }), err => err === error);
    const promised = Promise.resolve(msg);
    assert.equal(subject.run({ result: promised }, { now: 4 }).result, promised);
    assert.deepEqual(clock.perfNodes.nodes.example, { calls: 4, totalMs: 1, maxMs: 0.25, lastMs: 0.25, since: 1 });
    subject.run(msg, { now: 5, env: { PERF_NODES_ENABLED: 'false' } });
    assert.equal(clock.perfNodes.nodes.example.calls, 4);
});

test('wrapper times explicit awaits in the Node-RED async function body', async () => {
    let ns = 0n;
    const clock = { hrtime: { bigint: () => ns } };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const handler = new AsyncFunction('msg', '__perfProcess', 'env',
        wrapNode('await msg.pending; return msg;', 'async node'));
    let finish;
    const msg = { pending: new Promise(resolve => { finish = resolve; }) };
    const pending = handler(msg, clock, { get: () => undefined });
    assert.equal(clock.perfNodes, undefined);
    ns = 3000000n;
    finish();
    assert.equal(await pending, msg);
    assert.equal(clock.perfNodes.nodes['async node'].lastMs, 3);
});

test('counters cap unique nodes and roll over after 24 hours', () => {
    const clock = { hrtime: { bigint: () => 0n } };
    const create = name => loadNode('', wrapNode('return msg;', name), undefined, { __perfProcess: clock });
    for (let i = 0; i <= 100; i++) create(String(i)).run({}, { now: 1 });
    assert.equal(Object.keys(clock.perfNodes.nodes).length, 100);
    assert.equal(clock.perfNodes.nodes['100'], undefined);
    create('new').run({}, { now: 86400001 });
    assert.deepEqual(Object.keys(clock.perfNodes.nodes), ['new']);
});

test('Health bounds memory and context sampling and only accepts allowlisted commands', () => {
    const clock = { memoryUsage: () => ({ heapUsed: 100 }) };
    let reads = 0;
    const sample = { text: 'a'.repeat(50000), get unsafe() { throw new Error('must not call getter'); } };
    sample.circular = sample;
    const moduleOverrides = { __perfProcess: clock, fs: { lstatSync: () => undefined } };
    const flow = { keys: () => Array.from({ length: 60 }, (_, i) => String(i)), get: key => {
        if (key === 'gridUsageSummary') return undefined;
        reads++;
        return sample;
    } };
    const subject = loadNode('66 Read deploy health.js', undefined, flow, moduleOverrides);
    const msg = { topic: 'health', error: { message: 'ENOENT' } };
    const first = subject.run(msg, { now: 100 }).result.payload.perf;
    assert.equal(first.sizes.length, 10);
    assert.ok(first.sizes[0].chars < 50000);
    assert.equal(reads, 50);
    subject.run(msg, { now: 600099 });
    assert.equal(reads, 50);
    for (let i = 1; i <= 144; i++) subject.run(msg, { now: 100 + i * 600000 });
    assert.equal(clock.perfNodes.__mem.length, 144);
    assert.equal(subject.run({ topic: 'unknown' }).result, null);
    assert.equal(subject.run({ ...msg, socketid: 'dashboard' }).result, null);
    assert.ok(clock.perfNodes);
    assert.deepEqual(subject.run({ topic: 'perf-reset' }).result.payload.perf.rows, []);
    assert.equal(clock.perfNodes, undefined);
});
