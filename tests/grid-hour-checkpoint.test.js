'use strict';
process.env.TZ = 'Europe/Oslo';
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadLifecycle, loadNode, readSource } = require('./harness');

const hour = Date.parse('2026-12-04T07:00:00+01:00');
const turn = () => new Promise(resolve => setImmediate(resolve));

function storage() {
    const files = new Map();
    const usage = new Map();
    const filesFor = path => path.includes('/grid-usage/') ? usage : files;
    const readFileSync = path => {
        if (!filesFor(path).has(path)) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
        return filesFor(path).get(path);
    };
    const gridHourFs = {
        readFileSync,
        statSync: path => ({ size: Buffer.byteLength(readFileSync(path)) }),
        promises: {
            mkdir: async () => {},
            readdir: async () => [],
            writeFile: async (path, text) => filesFor(path).set(path, text),
            rename: async (temporary, path) => {
                filesFor(path).set(path, readFileSync(temporary));
                filesFor(temporary).delete(temporary);
            }
        }
    };
    return { files, gridHourFs };
}

function freshRuntime(disk, holder = {}) {
    const control = loadNode('01 Battery + Grid Controller.js');
    const book = loadNode('63 Grid bookkeeping.js', undefined, control.flow,
        { gridHourFs: disk.gridHourFs, __perfProcess: holder });
    const send = (topic, payload, seconds) => control.run({ topic, payload }, { now: hour + seconds * 1000 });
    return {
        book,
        tick(seconds) {
            const time = { now: hour + seconds * 1000 };
            const outputs = send('grid-control-tick', undefined, seconds).result;
            return book.run(outputs[7], time);
        },
        seed(seconds) {
            send('battery-voltage', 53, seconds);
            send('battery-consumed-ah', -40, seconds);
            send('grid-power', 2700, seconds);
            send('ac-load-power', 1800, seconds);
            send('pv-charger-power', 300, seconds);
        }
    };
}

test('hour checkpoint survives a 07:53 restart with a serialized legacy monitor', async () => {
    const disk = storage();
    const before = freshRuntime(disk);
    before.seed(0);
    before.tick(0);
    before.tick(3150);
    assert.equal(before.book.context.get('gridUsageMonitor'), undefined);
    await turn();
    assert.equal(disk.files.size, 1, 'replace the temporary file atomically');
    const after = freshRuntime(disk);
    after.book.context.set('gridUsageMonitor', {});
    after.seed(3180);
    after.tick(3180);
    assert.equal(after.book.context.get('hourBudget').usedWh, 2362.5);
    assert.equal(after.book.context.get('hourBudget').fullHourCoverage, false);
    after.tick(3598);
    const closed = after.tick(3600).result[1];
    assert.equal(closed.topic, 'hourly-energy');
    assert.equal(closed.payload.hourKey, '2026-12-04 07');
    assert.equal(closed.payload.gridWh, 2676);
    assert.equal(closed.payload.acWh, 1784);
    assert.equal(closed.payload.solarWh, 297);
    assert.equal(closed.payload.peakW, 2700);
    assert.equal(closed.payload.coverageMin, 59);
    assert.equal(after.book.context.get('tariffDay').peakBillableWh, 2676);
    assert.equal(after.book.context.get('hourBudget').omittedMs, undefined);
});

test('a monitor exception is warned about without skipping hourly accounting', () => {
    const holder = { gridUsageMonitors: new Map([['63 Grid bookkeeping.js', {
        sample() { throw new Error('monitor unavailable'); }
    }]]) };
    const runtime = freshRuntime(storage(), holder);
    runtime.seed(0);
    const tick = runtime.tick(0);
    assert.ok(tick.warnings.some(text => text.includes('monitor unavailable')));
    assert.equal(runtime.book.context.get('hourBudget').hourKey, '2026-12-04 07');
});

test('bookkeeping reuses its monitor until On Stop, then creates a new instance', () => {
    const disk = storage();
    const holder = {};
    const before = freshRuntime(disk, holder);
    before.seed(0);
    before.tick(0);
    const key = '63 Grid bookkeeping.js';
    const original = holder.gridUsageMonitors.get(key);
    assert.equal(typeof original.sample, 'function');
    before.tick(2);
    assert.equal(holder.gridUsageMonitors.get(key), original);

    loadLifecycle('63 Grid bookkeeping.stop.js', before.book.context, { modules: { __perfProcess: holder } })();
    assert.equal(holder.gridUsageMonitors.has(key), false);
    const after = freshRuntime(disk, holder);
    after.seed(4);
    after.tick(4);
    const replacement = holder.gridUsageMonitors.get(key);
    assert.equal(typeof replacement.sample, 'function');
    assert.notEqual(replacement, original);
});

test('invalid and older-hour checkpoints cannot contaminate the current hour', async () => {
    const disk = storage();
    const before = freshRuntime(disk);
    before.seed(0);
    before.tick(0);
    before.tick(3150);
    await turn();
    const after = freshRuntime(disk);
    after.seed(3610);
    const stale = after.tick(3610);
    assert.equal(stale.result[1], null);
    assert.equal(after.book.context.get('hourBudget').usedWh, 0);
    const [file] = disk.files.keys();
    disk.files.set(file, '{invalid');
    const corrupt = freshRuntime(disk);
    corrupt.seed(3180);
    const output = corrupt.tick(3180);
    assert.match(output.warnings.join('\n'), /Grid hour restore failed/);
    assert.equal(corrupt.book.context.get('hourBudget').usedWh, 0);
});

test('On Start clears a stale write marker without overwriting surviving totals', async () => {
    const disk = storage();
    const runtime = freshRuntime(disk);
    runtime.seed(0);
    runtime.tick(0);
    runtime.tick(15);
    const budget = runtime.book.context.get('hourBudget');
    runtime.book.context.set('gridHourCheckpoint', { writing: true });

    new Function('context', readSource('63 Grid bookkeeping.init.js'))(runtime.book.context);
    runtime.tick(15);
    assert.deepEqual(runtime.book.context.get('hourBudget'), budget);
    runtime.tick(45);
    await turn();

    assert.equal(disk.files.size, 1);
    const [saved] = disk.files.values();
    assert.equal(JSON.parse(saved).hourBudget.usedWh, 33.75);
});
