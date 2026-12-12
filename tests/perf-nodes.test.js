'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { loadNode } = require('./harness');
const { hasTopLevelAwait, wrapNode } = require('../tools/perf/wrap-node');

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

test('scope check ignores comments, strings and nested awaits and disabled profiling preserves ordering', async () => {
    const body = `
        // await msg.pending;
        const label = 'await';
        async function nested() { await msg.pending; }
        node.send({ label });
        return msg.result;
    `;
    assert.equal(hasTopLevelAwait(body), false);
    assert.equal(hasTopLevelAwait('return await msg.pending;'), true);
    assert.equal(hasTopLevelAwait('for await (const x of msg.values) node.send(x);'), true);
    const noClock = { hrtime: { bigint: assert.fail } };
    const sync = loadNode('', wrapNode(body, 'sync'), undefined, { __perfProcess: noClock });
    const msg = { result: {} };
    const call = sync.run(msg, { env: { PERF_NODES_ENABLED: 'false' } });
    assert.equal(call.result, msg.result);
    assert.deepEqual(call.sent, [{ label: 'await' }]);

    const order = [];
    const source = 'msg.order.push("before"); await 0; msg.order.push("after");';
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode(source, 'async')} })`,
        { __perfProcess: noClock, env: { get: () => 'false' } });
    const pending = handler({ order });
    order.push('caller');
    await pending;
    order.push('settled');
    assert.deepEqual(order, ['before', 'caller', 'after', 'settled']);
});

test('handler-local tracing excludes overlapping waits and counts both sides of a rejection', async () => {
    let ns = 0n;
    const clock = { hrtime: { bigint: () => ns } };
    function handler(name) {
        return vm.runInNewContext(`(async msg => { ${wrapNode(`
            mark(1);
            __perfAsyncTrace.pause();
            try { await msg.pending; }
            catch { __perfAsyncTrace.resume(); mark(2); }
            __perfAsyncTrace.resume();
            mark(3);
            mark(4);
            return msg;
        `, name)} })`, { __perfProcess: clock, env: { get: () => undefined },
            mark: ms => { ns += BigInt(ms) * 1000000n; } });
    }
    let reject, resolve;
    const msg = { pending: new Promise((_, no) => { reject = no; }) };
    const a = handler('async node')(msg);
    const b = handler('other node')({ pending: new Promise(yes => { resolve = yes; }) });
    assert.equal(clock.perfActiveTrace, undefined);
    assert.equal(clock.perfNodes.nodes['async node'].syncMs, 1);
    assert.equal(clock.perfNodes.nodes['async node'].calls, 0);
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
    const body = '__perfAsyncTrace.pause(); await msg.wait; __perfAsyncTrace.resume(); msg.block();';
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode(body, 'SolaX inverter')} })`,
        { __perfProcess: clock, env: { get: () => undefined } });
    const wait = new Promise(resolve => { release = resolve; });
    const pending = handler({ wait, block: () => { time += 1100000000n; } });
    time = 8000000000n;
    release();
    await pending;
    assert.deepEqual(Array.from(clock.perfStallCandidates, ({ name, start, end }) => [name, start, end]),
        [['SolaX inverter', 8000000000n, 9100000000n]]);
});

test('nested wrapped handlers each get exclusive sync time', () => {
    let ms = 0;
    const clock = { hrtime: { bigint: () => BigInt(ms * 1000000) } };
    const b = loadNode('', wrapNode('msg.mark(10);', 'B'), undefined, { __perfProcess: clock });
    const a = loadNode('', wrapNode('msg.mark(0.25); msg.child(); msg.mark(0.75);', 'A'), undefined,
        { __perfProcess: clock });
    const mark = n => { ms += n; };
    a.run({ mark, child: () => b.run({ mark }, { now: 1 }) }, { now: 1 });
    assert.equal(clock.perfNodes.nodes.A.syncMs, 1);
    assert.equal(clock.perfNodes.nodes.A.totalMs, 11);
    assert.equal(clock.perfNodes.nodes.B.syncMs, 10);
});

test('Health sees sync segments before settlement and excludes pre-reset time after resumption', async () => {
    let elapsed = 0, wall = 100, release;
    const clock = { hrtime: { bigint: () => BigInt(elapsed) * 1000000n } };
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode(`
        msg.mark(500);
        __perfAsyncTrace.pause();
        await msg.wait;
        __perfAsyncTrace.resume();
        msg.mark(3);
    `, 'pending')} })`, { __perfProcess: clock, env: { get: () => undefined }, Date: { now: () => wall } });
    const health = loadNode('66 Read deploy health.js', undefined, undefined,
        { __perfProcess: clock, fs: { lstatSync: () => undefined } });
    const healthOpts = () => ({ now: wall, env: { PERF_NODES_ENABLED: 'false' } });
    const snapshot = () => health.run({ topic: 'health', error: { message: 'ENOENT' } }, healthOpts()).result.payload.perf;
    const pending = handler({ mark: ms => { elapsed += ms; }, wait: new Promise(resolve => { release = resolve; }) });
    const before = snapshot();
    assert.equal(before.rows[0].syncMs, 500);
    assert.equal(before.rows[0].calls, 0);
    wall = 700;
    health.run({ topic: 'perf-reset' }, healthOpts());
    assert.deepEqual(snapshot().rows, []);
    elapsed = 5000;
    release();
    await pending;
    const after = snapshot();
    assert.equal(after.since, 700);
    assert.equal(after.rows[0].syncMs, 3);
    assert.equal(after.rows[0].calls, 0);
    assert.equal(after.rows[0].totalMs, 0);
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
