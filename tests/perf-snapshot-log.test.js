const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadLifecycle, loadNode, readSource } = require('./harness');
const { wrapNode } = require('../tools/perf/wrap-node');

function replayGrid(now) {
    const file = '01 Battery + Grid Controller.js';
    const source = wrapNode(readSource(file), 'Battery + Grid Controller');
    let ms = 0;
    const proc = { hrtime: { bigint: () => BigInt(ms) * 1000000n } };
    const enabled = loadNode(file, source, undefined, {
        __perfProcess: proc, gridPerfHooks: { performance: { now: () => ++ms } }
    });
    const disabled = loadNode(file, source);
    for (const [topic, payload, offset] of [
        ['battery-voltage', 54, 0],
        ['battery-consumed-ah', -42, 0],
        ['ac-load-power', 6400, 0],
        ['grid-power', 5500, 0],
        ['grid-control-tick', null, 0],
        ['grid-live-second', null, 1000],
        ['grid-live-second', null, 1000],
        ['grid-control-tick', null, 2000],
        ['grid-control-tick', null, 30000],
        ['grid-control-tick', null, 60000],
        ['grid-live-second', null, 3600000],
        ['grid-control-tick', null, 3600000]
    ]) {
        const env = { TEST_GX_HOUR_BUDGET: '1' };
        assert.deepEqual(enabled.run({ topic, payload }, { now: now + offset, env }),
            disabled.run({ topic, payload }, { now: now + offset, env: { ...env, PERF_NODES_ENABLED: 'false' } }), topic);
    }
    assert.deepEqual(enabled.context.data, disabled.context.data);
    assert.deepEqual(enabled.flow.data, disabled.flow.data);
    return proc.perfNodes.gridBlocks;
}

test('the stall sampler ignores short delays, attributes a known long Function and bounds saved events', async () => {
    let elapsed = 0n, tick;
    const proc = { hrtime: { bigint: () => elapsed * 1000000n } };
    await loadLifecycle('66 Read deploy health.init.js', {}, {
        modules: { __perfProcess: proc },
        setInterval: (callback, delay) => { assert.equal(delay, 1000); tick = callback; }
    })();
    elapsed = 2000n;
    tick();
    assert.equal(proc.perfStalls, undefined, 'exactly one second of delay is not a stall');
    elapsed += 2050n;
    proc.perfStallCandidates = [
        { start: 2000000000n, end: 2200000000n, name: 'Before deadline' },
        { start: 2950000000n, end: 3950000000n, name: 'Grid bookkeeping' },
        { start: 3950000000n, end: 4050000000n, name: 'SolaX inverter' }
    ];
    tick();
    assert.equal(proc.perfStalls.count, 1);
    assert.equal(proc.perfStalls.recent[0].node, 'Grid bookkeeping');
    assert.deepEqual(proc.perfStalls.recent[0].nodes, ['Grid bookkeeping', 'SolaX inverter']);
    assert.match(proc.perfStalls.recent[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(proc.perfStalls.recent[0].delayMs, 1050);
    for (let i = 0; i < 51; i++) { elapsed += 2001n; tick(); }
    assert.equal(proc.perfStalls.count, 52);
    assert.equal(proc.perfStalls.recent.length, 50);
    assert.ok(proc.perfStalls.recent.every(stall => stall.node === 'unknown'));
});

test('Health persists bounded, redacted perf snapshots at most once per ten minutes', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-snapshot-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const file = name => path.join(dir, name);
    const today = file('perf-2026-12-05.jsonl');
    fs.writeFileSync(file('perf-2026-11-21.jsonl'), '');
    fs.writeFileSync(file('perf-2026-11-22.jsonl'), '');
    fs.writeFileSync(file('other-2026-11-21.jsonl'), '');
    let scans = 0;
    const disk = {
        ...fs,
        lstatSync: name => name.endsWith('/perf') ? fs.lstatSync(dir) : undefined,
        mkdirSync: () => {},
        readdirSync: (_, options) => { scans++; return fs.readdirSync(dir, options); },
        unlinkSync: name => fs.unlinkSync(file(path.basename(name))),
        openSync: (name, ...args) => fs.openSync(file(path.basename(name)), ...args)
    };
    const now = Date.UTC(2026, 11, 5);
    const proc = {
        pid: 123,
        memoryUsage: () => ({ rss: 500, heapUsed: 300, secret: 'private-host' }),
        resourceUsage: () => ({ maxRSS: 600 }),
        perfStalls: { count: 2, recent: [{ at: now, delayMs: 1200, node: 'Grid bookkeeping' }] },
        perfNodes: { version: 2, since: now, gridBlocks: replayGrid(now), nodes: Object.fromEntries(Array.from({ length: 18 }, (_, i) =>
            ['Node ' + i, { calls: 1, totalMs: i + 0.2, syncMs: 17 - i + 0.125 }])) }
    };
    const flow = { keys: () => Array.from({ length: 12 }, (_, i) => 'private-key-' + i), get: () => 'x'.repeat(151) };
    const health = loadNode('66 Read deploy health.js', undefined, flow, { fs: disk, __perfProcess: proc });
    const tick = offset => health.run({ topic: 'health', error: { message: 'ENOENT' } }, { now: now + offset });
    const first = tick(0);
    assert.deepEqual(first.warnings, []);
    assert.equal(first.result.payload.perf.rows.length, 15);
    const text = fs.readFileSync(today, 'utf8');
    assert.equal(text.split('\n').length, 2);
    assert.doesNotMatch(text, /private/);
    const row = JSON.parse(text);
    assert.equal(row.pid, 123);
    assert.deepEqual(row.gridBlocks, {
        gridOutputStage: { calls: 8, syncMs: 16 },
        gridLiveAppend: { calls: 2, syncMs: 2 },
        gridLiveHighResolution: { calls: 2, syncMs: 2 },
        gridLiveHourClose: { calls: 1, syncMs: 1 },
        advanceGridTracking: { calls: 8, syncMs: 8 },
        planGridHour: { calls: 2, syncMs: 2 }
    });
    assert.deepEqual(row.nodes.map(node => node.totalMs), Array.from({ length: 18 }, (_, i) => i));
    assert.deepEqual(row.nodes.map(node => node.syncMs), Array.from({ length: 18 }, (_, i) => 17 - i + 0.125));
    assert.deepEqual(row.contextSizes, Array(10).fill({ scope: 'flow', approxChars: 200 }));
    assert.deepEqual(row.memoryUsage, { rss: 500, heapUsed: 300 });
    assert.equal(row.maxRSSKiB, 600);
    assert.equal(row.stallCount, 2);
    assert.deepEqual(row.stalls, proc.perfStalls.recent);
    assert.deepEqual(row.heapHistory, [{ at: now, heapUsed: 300 }]);
    assert.equal(fs.existsSync(file('perf-2026-11-21.jsonl')), false);
    assert.equal(fs.existsSync(file('perf-2026-11-22.jsonl')), true);
    assert.equal(fs.existsSync(file('other-2026-11-21.jsonl')), true);
    health.run({ topic: 'perf-reset' }, { now: now + 1 });
    tick(599999);
    assert.equal(scans, 1);
    assert.equal(fs.readFileSync(today, 'utf8'), text);
    fs.truncateSync(today, 3_999_999);
    tick(600000);
    assert.equal(scans, 2);
    assert.equal(fs.statSync(today).size, 3_999_999);

    // The wrapper started before expiry, but Health's wall clock reached the next epoch.
    proc.perfNodes = { version: 2, since: now, gridBlocks: row.gridBlocks,
        nodes: { 'Battery + Grid Controller': { calls: 8, totalMs: 30, syncMs: 30 } } };
    tick(86400000);
    const next = JSON.parse(fs.readFileSync(file('perf-2026-12-06.jsonl'), 'utf8'));
    assert.equal(next.since, now + 86400000);
    assert.deepEqual(next.nodes, []);
    assert.equal(Object.hasOwn(next, 'gridBlocks'), false);
});

test('Health snapshots expose delayed, rejected and recovered CPU samples through the snapshot path', async () => {
    let now = Date.UTC(2026, 11, 5), reads = 0, delayFirst = true, releaseFirst, rejectNext = false;
    class MutableDate extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const fakeFs = {
        ...fs,
        promises: {
            readdir: async () => [],
            readFile(filename) {
                if (filename !== '/proc/stat') return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
                const sample = ++reads;
                if (rejectNext) {
                    rejectNext = false;
                    return Promise.reject(Object.assign(new Error('unavailable'), { code: 'EIO' }));
                }
                const value = `cpu ${sample * 100} 0 0 ${sample * 50} 0 0 0 0\n`;
                if (delayFirst) {
                    delayFirst = false;
                    return new Promise(resolve => { releaseFirst = () => resolve(value); });
                }
                return Promise.resolve(value);
            }
        }
    };
    const proc = {};
    const warnings = [];
    const node = { warn: message => warnings.push(message), error: message => warnings.push(message) };
    const context = { get: () => undefined, set() {} };
    const flow = { keys: () => [], get: () => undefined };
    const env = { get: key => key === 'PERF_NODES_ENABLED' ? 'false' : undefined };
    const gridClock = { hrtime: { bigint: () => BigInt(now) * 1000000n }, uptime: () => now / 1000 };
    const handler = new Function('msg', 'node', 'context', 'flow', 'global', 'env', 'Date', 'Buffer',
        'setTimeout', 'clearTimeout', 'gridClock', 'globalThis', 'fs', '__perfProcess',
        readSource('66 Read deploy health.js'));
    const snapshot = () => handler({ topic: 'health' }, node, context, flow, flow, env, MutableDate, Buffer,
        () => {}, () => {}, gridClock, {}, fakeFs, proc).payload.perf;
    const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

    assert.deepEqual(snapshot().cpuDiagnostic, { at: now, sampleAt: null, rejectionAt: null, pending: true, reason: 'pending' });
    now += 95000;
    assert.deepEqual(snapshot().cpuDiagnostic, { at: now, sampleAt: null, rejectionAt: null, pending: true, reason: 'gap' });
    releaseFirst();
    await flush();
    now += 60000;
    let diagnostic = snapshot().cpuDiagnostic;
    assert.equal(diagnostic.reason, 'baseline', 'the completed baseline rejection remains visible during retry');
    assert.equal(diagnostic.pending, true);
    assert.equal(diagnostic.rejectionAt, now - 60000);
    await flush();
    now++;
    let fresh = snapshot();
    assert.equal(fresh.cpuDiagnostic.reason, null);
    assert.equal(fresh.cpuDiagnostic.pending, false);
    assert.equal(fresh.cpuDiagnostic.sampleAt, fresh.cpu.at);

    now += 60000;
    rejectNext = true;
    snapshot();
    await flush();
    now++;
    diagnostic = snapshot().cpuDiagnostic;
    assert.equal(diagnostic.reason, 'unavailable');
    assert.equal(diagnostic.pending, false);
    assert.equal(diagnostic.rejectionAt, now - 1);
    assert.ok(warnings.some(message => message === 'CPU health sample unavailable: EIO'));

    now += 60000;
    snapshot();
    await flush();
    now += 60000;
    snapshot();
    await flush();
    now++;
    fresh = snapshot();
    assert.equal(fresh.cpuDiagnostic.reason, null);
    assert.equal(fresh.cpuDiagnostic.pending, false);
    assert.equal(fresh.cpuDiagnostic.sampleAt, fresh.cpu.at);
    delayFirst = true;
    now += 60000;
    snapshot();
    now += 95000;
    assert.equal(snapshot().cpuDiagnostic.reason, 'gap');
    releaseFirst();
    await flush();
});

test('normal-cadence perf snapshots retain a completed CPU rejection through retry and clear it on recovery', async () => {
    const base = Date.UTC(2026, 11, 5), persisted = [];
    let now = base, reads = 0, rejectAt = base + 9 * 60000;
    class MutableDate extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const missing = () => Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const missingSync = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    const fakeFs = {
        constants: fs.constants,
        promises: {
            async readdir() { return []; },
            readFile(filename) {
                if (filename !== '/proc/stat') return missing();
                if (now === rejectAt) {
                    rejectAt = null;
                    return Promise.reject(Object.assign(new Error('rejected'), { code: 'EIO' }));
                }
                reads++;
                return Promise.resolve(`cpu ${reads * 100} 0 0 ${reads * 60} 0 0 0 0\n`);
            }
        },
        lstatSync(filename) { return { isDirectory: () => filename.endsWith('/perf'), isFile: () => false }; },
        mkdirSync() {},
        readdirSync() { return []; },
        openSync() { return 1; },
        fstatSync() { return { isFile: () => true, size: 0 }; },
        writeSync(_fd, line) { persisted.push(JSON.parse(line.toString())); return line.length; },
        closeSync() {},
        statSync: missingSync,
        readFileSync: missingSync,
        existsSync() { return false; }
    };
    const proc = { pid: 123, memoryUsage: () => ({ rss: 500, heapUsed: 300 }) };
    const node = { warn() {}, error() {} };
    const context = { get: () => undefined, set() {} };
    const flow = { keys: () => [], get: () => undefined };
    const env = { get: key => key === 'PERF_NODES_ENABLED' ? 'true' : undefined };
    const gridClock = { hrtime: { bigint: () => BigInt(now) * 1000000n }, uptime: () => now / 1000 };
    const handler = new Function('msg', 'node', 'context', 'flow', 'global', 'env', 'Date', 'Buffer',
        'setTimeout', 'clearTimeout', 'gridClock', 'globalThis', 'fs', '__perfProcess',
        readSource('66 Read deploy health.js'));
    const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    for (let elapsed = 0; elapsed <= 20 * 60000; elapsed += 60000) {
        now = base + elapsed;
        handler({ topic: 'health' }, node, context, flow, flow, env, MutableDate, Buffer,
            () => {}, () => {}, gridClock, {}, fakeFs, proc);
        await flush();
    }
    assert.deepEqual(persisted.map(row => row.at), [base, base + 10 * 60000, base + 20 * 60000]);
    const retry = persisted[1].cpuDiagnostic;
    assert.equal(retry.reason, 'unavailable');
    assert.equal(retry.pending, true);
    assert.equal(retry.rejectionAt, base + 9 * 60000);
    assert.equal(persisted[1].cpu, null);
    const recovered = persisted[2];
    assert.ok(recovered.cpu && recovered.cpu.at > base + 10 * 60000);
    assert.equal(recovered.cpuDiagnostic.reason, null);
    assert.equal(recovered.cpuDiagnostic.rejectionAt, null);
    assert.equal(recovered.cpuDiagnostic.pending, true);
});

test('Health CPU sampling tolerates jitter in 30-second ticks without overlap or relaxing gap rejection', async () => {
    const base = Date.UTC(2026, 11, 5);
    let now = base, reads = 0, releaseFirst;
    class MutableDate extends Date {
        constructor(...args) { super(...(args.length ? args : [now])); }
        static now() { return now; }
    }
    const missing = () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    const fakeFs = {
        ...fs,
        promises: {
            readdir: async () => [],
            readFile(filename) {
                if (filename !== '/proc/stat') return Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' }));
                const sample = ++reads;
                const text = `cpu ${sample * 50} 0 0 ${sample * 50} 0 0 0 0\n`;
                if (sample === 1) return new Promise(resolve => { releaseFirst = () => resolve(text); });
                return Promise.resolve(text);
            }
        },
        lstatSync: () => undefined,
        statSync: missing,
        readFileSync: missing
    };
    const proc = {};
    const nodeEvents = new EventEmitter();
    const node = { on: nodeEvents.on.bind(nodeEvents), warn() {}, error() {} };
    const context = { get: () => undefined, set() {} };
    const flow = { keys: () => [], get: () => undefined };
    const env = { get: key => key === 'PERF_NODES_ENABLED' ? 'false' : undefined };
    const gridClock = { hrtime: { bigint: () => BigInt(now) * 1000000n }, uptime: () => now / 1000 };
    const handler = new Function('msg', 'node', 'context', 'flow', 'global', 'env', 'Date', 'Buffer',
        'setTimeout', 'clearTimeout', 'gridClock', 'globalThis', 'fs', '__perfProcess',
        readSource('66 Read deploy health.js'));
    const call = topic => handler({ topic }, node, context, flow, flow, env, MutableDate, Buffer,
        () => {}, () => {}, gridClock, {}, fakeFs, proc);
    const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

    call('health');
    await flush();
    assert.equal(reads, 1);
    assert.equal(proc.gxCpuHealth.pending, true);
    now = base + 15000;
    call('perf-reset');
    nodeEvents.emit('close');
    assert.equal(proc.gxCpuHealth.pending, true, 'reset and close leave the in-flight process-level read intact');
    now = base + 30000;
    call('health');
    assert.equal(reads, 1, 'a pending read prevents overlap');
    releaseFirst();
    await flush();
    assert.equal(proc.gxCpuHealth.pending, false);

    const tick = async elapsed => {
        now = base + elapsed;
        const result = call('health').payload.perf;
        await flush();
        return result;
    };
    await tick(60000);
    assert.equal(reads, 2);
    await tick(90001);
    assert.equal(reads, 2);
    await tick(119999);
    assert.equal(reads, 3, 'a tick just under 60 seconds is accepted with schedule tolerance');
    const at150 = await tick(150002);
    assert.ok(at150.cpu, 'the prior good sample is still within its 90-second validity window');
    assert.equal(at150.cpu.at, base + 119999);
    await tick(180002);
    assert.equal(reads, 4);
    const at210 = await tick(210002);
    assert.ok(at210.cpu);
    assert.equal(at210.cpu.at, base + 180002);
});

test('live stage timers survive the performance JSONL writer and interval reader', () => {
    const { summarize } = require('../tools/perf/grid-replay-timing');
    const log = new Function(readSource('lib/perf-snapshot-log.js') + '\nreturn logPerfSnapshot;')();
    const name = 'Battery + Grid Controller';
    const body = require('../flows.json').find(n => n.type === 'function' && n.name === name).func;
    const proc = { pid: 123, hrtime: process.hrtime };
    const node = loadNode(name, body, undefined, { __perfProcess: proc, gridPerfHooks: { performance } });
    node.global.set('featureFlags', { 'grid-stage-timing': { enabled: true } });
    const snapshots = [];
    const disk = { ...fs, mkdirSync() {}, lstatSync: () => ({ isDirectory: () => true }),
        readdirSync: () => [], openSync: () => 1, fstatSync: () => ({ isFile: () => true, size: 0 }),
        writeSync(fd, line) { snapshots.push(JSON.parse(line.toString())); return line.length; }, closeSync() {} };
    for (const now of [1796405700000, 1796406300000]) {
        for (const [topic, payload] of [['battery-voltage', 53], ['battery-consumed-ah', -105],
            ['grid-power', 4600], ['grid-live-second'], ['grid-control-tick']]) {
            node.run({ topic, payload }, { now });
        }
        log(disk, proc, 'perf', now, { enabled: true, since: proc.perfNodes.since, memory: [], sizes: [],
            cpuDiagnostic: { at: now, sampleAt: null, reason: 'pending' } },
            [{ name, ...proc.perfNodes.nodes[name] }], assert.fail);
    }
    assert.deepEqual(snapshots[0].cpuDiagnostic,
        { at: 1796405700000, sampleAt: null, reason: 'pending' });
    const report = summarize(snapshots);
    assert.equal(report.seconds, 600);
    assert.equal(report.calls, 5);
    assert.equal(snapshots[1].gridBlocks.gridDecisionStage.calls, 2);
});
