'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const v8 = require('node:v8');
const vm = require('node:vm');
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
    assert.deepEqual(clock.perfNodes.nodes.example, { calls: 4, totalMs: 1, maxMs: 0.25, lastMs: 0.25, since: 1, syncMs: 1 });
    subject.run(msg, { now: 5, env: { PERF_NODES_ENABLED: 'false' } });
    assert.equal(clock.perfNodes.nodes.example.calls, 4);
});

test('wrapper excludes overlapping waits and counts nested continuations in a Node-RED-like VM', async () => {
    let ns = 0n;
    const clock = { hrtime: { bigint: () => ns } };
    function handler(name) {
        return vm.runInNewContext(`(async msg => { ${wrapNode(`
            async function nested() {
                mark(1);
                try { await msg.pending; }
                catch { mark(2); }
                mark(3);
            }
            await nested();
            mark(4);
            return msg;
        `, name)} })`, { __perfProcess: clock, __perfV8: v8, env: { get: () => undefined },
            mark: ms => { ns += BigInt(ms) * 1000000n; } });
    }
    let reject, resolve;
    const msg = { pending: new Promise((_, no) => { reject = no; }) };
    const a = handler('async node')(msg);
    const b = handler('other node')({ pending: new Promise(yes => { resolve = yes; }) });
    assert.equal(clock.perfNodes, undefined);
    ns = 2000000000n;
    reject(Error('test'));
    assert.equal(await a, msg);
    ns = 5000000000n;
    resolve();
    await b;
    const rows = clock.perfNodes.nodes;
    assert.equal(rows['async node'].lastMs, 2009);
    assert.equal(rows['async node'].syncMs, 10);
    assert.equal(rows['other node'].lastMs, 5006);
    assert.equal(rows['other node'].syncMs, 8);
});

test('long SolaX wait is not a stall candidate but its long resumed code is', async () => {
    let time = 0n, release;
    const clock = { hrtime: { bigint: () => time } };
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode('await msg.wait; msg.block();', 'SolaX inverter')} })`,
        { __perfProcess: clock, __perfV8: v8, env: { get: () => undefined } });
    const wait = new Promise(resolve => { release = resolve; });
    const pending = handler({ wait, block: () => { time += 1100000000n; } });
    time = 8000000000n;
    release();
    await pending;
    assert.deepEqual(Array.from(clock.perfStallCandidates, ({ name, start, end }) => [name, start, end]),
        [['SolaX inverter', 8000000000n, 9100000000n]]);
});

test('wrapper includes async iterator cleanup but excludes callbacks after the handler settles', async () => {
    let ms = 0, release;
    const clock = { hrtime: { bigint: () => BigInt(ms) * 1000000n } };
    const wait = new Promise(resolve => { release = resolve; });
    const source = wrapNode(`
        msg.detached.then(msg.mark);
        for await (const value of msg.iterator) { msg.mark(value); break; }
        return msg.result;
    `, 'history');
    const handler = vm.runInNewContext(`(async msg => { ${source} })`,
        { __perfProcess: clock, __perfV8: v8, env: { get: () => undefined } });
    const iterator = {
        [Symbol.asyncIterator]() { return this; },
        async next() { ms += 2; return { value: 3, done: false }; },
        async return() { ms += 5; return { done: true }; }
    };
    const result = handler({ detached: wait, iterator, mark: (value = 100) => { ms += value; }, result: 42 });
    assert.equal(await result, 42);
    release();
    await wait;
    assert.equal(ms, 110);
    assert.equal(clock.perfNodes.nodes.history.syncMs, 10);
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
