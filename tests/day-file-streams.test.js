'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { loadNode, loadLifecycle, readSource } = require('./harness');
const flows = require('../flows.json');

const now = new Date(2026, 10, 25, 12).getTime();
const day = '2026-11-25';
const logs = '/data/home/nodered/grid-control-logs';
const load = (name, modules) => loadNode(name, undefined, undefined, modules);

async function dayWriter(name, modules) {
    const writer = load(name + '.js', modules);
    const warnings = [], timers = new Set();
    const opts = { now, modules, error: text => warnings.push(text),
        setInterval(tick, ms) {
            assert.equal(ms, 20000);
            timers.add(tick);
            return tick;
        },
        clearInterval: tick => timers.delete(tick)
    };
    const start = loadLifecycle(name + '.init.js', writer.context, opts);
    const close = loadLifecycle(name + '.stop.js', writer.context, opts);
    await start();
    assert.equal(timers.size, 1);
    return { ...writer, warnings, timers, start, tick: () => [...timers][0](), close };
}

function fixture(t, files) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nr8-history-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const local = file => path.join(root, file.replace(/^\/data\/home\/nodered\//, ''));
    for (const [file, contents] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(local(file)), { recursive: true });
        fs.writeFileSync(local(file), contents);
    }
    const opened = [];
    return { local, opened, modules: { zlib, fs: { promises: {
        readdir: (file, options) => fs.promises.readdir(local(file), options),
        open: (file, flags) => { opened.push(file); return fs.promises.open(local(file), flags); },
        stat: file => fs.promises.stat(local(file)),
        unlink: file => fs.promises.unlink(local(file)),
        access: file => fs.promises.access(local(file)),
        mkdir: (file, options) => fs.promises.mkdir(local(file), options),
        readFile: file => fs.promises.readFile(local(file)),
        writeFile: (file, data) => fs.promises.writeFile(local(file), data),
        appendFile: (file, data) => fs.promises.appendFile(local(file), data),
        rename: (from, to) => fs.promises.rename(local(from), local(to)),
        copyFile: (from, to) => fs.promises.copyFile(local(from), local(to))
    } } } };
}

test('whole-file history paths no longer go through exec', () => {
    const formerExecs = ['Read selected summary file', 'Read heat pump history', 'Read automation log',
        'Read payback data', 'Read month energy history'];
    assert.ok(!flows.some(n => n.type === 'exec' && formerExecs.includes(n.name)));
    const month = flows.find(n => n.name === 'Read month energy history');
    assert.deepEqual(month.wires, [['grid-bookkeeping-01', '3e942ddd06fba83c']]);
});

test('selected day reads the legacy fallback and only its rows from the monthly CSV', async t => {
    const fallback = day + ' 09:00 | Grid 100Wh | AC 200Wh | Sol 3Wh\n';
    const csv = day + ' 09,120,240,4\n' + day + ' 10,180,360,5';
    const { modules, opened } = fixture(t, { [`${logs}/energy-${day}.log`]: fallback,
        [`${logs}/energy-2026-11.csv`]: 'hour,grid_wh\n2026-11-24 09,0,0,0\n' + csv });
    const resolver = load('18 Resolve selected summary day.js', modules);
    const call = resolver.run({ topic: 'dashboard-refresh' }, { now });
    assert.equal(call.sent[0][1].topic, 'selected-day-summary-loading');
    const [result] = await call.result;
    assert.equal(result.payload, fallback + csv + '\n');
    const model = loadNode('14 Build dashboard hourly widgets.js', undefined, resolver.flow);
    model.run(result, { now });
    assert.equal(model.flow.get('dashboardSelectedSummary').totalGrid, 300);
    assert.deepEqual(opened.map(file => file.slice(logs.length + 1)), [
        `summary-${day}.log`, `energy-${day}.log`, 'energy-2026-11.csv'
    ]);
});

test('heat pump hourly delta files round-trip and bound the data inflated for an hour', t => {
    const recorder = load('36 Record heat pump data.js');
    const start = new Date(2026, 10, 25).getTime();
    const hours = new Map();
    for (let sample = 0; sample < 2880; sample++) {
        const time = start + sample * 30_000;
        const dps = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [101 + i, i]));
        dps[117] = sample % 30;
        recorder.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: time, dps } });
        const [row] = recorder.run({}, { now: time }).result;
        hours.set(row.filename, (hours.get(row.filename) ?? '') + row.payload);
    }
    assert.equal(hours.size, 24);
    const plain = [...hours.values()];
    const hourly = plain.map(hour => zlib.gzipSync(hour));
    const day = plain.join('');
    const daily = zlib.gzipSync(day);
    assert.deepEqual(hourly.map(bytes => zlib.gunzipSync(bytes).toString()), plain);
    assert.equal(zlib.gunzipSync(daily).toString(), day);
    assert.ok(hourly.reduce((sum, bytes) => sum + bytes.length, 0) < Buffer.byteLength(day) / 2);
    t.diagnostic(`synthetic day: ${Buffer.byteLength(day)} B plain, ${hourly.reduce((sum, bytes) => sum + bytes.length, 0)} B hourly gzip, ${daily.length} B daily gzip; largest hour inflates ${Math.max(...plain.map(hour => Buffer.byteLength(hour)))} B`);
});

test('heat pump streams mixed gzip/plain hour files and skips cached days for summary', async t => {
    const section = (dayKey, hour, rows) => `#hp1 ${dayKey} ${hour} cols=101,102,103,108,115,116\n${rows.join('\n')}\n`;
    const first = section(day, '08', ['0,C,C,26,30,6,47,40,500', '30,C,C,26,31,6,47,42,500']);
    const second = section(day, '09', ['0,C,C,26,32,5,47,44,500']);
    const motion = JSON.stringify({ t: now, id: 'motion', source: 'local', dps: { 101: 'pir' } });
    const old = '2026-11-24';
    const { modules, opened } = fixture(t, {
        [`${logs}/heatpump/${day}/08.csv.gz`]: zlib.gzipSync(first),
        [`${logs}/heatpump/${day}/09.csv`]: second,
        [`${logs}/heatpump/${old}/15.csv`]: section(old, '15', ['0,C,C,26,32,5,47,44,500']),
        [`${logs}/sensor-events/${day}.jsonl`]: motion
    });
    const stream = load('38 Build heat pump history.js', modules);
    const model = load('38 Build heat pump history.js', modules);
    for (const n of [stream, model]) n.flow.set('motionSensorId', 'motion');
    const input = { topic: 'day', day };
    const result = await stream.run(input, { now }).result;
    const previous = model.run({ ...input, payload: '#day ' + day + '\n' + first + second + '#motion available\n' + motion }, { now }).result;
    assert.deepEqual(result, previous);
    assert.equal(result.payload.chart.motion.count, 1);
    const motionPath = `${logs}/sensor-events/${day}.jsonl`;
    const archive = fixture(t, {
        [`${logs}/heatpump/${day}/08.csv.gz`]: zlib.gzipSync(first),
        [`${logs}/heatpump/${day}/09.csv`]: second,
        [motionPath + '.gz']: zlib.gzipSync(motion)
    });
    const archived = load('38 Build heat pump history.js', archive.modules);
    archived.flow.set('motionSensorId', 'motion');
    assert.deepEqual(await archived.run(input, { now }).result, result);
    stream.flow.set('hpDayCache2', { [old]: { cachedTest: true } });
    opened.length = 0;
    const summary = await stream.run({ topic: 'summary' }, { now }).result;
    assert.deepEqual(summary.payload.days.map(d => d.day), [day, old]);
    assert.equal(summary.payload.days[1].cachedTest, true);
    assert.ok(!opened.some(file => file.includes(old) || file.includes('sensor-events')));
});

test('heat-pump history reports corrupt gzip instead of treating it as an empty day', async t => {
    const { modules } = fixture(t, { [`${logs}/heatpump/${day}/08.csv.gz`]: 'not gzip' });
    const reader = load('38 Build heat pump history.js', modules);
    const call = reader.run({ topic: 'day', day, utcp: 'get_event_lane' }, { now });
    const [, response] = await call.result;
    assert.match(call.warnings[0], /Heat pump history:/);
    assert.deepEqual(response.payload, { error: 'Could not read heat pump history' });
});

test('automation log groups streamed events, counts terminated lines and prunes old files', async t => {
    const events = [
        { t: now, kind: 'start', rule: 'dhw', cloud: 'DHW controller', run: '1:dhw', live: true, text: 'start' },
        { t: now + 1000, kind: 'write', rule: 'dhw', run: '1:dhw', live: true, text: 'set P23' }
    ];
    const stale = `${logs}/automations/2024-01-01.jsonl`;
    const { modules, local } = fixture(t, {
        [stale]: '{}\n', [`${logs}/automations/${day}.jsonl`]: events.map(JSON.stringify).join('\n') + '\n{partial'
    });
    fs.utimesSync(local(stale), new Date(2024, 0, 1), new Date(2024, 0, 1));
    const log = load('42 Automation log.js', modules);
    const [read] = await log.run({ topic: 'ui', payload: { action: 'open' } }, { now }).result;
    assert.equal(read.payload, null, 'Dashboard should not keep the rendered log in currentValues');
    assert.deepEqual(read.log.days, [{ day, count: 2 }]);
    assert.equal(read.log.note, '1 unreadable lines skipped');
    assert.equal(read.log.items[0].steps.length, 2);
    assert.ok(!fs.existsSync(local(stale)));
    const live = log.run({ topic: 'log', event: { t: now + 2000, kind: 'done', run: '1:dhw', live: true } }, { now: now + 2000 });
    assert.equal(live.result[0].log.items[0].status, 'ok');
});

test('automation log caps restored and live context without pruning the day file', async t => {
    const original = Array.from({ length: 5 }, (_, i) => JSON.stringify({ t: now + i, kind: 'info', text: String(i) })).join('\n') + '\n';
    const name = `${logs}/automations/${day}.jsonl`;
    const { modules, local } = fixture(t, { [name]: original });
    const log = load('42 Automation log.js', modules);
    const opts = { now, env: { AUTOMATION_LOG_CACHE_EVENTS: '3' } };
    const [page] = await log.run({ topic: 'ui', payload: { action: 'open' } }, opts).result;
    assert.match(page.log.note, /latest 3 events/);
    assert.deepEqual(log.context.get('events').map(e => e.text), ['2', '3', '4']);
    log.run({ topic: 'log', event: { t: now + 5, kind: 'info', text: '5' } }, opts);
    assert.deepEqual(log.context.get('events').map(e => e.text), ['3', '4', '5']);
    assert.equal(fs.readFileSync(local(name), 'utf8'), original);
    await log.run({ topic: 'ui', payload: { action: 'open' } },
        { now, env: { AUTOMATION_LOG_CACHE_EVENTS: '0' } }).result;
    assert.equal(log.context.get('events').length, 5);
});

test('blank automation log cache setting uses the default cap rather than disabling it', () => {
    const log = load('42 Automation log.js');
    log.context.set('loaded', day);
    log.context.set('events', Array.from({ length: 2000 }, (_, i) => ({ t: now, kind: 'info', text: String(i) })));
    log.run({ topic: 'log', event: { t: now, kind: 'info', text: 'latest' } },
        { now, env: { AUTOMATION_LOG_CACHE_EVENTS: '' } });
    const events = log.context.get('events');
    assert.equal(events.length, 2000);
    assert.equal(events[0].text, '1');
    assert.equal(events.at(-1).text, 'latest');
});

test('live automation log keeps recent day counts without losing selected-day events', () => {
    const log = load('42 Automation log.js');
    log.context.set('loaded', day);
    for (let i = 120; i >= 0; i--) {
        const t = now - i * 86400000;
        log.run({ topic: 'log', event: { t, kind: 'info', text: 'observation' } }, { now });
    }
    log.run({ topic: 'log', event: { t: now - 100 * 86400000, kind: 'info' } }, { now });
    const { result } = log.run({ topic: 'log', event: { t: now, kind: 'info', text: 'latest' } }, { now });
    assert.equal(log.context.get('days').length, 90);
    assert.deepEqual(result[0].log.days[0], { day, count: 2 });
    assert.deepEqual(result[0].log.items.map(item => item.text), ['observation', 'latest']);
    assert.ok(result[0].log.days.slice(1).every(entry => entry.count === 1));
});

for (const [name, file] of [
    ['74 Append automation log', `automations/${day}.jsonl`],
    ['75 Append air quality', `air/${day}.csv`]
]) {
    test(`${name} replaces a stale timer and drains an active flush on stop`, async t => {
        const { local, modules } = fixture(t, {});
        const filename = `${logs}/${file}`;
        const writer = await dayWriter(name, modules);
        const [oldTimer] = writer.timers;
        const queue = payload => writer.run({ filename, payload }, { now });
        queue('first\n');
        await writer.start();
        assert.equal(writer.timers.size, 1);
        assert.equal(writer.timers.has(oldTimer), false);
        const active = writer.tick();
        queue('second\n');
        const stopped = writer.close();
        assert.equal(writer.timers.size, 0);
        await Promise.all([active, stopped]);
        assert.deepEqual(writer.warnings, []);
        assert.equal(fs.readFileSync(local(filename), 'utf8'), 'first\nsecond\n');
    });
}

test('day writers batch appends, archive closed days losslessly, and prune only expired days', async t => {
    const old = `${logs}/automations/2026-11-24.jsonl`;
    const sensorOld = `${logs}/sensor-events/2026-11-16.jsonl`;
    const sensorOpen = `${logs}/sensor-events/2026-11-17.jsonl`;
    const stale = `${logs}/sensor-events/2024-01-01.jsonl.gz`;
    const air = `${logs}/air/2026-11-24.csv`;
    const current = `${logs}/automations/${day}.jsonl`;
    const event = JSON.stringify({ t: now - 86400000, kind: 'info', text: 'sample' }) + '\n';
    const sample = '01:00:00,450,0,0,100,20,48\n';
    const { local, modules } = fixture(t, {
        [old]: event, [sensorOld]: event, [sensorOpen]: event, [stale]: zlib.gzipSync(event), [air]: sample
    });

    const writer = await dayWriter('74 Append automation log', modules);
    const first = writer.run({ filename: current, payload: event }, { now });
    const second = writer.run({ filename: current, payload: event }, { now });
    assert.equal(first.timers.length, 0);
    assert.equal(second.timers.length, 0);
    assert.equal(fs.existsSync(local(current)), false);
    await writer.tick();
    assert.deepEqual(writer.warnings, []);
    assert.equal(fs.readFileSync(local(current), 'utf8'), event.repeat(2));
    for (const file of [old, sensorOld]) {
        assert.equal(fs.existsSync(local(file)), false);
        assert.equal(zlib.gunzipSync(fs.readFileSync(local(file + '.gz'))).toString(), event);
    }
    assert.equal(fs.existsSync(local(sensorOpen)), true);
    assert.equal(fs.existsSync(local(stale)), false);
    const reader = load('42 Automation log.js', modules);
    const [page] = await reader.run({ topic: 'ui', payload: { action: 'day', day: '2026-11-24' } }, { now }).result;
    assert.equal(page.log.items.length, 1);
    assert.deepEqual(page.log.days, [{ day, count: 2 }, { day: '2026-11-24', count: 1 }]);

    const airWriter = await dayWriter('75 Append air quality', modules);
    const activeAir = `${logs}/air/${day}.csv`;
    await airWriter.tick();
    assert.equal(fs.existsSync(local(air)), false, 'maintenance runs even when the air monitor is idle');
    airWriter.run({ filename: activeAir, payload: sample }, { now });
    airWriter.run({ filename: air, payload: sample }, { now });
    await airWriter.close();
    assert.equal(airWriter.timers.size, 0);
    assert.deepEqual(airWriter.warnings, []);
    assert.equal(fs.readFileSync(local(activeAir), 'utf8'), sample);
    assert.equal(fs.existsSync(local(air)), false);
    assert.equal(zlib.gunzipSync(fs.readFileSync(local(air + '.gz'))).toString(), sample.repeat(2));
});

test('closed-day compression saves at least 30% on a synthetic day from each log', async t => {
    const fileDay = '2026-11-16';
    const at = now - 9 * 86400000;
    const csv = Array.from({ length: 1440 }, (_, minute) => {
        const clock = `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00`;
        return `${clock},${430 + minute % 160},${minute % 4},${minute % 7},${100 + minute % 40},${21 + minute % 9 / 10},${44 + minute % 5}\n`;
    }).join('');
    const rows = (count, entry) => Array.from({ length: count }, (_, i) => JSON.stringify(entry(i)) + '\n').join('');
    const files = {
        [`${logs}/air/${fileDay}.csv`]: csv,
        [`${logs}/automations/${fileDay}.jsonl`]: rows(270, i => ({
            t: at + i * 60000, kind: i % 2 ? 'step' : 'start', rule: 'dhw', run: 'run-' + Math.floor(i / 2), live: true,
            text: i % 2 ? 'Water temperature checked' : 'DHW controller started'
        })),
        [`${logs}/sensor-events/${fileDay}.jsonl`]: rows(158, i => ({
            t: at + i * 60000, id: 'test-motion-sensor', name: 'Motion Sensor',
            dps: { 101: i % 2 ? 'none' : 'pir', 102: 'high' }, source: 'local'
        }))
    };
    const { local, modules } = fixture(t, files);
    for (const name of ['74 Append automation log', '75 Append air quality']) {
        const writer = await dayWriter(name, modules);
        await writer.tick();
        assert.deepEqual(writer.warnings, []);
    }
    for (const [file, before] of Object.entries(files)) {
        const after = fs.readFileSync(local(file + '.gz'));
        const bytes = Buffer.byteLength(before);
        t.diagnostic(`${file.split('/').at(-2)}: ${bytes} -> ${after.length} bytes/day`);
        assert.equal(zlib.gunzipSync(after).toString(), before);
        assert.ok(after.length < bytes * 0.7);
    }
});

test('payback and month restore prefer CSV values over the same legacy hour', async t => {
    const csv = day + ' 09,1000,2000,300,1000\n';
    const legacy = day + ' 09:00 | Grid 3000Wh | AC 4000Wh | Sol 123Wh\n';
    const { modules } = fixture(t, { [`${logs}/energy-${day}.log`]: legacy, [`${logs}/energy-2026-11.csv`]: csv });
    const month = await load('68 Read month energy history.js', modules).run({ monthKey: '2026-11' }, { now }).result;
    assert.equal(month.payload, legacy + csv);
    const daily = load('17 Update daily summary.js').run(month, { now }).result[1].summary;
    assert.deepEqual(daily.hours, [{ hour: '09:00', gridWh: 1000, acWh: 2000, solarWh: 300 }]);
    const node = load('48 Payback model.js', modules);
    const [payback] = await node.run({ topic: 'tick' }, { now }).result;
    assert.equal(payback.payload.hoursCount, 1);
    assert.equal(payback.payload.gridKWh, 1);
    assert.equal(payback.payload.loadKWh, 2);
    for (let i = 0; i < 10; i++) {
        const tick = node.run({ topic: 'tick' }, { now });
        assert.deepEqual(tick.sent[0][0], payback);
        assert.deepEqual((await tick.result)[0], payback);
    }
    assert.equal(node.context.get('hours'), undefined, 'do not retain the parsed objects alongside the cache');
    assert.deepEqual(node.context.get('hourSeries'), [`${day} 09`, 1000, 2000, 300, 1000]);
    const [saved, , write] = node.run({ topic: 'ui', payload: {
        action: 'save', settings: { ...payback.payload.settings, energyPrice: 3 }
    } }, { now }).result;
    assert.equal(saved.payload.hoursCount, payback.payload.hoursCount);
    assert.equal(saved.payload.gridKWh, payback.payload.gridKWh);
    assert.equal(JSON.parse(write.payload).energyPrice, 3);
});
