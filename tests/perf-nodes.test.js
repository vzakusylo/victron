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
    assert.equal(hasTopLevelAwait('await\nmsg.pending;'), true);
    assert.equal(hasTopLevelAwait('for await (const x of msg.values) node.send(x);'), true);
    const noClock = { hrtime: { bigint: assert.fail } };
    const sync = loadNode('', wrapNode(body, 'sync'), undefined, { __perfProcess: noClock });
    const msg = { result: {} };
    const call = sync.run(msg, { env: { PERF_NODES_ENABLED: 'false' } });
    assert.equal(call.result, msg.result);
    assert.deepEqual(call.sent, [{ label: 'await' }]);

    const order = [];
    const source = 'msg.order.push("before"); await 0; msg.order.push("after"); return 42;';
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode(source, 'async')} })`,
        { __perfProcess: noClock, env: { get: () => 'false' } });
    const pending = handler({ order });
    order.push('caller');
    queueMicrotask(() => order.push('queued'));
    assert.equal(await pending, 42);
    order.push('settled');
    assert.deepEqual(order, ['before', 'caller', 'after', 'queued', 'settled']);
});

test('handler-local tracing excludes overlapping waits and counts both sides of a rejection', async () => {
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
    const body = 'await msg.wait; msg.block();';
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

test('a sync handler started during a 50 ms wait does not flush or inherit the suspended trace', async () => {
    let ms = 0, release;
    const clock = { hrtime: { bigint: () => BigInt(ms) * 1000000n } };
    const a = vm.runInNewContext(`(async msg => { ${wrapNode(`
        msg.mark(1);
        await msg.wait;
        msg.mark(2);
    `, 'A')} })`, { __perfProcess: clock, env: { get: () => undefined } });
    const b = loadNode('', wrapNode('msg.mark(10);', 'B'), undefined, { __perfProcess: clock });
    const mark = n => { ms += n; };
    const pending = a({ mark, wait: new Promise(resolve => { release = resolve; }) });
    assert.equal(clock.perfActiveTrace, undefined);
    const row = clock.perfNodes.nodes.A;
    assert.equal(row.syncMs, 1);
    ms = 25;
    b.run({ mark });
    assert.equal(row.syncMs, 1);
    assert.equal(clock.perfNodes.nodes.B.syncMs, 10);
    assert.equal(clock.perfActiveTrace, undefined);
    ms = 51;
    release();
    await pending;
    assert.equal(row.syncMs, 3);
    assert.equal(row.totalMs, 53);
});

test('for-await does not trace iterator waits and preserves labelled continue and async cleanup', async () => {
    let ms = 0;
    const clock = { hrtime: { bigint: () => BigInt(ms) * 1000000n } };
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode(`
        outer: for await (const num of msg.iterator) {
            msg.mark(num);
            if (num === 1) continue outer;
            break;
        }
        msg.mark(3);
    `, 'iterator')} })`, { __perfProcess: clock, env: { get: () => undefined } });
    let num = 0, closed = false;
    const iterator = {
        [Symbol.asyncIterator]() { return this; },
        async next() {
            assert.equal(clock.perfActiveTrace, undefined);
            ms += 50;
            return { value: ++num, done: false };
        },
        async return() {
            assert.equal(clock.perfActiveTrace, undefined);
            ms += 50;
            closed = true;
            return { done: true };
        }
    };
    await handler({ iterator, mark: n => { ms += n; } });
    assert.equal(closed, true);
    assert.equal(clock.perfNodes.nodes.iterator.syncMs, 6);
    assert.equal(clock.perfNodes.nodes.iterator.totalMs, 156);
});

test('parenthesized async arrow awaits keep native values and release the trace', async () => {
    let ms = 0, release;
    const clock = { hrtime: { bigint: () => BigInt(ms) * 1000000n } };
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode(`
        const read = async () => (await (msg.mark(1), msg.wait));
        return (await read()) + 1;
    `, 'arrow')} })`, { __perfProcess: clock, env: { get: () => undefined } });
    const pending = handler({ wait: new Promise(resolve => { release = resolve; }), mark: n => { ms += n; } });
    assert.equal(clock.perfActiveTrace, undefined);
    ms = 51;
    release(41);
    assert.equal(await pending, 42);
    assert.equal(clock.perfNodes.nodes.arrow.syncMs, 1);
});

test('Health sees sync segments before settlement and excludes pre-reset time after resumption', async () => {
    let elapsed = 0, wall = 100, release;
    const clock = { hrtime: { bigint: () => BigInt(elapsed) * 1000000n } };
    const handler = vm.runInNewContext(`(async msg => { ${wrapNode(`
        msg.mark(500);
        await msg.wait;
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

test('replay attribution excludes nested hour planning and respects disabled tracing', () => {
    const name = 'Battery + Grid Controller';
    const body = require('../flows.json').find(n => n.name === name && n.type === 'function').func;
    for (const enabled of [false, true]) {
        const proc = { hrtime: process.hrtime };
        let clock = 0;
        const node = loadNode(name, body, undefined, {
            __perfProcess: proc, gridPerfHooks: { performance: { now: () => ++clock } }
        });
        node.global.set('featureFlags', { 'grid-stage-timing': { enabled: true } });
        node.run({ topic: 'grid-live-second' }, { now: 1796405700000,
            env: { PERF_NODES_ENABLED: String(enabled), TEST_GX_HOUR_BUDGET: '1' } });
        if (!enabled) {
            assert.equal(clock, 0);
            assert.equal(proc.perfNodes, undefined);
            continue;
        }
        const blocks = proc.perfNodes.gridBlocks;
        assert.equal(blocks.planGridHour.syncMs, 1);
        assert.equal(blocks.gridDecisionStage.syncMs, 2); // three ticks minus one in the planner
        assert.equal(blocks.gridAdmission.calls, 1);
        assert.equal(blocks.gridEarlyReturn, undefined);
    }
});

test('grid-stage-timing is opt-in, stops immediately and never changes outputs', () => {
    const name = 'Battery + Grid Controller';
    const body = require('../flows.json').find(n => n.name === name && n.type === 'function').func;
    const proc = { hrtime: process.hrtime };
    const node = loadNode(name, body, undefined, { __perfProcess: proc, gridPerfHooks: { performance } });
    const reference = loadNode(name, body, undefined, { __perfProcess: { hrtime: process.hrtime }, gridPerfHooks: { performance } });
    for (const [i, enabled] of [undefined, false, true, false].entries()) {
        if (enabled !== undefined) node.global.set('featureFlags', { 'grid-stage-timing': { enabled } });
        for (const [topic, payload] of [['battery-voltage', 53], ['battery-consumed-ah', -105],
            ['grid-power', 4600], ['grid-live-second'], ['grid-control-tick']]) {
            const opts = { now: 1796405700000 + i * 2000 };
            assert.deepEqual(node.run({ topic, payload }, opts).result, reference.run({ topic, payload }, opts).result);
        }
        const blocks = proc.perfNodes.gridBlocks;
        assert.equal(blocks.gridEarlyReturn?.calls ?? 0, i < 2 ? 0 : 3);
        assert.equal(blocks.gridDecisionStage?.calls ?? 0, i < 2 ? 0 : 1);
    }
});
