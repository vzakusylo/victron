const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { render } = require('../tools/h9-audit');
const { loadNode } = require('./harness');
const { decode } = require('../tools/heatpump-decode');
const { readHeatPump } = require('../tools/loads/learn-profiles');
const { report } = require('../tools/heatpump-idle-report');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

test('new direct dashboard reads require updating the checked-in H9 inventory', () => {
    const audit = fs.readFileSync(path.join(__dirname, '../docs/h9-history-audit.md'), 'utf8');
    assert.ok(audit.replace(/\r\n/g, '\n') === render(), 'Review new reads and regenerate the H9 audit');
    const exceptions = require('../tools/h9-audit-exceptions.json');
    for (const expression of ['msg?.payload.h9Unclassified', 'msg.payload\n  .h9Unclassified']) {
        assert.throws(() => render(exceptions, file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
            + (file.startsWith('35 ') ? `\n{{${expression}}}` : '')),
        /Unclassified read: 35 .*: payload\.h9Unclassified/);
    }
    for (const [expression, property] of [
        ["flow . get (\n 'h9Unclassified')", 'flow.h9Unclassified'],
        ["flow.get('a.b')", 'flow.a.b'],
        ["global.get(\n 'h9Unclassified')", 'global.h9Unclassified'],
        ['msg \n .payload\n .h9Unclassified', 'msg.payload.h9Unclassified']
    ]) {
        assert.throws(() => render(exceptions, file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
            + (file.startsWith('01 ') ? `\n${expression}` : '')),
        error => error.message.startsWith('Unclassified read: 01 ') && error.message.endsWith(`: ${property}`));
    }
});

test('master-shaped context defers enabling, and natural sections never carry absent values', () => {
    const now = +new Date(2026, 11, 15, 12);
    for (const [discovery, upgraded] of [[false, true], [true, true], [true, false]]) {
        const recorder = loadNode('36 Record heat pump data.js');
        recorder.flow.set('heatPump', { hp: { dps: { 1: true } }, meter: { dps: { 19: 500 } } });
        const first = recorder.run({}, { now }).result[0].payload;
        recorder.flow.set('heatPump', { hp: { dps: { 1: true } }, meter: { dps: { 19: '' } } });
        const blank = recorder.run({}, { now: now + 30000 }).result[0].payload;
        const { carried, ...master } = recorder.context.get('rec');
        assert.equal(master.last.m19, '');
        if (upgraded) recorder.context.set('rec', master);
        recorder.flow.set('heatPump', { hp: { dps: discovery ? { 1: true, 15: 0 } : { 1: true } } });
        recorder.global.set('featureFlags', { 'h9-history-gaps': { enabled: true } });
        const next = recorder.run({}, { now: now + 60000 }).result[0].payload;
        const samples = [...decode(first + blank + next)].filter(row => row.time);
        assert.equal(samples[1].values.m19, '500');
        assert.equal(samples[2].values.m19, discovery ? '' : '500');
        assert.equal(samples[2].cols.includes('dhw_blocked_at'), discovery);
        if (discovery) assert.equal(samples[2].values[15], '0');
        else {
            assert.doesNotMatch(recorder.run({}, { now: now + 90000 }).result[0].payload, /#hp1/);
            const hour = recorder.run({}, { now: now + 3600000 }).result[0].payload;
            assert.match(hour, /dhw_blocked_at/);
        }
    }
});

test('one mixed-schema hour preserves late and absent columns for history readers', async t => {
    const start = +new Date(2026, 11, 15, 12);
    const recorder = loadNode('36 Record heat pump data.js');
    const baseline = loadNode('36 Record heat pump data.js');
    const day = '2026-12-15';
    const record = (node, mixed) => [0, 30, 60, 90, 120, 150, 180, 210].map(second => {
        const now = start + second * 1000;
        const dps = { 101: 28, 102: 32, 103: 4, 108: 50, 115: 40, 116: 500, ...(second === 0 ? {} : { 15: 0 }) };
        const meter = second < 60 ? { dps: { 19: 500 }, reading: { powerW: 500 }, lastData: now } : undefined;
        node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: now, dps }, meter });
        node.global.set('featureFlags', { 'h9-history-gaps': { enabled: mixed && second >= 90 && second < 180 } });
        return node.run({}, { now }).result[0].payload;
    }).join('');
    const off = record(baseline, false);
    const mixed = record(recorder, true);
    // Complete hourly output captured from master (adb6acba).
    const header = '#hp1 2026-12-15 12 cols=t,st,101,102,103,108,115,116,m19,pw,motion_state,motion_report_ms,motion_at_ms,motion_source,shower_drop_c,idl,mk';
    assert.equal(off, [
        header,
        '0,CUUUUU,28,32,4,50,40,500,500,500,unknown,0,0,,unknown,0,node start',
        `${header},15`,
        '30,CUUUUU,28,32,4,50,40,500,500,500,unknown,0,0,,unknown,0,-,0',
        '60', '90', '120', '150', '180', '210', ''
    ].join('\n'));
    const headers = text => [...decode(text)].filter(row => !row.time).map(row => row.cols);
    const [initial, late, enabled, disabled] = headers(mixed);
    assert.ok(!initial.includes('15'));
    assert.equal(late.at(-1), '15');
    assert.deepEqual(enabled.slice(0, -5), late);
    assert.deepEqual(disabled, late);
    assert.equal(headers(off).length, 2);
    const legacy = text => [...decode(text)].filter(row => row.time)
        .map(row => Object.fromEntries(Object.entries(row.values).filter(([key]) => !key.startsWith('dhw_'))));
    assert.deepEqual(legacy(mixed), legacy(off));
    const hours = new Map([[`${day}-12`, 12 * 3600]]);
    assert.deepEqual(readHeatPump(mixed, hours), readHeatPump(off, hours));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h9-history-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, day));
    const file = path.join(dir, day, '12.csv');
    const logs = '/data/home/nodered/grid-control-logs';
    const energy = 'energy-2026-12.csv';
    fs.writeFileSync(path.join(dir, energy), `${day} 12,1000,2000,300,1000\n`);
    const payback = () => loadNode('48 Payback model.js', undefined, undefined, { fs: { promises: {
        readdir: (name, options) => {
            assert.equal(name, logs);
            return fs.promises.readdir(dir, options);
        },
        open: (name, flags) => {
            assert.ok(!name.includes('/heatpump/'), 'payback reads energy CSV, not heat pump history');
            return fs.promises.open(path.join(dir, path.basename(name)), flags);
        }
    } } }).run({ topic: 'tick' }, { now: start }).result;
    fs.writeFileSync(file, off);
    const expectedReport = report(dir, {});
    const expectedPayback = await payback();
    assert.equal(expectedPayback[0].payload.gridKWh, 1);
    fs.writeFileSync(file, mixed);
    assert.deepEqual(report(dir, {}), expectedReport);
    assert.deepEqual(await payback(), expectedPayback);
    const csv = execFileSync(process.execPath, [path.join(__dirname, '../tools/heatpump-decode.js'), file], { encoding: 'utf8' });
    let columns;
    const csvLegacy = [];
    for (const line of csv.trimEnd().split('\n')) {
        const [time, ...cells] = line.split(',');
        if (time === 'time') columns = cells;
        else csvLegacy.push(cells.filter((_, i) => !columns[i].startsWith('dhw_')));
    }
    assert.deepEqual(csvLegacy, [...decode(off)].filter(row => row.time).map(row => row.cells));
    const history = text => loadNode('38 Build heat pump history.js')
        .run({ topic: 'day', day, payload: `#day ${day}\n${text}` }, { now: start }).result;
    assert.deepEqual(await history(mixed), await history(off));
});

test('H9 recorder OFF preserves master keyframe and delta; ON records and clears status', () => {
    const recorder = loadNode('36 Record heat pump data.js');
    const now = +new Date(2026, 11, 15, 12);
    recorder.flow.set('heatPump', { hp: { dps: { 1: true } } });
    recorder.flow.set('dhwView', {
        at: now,
        blocked: { at: now, why: 'Er03' },
        restore: { valve: 'confirmed', curve: 'pending', dp2: 'failed' }
    });
    const write = offset => recorder.run({}, { now: now + offset }).result[0].payload;
    const baseline = '#hp1 2026-12-15 12 cols=t,st,1,motion_state,motion_report_ms,motion_at_ms,motion_source,shower_drop_c,idl,mk';
    assert.equal(write(0), `${baseline}\n0,UUUUUU,1,unknown,0,0,,unknown,0,node start\n`);
    assert.equal(write(30000), '30,,,,,,,,,-\n');
    recorder.global.set('featureFlags', { 'h9-history-gaps': { enabled: true } });
    assert.match(write(60000), /,dhw_blocked_at,dhw_blocked_why,dhw_restore_valve,dhw_restore_curve,dhw_restore_dp2\n.*Er03,confirmed,pending,failed\n$/);
    assert.match(write(150000), /,-,-,-,-,-\n$/);
    recorder.global.set('featureFlags', { 'h9-history-gaps': { enabled: false } });
    assert.equal(write(180000), `${baseline}\n180,UUUUUU,1,unknown,0,0,,unknown,0,-\n`);
});
