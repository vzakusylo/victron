'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { loadNode, readSource, ROOT } = require('./harness');

const start = Date.parse('2026-11-16T12:59:30Z');

function legacyHighResolution(model) {
    const state = context.get("gridLiveSeconds");
    return [state?.previous, state?.current].filter(segment => segment?.over &&
        segment.hour >= model.start && segment.hour < model.end)
        .map(({ hour, rows }) => ({ hour, plot: rows.map(
            ([second, gridW, loadW, , batteryW, setpointW, tierW, peakShaving, overTier]) =>
                [second, gridW, loadW, batteryW == null ? null : Math.round(batteryW),
                    setpointW, tierW, peakShaving, overTier].join(",")).join("\n") }));
}

test('high-resolution plots match legacy projection and cache only eligible row identities', () => {
    const file = '01 Battery + Grid Controller.js';
    const source = readSource(file);
    const helper = source.split('const now = new Date();')[0];
    let projections = 0;
    const tracked = second => {
        const row = [second, null, 6400, 5, second % 2 ? null : -132.6, null, 5000, 1, 0,
            null, 1, 2, 3, 4, 5, 6, 7, 8, 9];
        const watts = row[4];
        Object.defineProperty(row, 4, { get() { projections++; return watts; } });
        return row;
    };
    const sourceWithProbe = helper + '\nreturn msg.model ? gridLiveHighResolution(msg.model) : globalThis.gridLivePlotCache;';
    const control = loadNode(file, sourceWithProbe);
    const reference = loadNode(file, `${legacyHighResolution}\nreturn legacyHighResolution(msg.model);`);
    const HOUR = 3600000;
    const hour = start + 30000;
    const segment = (hour, count) => ({ hour, over: true, rows: Array.from({ length: count }, (_, i) => tracked(i)) });
    const state = { previous: segment(hour - HOUR, 3600), current: segment(hour, 3570) };
    for (const node of [control, reference]) node.context.set('gridLiveSeconds', state);
    const model = { start: hour - HOUR, end: hour + HOUR };
    function compare(count) {
        const expected = reference.run({ model }).result;
        projections = 0;
        assert.deepEqual(control.run({ model }).result, expected);
        assert.equal(projections, count);
    }
    state.previous.over = false;
    model.end = hour;
    compare(0);
    assert.equal(control.run({}).result, undefined);
    state.previous.over = true;
    model.end += HOUR;
    compare(7170);
    for (let second = 3570; second < 3600; second++) state.current.rows.push(tracked(second));
    compare(30);
    compare(0);
    const cache = control.run({}).result;
    assert.ok(cache instanceof WeakMap);
    const closed = state.current;
    assert.deepEqual(cache.get(closed.rows), { count: 3600, plot: reference.run({ model }).result[1].plot });
    state.previous = closed;
    state.current = { hour: hour + HOUR, over: true, rows: [tracked(4), tracked(9)] };
    model.start += HOUR;
    model.end += HOUR;
    compare(2);
    state.previous = { ...closed, rows: [...closed.rows.slice(0, -1), tracked(3598)] };
    compare(3600);
    state.current.rows.pop();
    compare(1);
    compare(0);
    assert.deepEqual(control.context.data, { gridLiveSeconds: state });
    assert.deepEqual(Reflect.ownKeys(cache), []);

    const restarted = loadNode(file, sourceWithProbe);
    const persisted = { gridLiveSeconds: state, gridLivePlotCache: {} };
    for (const [key, value] of Object.entries(persisted)) restarted.context.set(key, value);
    assert.equal(restarted.run({}).result, undefined);
    assert.deepEqual(restarted.run({ model }).result, reference.run({ model }).result);
    assert.notEqual(restarted.run({}).result, cache);
    assert.deepEqual(restarted.context.data, persisted);
});

test('fixed-clock recording and controller output match legacy across hourly rollover', () => {
    const file = '01 Battery + Grid Controller.js';
    const source = readSource(file);
    const legacy = source.replace(/^function gridLiveHighResolution\(model\) \{[\s\S]*?^\}/m,
        legacyHighResolution.toString().replace('legacyHighResolution', 'gridLiveHighResolution'));
    assert.notEqual(source, legacy);
    const pair = [loadNode(file, source), loadNode(file, legacy)];
    let publications = 0;
    let twoHours = false;
    function send(topic, payload, seconds) {
        const [after, before] = pair.map(node => node.run({ topic, payload }, { now: start + seconds * 1000 }));
        assert.deepEqual(after, before);
        const plots = after.result?.[9]?.payload.gridLive?.seconds;
        if (plots?.length) publications++;
        if (plots?.length === 2) twoHours = true;
    }
    send('battery-voltage', 53, 0);
    send('battery-consumed-ah', -40, 0);
    send('grid-power', 6200, 0);
    send('ac-load-power', 6400, 0);
    send('Grid live battery current', -3.25, 0);
    for (let second = 0; second <= 90; second++) {
        if (second % 11 === 0) send('ac-load-power', 6400, second);
        const current = pair[0].context.get('gridLiveSeconds')?.current;
        const prefix = current?.rows.slice();
        const values = prefix?.map(row => [...row]);
        if (second % 7 !== 1) send('grid-live-second', undefined, second);
        if (current) for (const [i, row] of prefix.entries()) {
            assert.equal(current.rows[i], row);
            assert.deepEqual(current.rows[i], values[i]);
        }
        if (second % 2 === 0) send('grid-control-tick', undefined, second);
    }
    assert.ok(publications >= 2);
    assert.ok(twoHours);
});

function storageFixture(t, gridLiveZlib = zlib) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-live-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const local = file => path.join(root, file.split('/grid-control-logs/')[1]);
    const promises = Object.fromEntries(['mkdir', 'stat', 'open', 'writeFile', 'readdir', 'unlink', 'appendFile', 'rename']
        .map(method => [method, (file, ...args) => fs.promises[method](local(file),
            ...(method === 'rename' ? [local(args[0])] : args))]));
    for (const dir of ['grid-live', 'grid-live-1s']) fs.mkdirSync(path.join(root, dir));
    const source = readSource('01 Battery + Grid Controller.js').split('const now = new Date();')[0];
    const node = loadNode('01 Battery + Grid Controller.js', source + `
        return { gridLivePersist, gridLiveRestore, gridLiveSecondsPersist, gridLiveSecondsRestore,
            gridLiveSecondsSelection };`, undefined, { gridLiveFs: { promises }, gridLiveZlib });
    const { result: api, warnings } = node.run({});
    return { root, node, api, warnings, globals: { gridLiveFs: { promises }, gridLiveZlib } };
}

test('an oversized closed day warns once and does not block newer archives', async t => {
    const { root, api, warnings } = storageFixture(t);
    const file = name => path.join(root, 'grid-live', name);
    const oldest = '2026-11-14.jsonl';
    fs.writeFileSync(file(oldest), Buffer.alloc(2 * 1024 * 1024 + 1));
    for (const newer of ['2026-11-15.jsonl', '2026-11-16.jsonl']) {
        fs.writeFileSync(file(newer), '{}\n');
    }
    const at = Date.parse('2026-11-16T23:00:30Z');
    const state = { nextFlush: at, pending: [] };
    await api.gridLivePersist(state, at);
    assert.deepEqual(fs.readdirSync(file('')).sort(),
        [oldest, '2026-11-15.jsonl.gz', '2026-11-16.jsonl']);
    await api.gridLivePersist(state, at + 300000);
    assert.deepEqual(fs.readdirSync(file('')).sort(),
        [oldest, '2026-11-15.jsonl.gz', '2026-11-16.jsonl.gz']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /2026-11-14\.jsonl: recording size limit exceeded/);
});

test('midnight rotates only closed days, retries interrupted publication and restores mixed days', async t => {
    const { root, api } = storageFixture(t);
    const file = name => path.join(root, 'grid-live', name);
    const at = Date.parse('2026-11-16T23:00:30Z');
    const before = JSON.stringify({ at: at - 60000 }) + '\n';
    const after = { at: at - 30000 };
    fs.writeFileSync(file('2026-11-16.jsonl'), before);
    fs.writeFileSync(file('2026-11-16.jsonl.gz.tmp'), 'interrupted');
    fs.writeFileSync(file('2026-11-16.jsonl.gz'), zlib.gzipSync('stale copy'));
    fs.writeFileSync(file('2026-11-02.jsonl'), 'expired');
    fs.writeFileSync(file('2026-11-03.jsonl.gz'), 'expired');
    const state = { nextFlush: at, pending: [after] };
    await api.gridLivePersist(state, at);
    assert.deepEqual(fs.readdirSync(file('')).sort(), ['2026-11-16.jsonl.gz', '2026-11-17.jsonl']);
    assert.equal(zlib.gunzipSync(fs.readFileSync(file('2026-11-16.jsonl.gz'))).toString(), before);
    const restart = { records: [] };
    await api.gridLiveRestore(restart, at);
    assert.deepEqual(restart.records.map(row => row.at), [at - 60000, at - 30000]);
    const late = { at: at - 45000 };
    await api.gridLivePersist({ nextFlush: at, pending: [late] }, at + 300000);
    assert.equal(zlib.gunzipSync(fs.readFileSync(file('2026-11-16.jsonl.gz'))).toString(),
        before + JSON.stringify(late) + '\n');
});

test('fall-back rotation preserves separate hours and the control tick does not await gzip', async t => {
    let started;
    const compressing = new Promise(resolve => { started = resolve; });
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { root, api, globals } = storageFixture(t, {
        gunzip: zlib.gunzip,
        gzip: (input, options, callback) => {
            started();
            gate.then(() => zlib.gzip(input, options, callback));
        }
    });
    t.after(release);
    const file = name => path.join(root, 'grid-live-1s', name);
    const fold = Date.parse('2026-10-25T00:00:00Z');
    const older = '2026-10-25-02+2.csv';
    const newer = '2026-10-25-02+1.csv';
    const expired = '2026-10-11-12+2.csv.gz';
    const csv = 'second,gridW,loadW,batteryA,batteryW,setpointW,tierW,peakShaving,overTier\n0,6000,7000,,,,5000,0,1\n';
    fs.writeFileSync(file(newer), csv);
    fs.writeFileSync(file(expired), 'expired');
    const control = loadNode('01 Battery + Grid Controller.js', undefined, undefined, globals);
    control.flow.set('controllerConstantsOverrides', { HOUR_BUDGET_ENABLED: 0 });
    control.run({ topic: 'grid-power', payload: 6000 }, { now: fold });
    const tick = at => control.run({ topic: 'grid-live-second' }, { now: at }).result;
    tick(fold);
    assert.equal(tick(fold + 3600000), null);
    await compressing;
    try {
        assert.equal(tick(fold + 3601000), null);
        assert.equal(control.context.get('gridLiveSeconds').current.rows.length, 2);
        assert.equal(fs.existsSync(file(older)), true);
    } finally {
        release();
    }
    const state = control.context.get('gridLiveSeconds');
    while (state.writing) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(fs.readdirSync(file('')).sort(), [newer, older + '.gz']);
    assert.deepEqual((await api.gridLiveSecondsSelection()).files, [newer, older]);
    assert.equal((await api.gridLiveSecondsSelection(older)).rows[0][1], 6000);
    const restart = { current: { hour: fold + 3600000 } };
    await api.gridLiveSecondsRestore(restart, restart.current.hour);
    assert.equal(restart.previous.hour, fold);
    assert.equal(restart.previous.rows[0][1], 6000);
});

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

test('winter capture replay preserves the measured one-second tier excursion', () => {
    const file = path.join(__dirname, '..', 'docs', 'grid-hour-budget-data', '2026-12-04-23+1.csv');
    const [, ...lines] = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
    const rows = lines.map(line => line.split(',').map(Number));
    const hour = Date.parse('2026-12-04T23:00:00+01:00');
    const control = loadNode('01 Battery + Grid Controller.js');
    for (const [second, gridW, loadW] of rows) {
        const run = (topic, payload) => control.run({ topic, payload }, {
            now: hour + second * 1000, env: { TEST_GX_HOUR_BUDGET: '0' }
        });
        run('grid-power', gridW);
        run('ac-load-power', loadW);
        run('grid-live-second');
    }
    const measured = control.context.get('gridLiveSeconds').current;
    assert.equal(measured.longestGridOver, 14);
    assert.deepEqual(measured.rows.map(row => [row[0], row[6], row[8]]),
        rows.map(row => [row[0], row[6], row[8]]));
});

test('one-second writer keeps only breached hours using the active seasonal tier', async () => {
    const files = new Map([
        ['2026-07-01-12+2.csv', 'outdated'], ['2026-07-03-12+2.csv', 'retained']
    ]);
    const name = path => path.split('/').at(-1);
    const writes = [];
    const gridLiveFs = { promises: {
        mkdir: async () => {},
        open: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
        writeFile: async (path, text) => { writes.push(name(path)); files.set(name(path), text); },
        readdir: async () => [...files.keys()],
        unlink: async path => files.delete(name(path))
    } };
    const control = loadNode('01 Battery + Grid Controller.js', undefined, undefined, { gridLiveFs });
    control.flow.set('controllerConstantsOverrides', { HOUR_BUDGET_ENABLED: 0 });
    const summer = Date.parse('2026-07-16T10:00:00Z');
    const send = (topic, payload, at) => control.run({ topic, payload }, { now: at });
    const second = at => control.run({ topic: 'grid-live-second' },
        { now: at, env: { TEST_GX_HOUR_BUDGET: '0' } });
    const drain = () => new Promise(resolve => setImmediate(resolve));
    for (let i = 0; i < 3600; i++) {
        const at = summer + i * 1000;
        if (i % 30 === 0 || i === 31) {
            send('grid-power', 2000, at);
            send('ac-load-power', i === 30 ? 2001 : 2000, at);
        }
        if (i === 30) {
            send('battery-voltage', 53, at);
            send('Grid live battery current', -2, at);
            control.context.set('gridLiveSetpoint', { value: 2000, at });
        }
        assert.equal(second(at).result, null);
    }
    second(summer + 3599999);
    const state = control.context.get('gridLiveSeconds');
    assert.equal(state.current.rows.length, 3600);
    assert.equal(state.current.rows[29][8], 0);
    assert.equal(state.current.rows[30][8], 1);
    assert.equal(state.current.rows[30][7], 1);
    assert.equal(state.current.rows[31][8], 0);
    assert.equal(state.current.rows[30][6], 2000);
    assert.deepEqual(writes, []);
    second(summer + 3600000);
    await drain();
    assert.equal(state.previous.rows.length, 3600);
    assert.equal(state.current.rows.length, 1);
    assert.deepEqual(writes, ['2026-07-16-12+2.csv']);
    assert.equal(files.get(writes[0]).trim().split('\n').length, 3601);
    assert.deepEqual(control.context.get('gridLiveSavedHour'), { hour: summer, peakShaving: true });
    assert.equal(files.has('2026-07-01-12+2.csv'), false);
    assert.equal(files.has('2026-07-03-12+2.csv'), true);

    send('grid-power', 2000, summer + 3601000);
    send('ac-load-power', 2000, summer + 3601000);
    second(summer + 3601000);
    second(summer + 7200000);
    await drain();
    assert.equal(state.previous, null);
    assert.equal(writes.length, 1);

    const fold = Date.parse('2026-10-25T00:00:00Z');
    for (const at of [fold, fold + 3600000]) {
        send('grid-power', 5001, at);
        second(at);
        await drain();
    }
    second(fold + 7200000);
    await drain();
    assert.deepEqual(writes.slice(1), ['2026-10-25-02+2.csv', '2026-10-25-02+1.csv']);

    const winter = Date.parse('2026-11-16T12:00:00Z');
    send('grid-power', 5000, winter);
    send('ac-load-power', 5000, winter);
    second(winter);
    assert.equal(state.current.rows[0][6], 5000);
    assert.equal(state.current.over, false);
    send('grid-power', 5001, winter + 1000);
    second(winter + 1000);
    assert.equal(state.current.over, true);
    second(winter + 2000);
    second(winter + 4000);
    assert.equal(state.current.longestGridOver, 2, 'missing seconds break a measured over-tier run');
    assert.deepEqual(second(winter + 5000).warnings, []);
});

test('hour selection validates names, bounds reads, and supports both CSV headers', async () => {
    const source = readSource('01 Battery + Grid Controller.js').split('const now = new Date();')[0];
    const name = '2026-10-25-02+2.csv';
    let text = Buffer.from('second,gridW,loadW,batteryA,batteryW,setpointW,tierW,peakShaving,overTier\n0,6000,7000,,,,5000,0,1\n');
    let entries = [];
    let closed = 0;
    const gridLiveFs = { promises: {
        readdir: async () => entries,
        open: async path => {
            assert.ok(path.endsWith('/' + name));
            return {
                read: async (buffer, offset, length) => ({ bytesRead: text.copy(buffer, offset, offset, offset + length) }),
                close: async () => { closed++; }
            };
        }
    } };
    const node = loadNode('01 Battery + Grid Controller.js', source +
        '\nreturn gridLiveSecondsSelection(msg.name);', undefined, { gridLiveFs });
    const select = name => node.run({ name }).result;
    assert.deepEqual(await select(), { files: [], selected: null, rows: [] });
    entries = [name, '../' + name, name + '\n'].map(name => ({ name, isFile: () => true }));
    await assert.rejects(select('../' + name), /unavailable/);
    assert.deepEqual(await select(), { files: [name], selected: name, rows: [[0, 6000, 7000, 5000, null]] });
    const header = text.toString().split('\n')[0];
    text = Buffer.from(`${header},forceChargeTierHold\n${Array.from({ length: 3600 }, (_, i) =>
        `${i},6000,7000,,,,5000,0,1,1`).join('\n')}\n`);
    const full = await select(name);
    assert.equal(full.rows.length, 3600);
    assert.deepEqual(full.rows.at(-1), [3599, 6000, 7000, 5000, 1]);
    text = Buffer.alloc(1024 * 1024 + 2);
    await assert.rejects(select(name), /size limit/);
    assert.equal(closed, 3);
    node.context.set('gridLiveSeconds', { current: { over: true, rows: [[42, 6500, 7000, null, null, 4900, 5000, 0, 1, 1]] } });
    assert.deepEqual(await select(), { files: ['live', name], selected: 'live', rows: [[42, 6500, 7000, 5000, 1]] });
});

test('dashboard renders detailed hours, preserves coarse spikes, and marks over-tier seconds', () => {
    const template = fs.readFileSync(path.join(ROOT, '65 Grid control status.html'), 'utf8');
    let update;
    const scope = { $watch: (_, handler) => { update = handler; }, $on() {} };
    vm.runInNewContext(template.match(/<script>([\s\S]+)<\/script>/)[1], { scope, setInterval() {} });
    const hour = 3600000;
    const model = {
        start: 0, end: hour * 2, bands: [0, hour],
        points: [{ at: 0, gridW: 3500 }, { at: hour, gridW: 4000, maxGridW: 8000 }],
        seconds: [{ hour, plot: '0,4000,4500,0,4950,5000,0,0\n1,4500,5500,1000,4950,5000,1,1' }]
    };
    update(model);
    assert.match(scope.live.lines[0].path, /^M\S+ M\S+ L\S+$/);
    assert.match(scope.live.spikes[0].path, /h\.1$/);
    assert.equal(scope.live.wattTicks.at(-1).watts, 8000);
    assert.match(scope.live.shaved, /^M[^M]+Z$/);
    assert.match(scope.live.overTier, /^M[\d.]+,14v6$/);
    update(undefined);
    assert.equal(scope.liveModel, model);
});
