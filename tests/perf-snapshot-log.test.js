const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadLifecycle, loadNode } = require('./harness');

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
    proc.perfStallCandidate = { end: (elapsed - 50n) * 1000000n, name: 'Grid bookkeeping' };
    tick();
    assert.equal(proc.perfStalls.count, 1);
    assert.equal(proc.perfStalls.recent[0].node, 'Grid bookkeeping');
    assert.equal(proc.perfStalls.recent[0].delayMs, 1050);
    for (let i = 0; i < 21; i++) { elapsed += 2001n; tick(); }
    assert.equal(proc.perfStalls.count, 22);
    assert.equal(proc.perfStalls.recent.length, 20);
    assert.ok(proc.perfStalls.recent.every(stall => stall.node === undefined));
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
        memoryUsage: () => ({ rss: 500, heapUsed: 300, secret: 'private-host' }),
        resourceUsage: () => ({ maxRSS: 600 }),
        perfStalls: { count: 2, recent: [{ at: now, delayMs: 1200, node: 'Grid bookkeeping' }] },
        perfNodes: { since: now, nodes: Object.fromEntries(Array.from({ length: 18 }, (_, i) =>
            ['Node ' + i, { calls: 1, totalMs: i + 0.2 }])) }
    };
    const flow = { keys: () => Array.from({ length: 12 }, (_, i) => 'private-key-' + i), get: () => 'x'.repeat(151) };
    const health = loadNode('66 Read deploy health.js', undefined, flow, { fs: disk, __perfProcess: proc });
    const tick = offset => health.run({ topic: 'health', error: { message: 'ENOENT' } }, { now: now + offset });
    assert.deepEqual(tick(0).warnings, []);
    const text = fs.readFileSync(today, 'utf8');
    assert.equal(text.split('\n').length, 2);
    assert.doesNotMatch(text, /private/);
    const row = JSON.parse(text);
    assert.deepEqual(row.nodes.map(node => node.totalMs), Array.from({ length: 15 }, (_, i) => 17 - i));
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
    fs.truncateSync(today, 1_999_999);
    tick(600000);
    assert.equal(scans, 2);
    assert.equal(fs.statSync(today).size, 1_999_999);
});
