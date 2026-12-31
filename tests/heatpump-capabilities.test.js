'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { analyzeText } = require('../tools/heatpump-capabilities');

const HEADER = '#hp1 2026-12-31 12 cols=t,st,1,5,15,112,115,116,125,132,v1,b1';
const values = (over = {}) => ({ st: 'CCC', '1': '1', '5': 'heat', '15': '0', '112': '3', '115': '40', '116': '500', '125': '36', '132': '1', v1: '0', b1: '0', ...over });
const row = (sec, over) => [sec, ...['st', '1', '5', '15', '112', '115', '116', '125', '132', 'v1', 'b1'].map(key => values(over)[key])].join(',');
const series = (from, to, step = 30, over = {}) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => row(from + i * step, over));
const hp1 = rows => HEADER + '\n' + rows.join('\n') + '\n';
const flatColumns = ['st', '1', '2', '5', '15', '101', '102', '103', '104', '108', '112', '115', '116', '125', '132', '133', '134', 'v1', 'b1'];
const flatRowAt = (at, over = {}) => {
    const data = values({ '2': 'smart', '101': '30', '102': '36', '103': '0', '104': '50', '108': '45', '133': '22', '134': '6', ...over });
    return [at, ...flatColumns.map(key => data[key] ?? '')].join(',');
};
const flatRow = (sec, over = {}) => flatRowAt(new Date(Date.UTC(2026, 11, 31, 12, 0, sec)).toISOString().replace('T', ' ').slice(0, 19), over);
const flatSeries = (from, to, step = 30, over = {}) => Array.from({ length: Math.floor((to - from) / step) + 1 }, (_, i) => flatRow(from + i * step, over));
const flat = rows => rows.join('\n') + '\n';

test('settings readbacks count observed DP125/P22 changes and separate heating from DHW ranges', () => {
    const rows = series(0, 900);
    rows.push(row(930, { '125': '37', '132': '0', '112': '4', '115': '60', v1: '1' }));
    rows.push(row(960, { '125': '35', '132': '1', '112': '5', '115': '70', v1: '1' }));
    rows.push(row(990, { '112': '2', '115': '35', v1: '0' }));
    const result = analyzeText(hp1(rows));

    assert.deepEqual(result.settings.dp125C, { min: 35, max: 37, changes: 3 });
    assert.deepEqual(result.settings.p22, { on: 3, off: 1, changes: 2 });
    assert.deepEqual(result.running.dhw, { samples: 2, p22OffSamples: 1, currentA: { min: 4, max: 5 }, frequencyHz: { min: 60, max: 70 } });
    assert.deepEqual(result.running.heating, { samples: 2, p22OffSamples: 0, currentA: { min: 2, max: 3 }, frequencyHz: { min: 35, max: 40 } });
    assert.match(result.interpretation, /not proof of command response/);
});

test('stale device state excludes the sample rather than reusing cached telemetry', () => {
    const rows = [...series(0, 870), row(900, { st: 'SCC' }), ...series(930, 1830)];
    const result = analyzeText(hp1(rows));
    assert.equal(result.exclusions.stale_hp, 1);
    assert.equal(result.exclusions.unknown_context, 60);
    assert.equal(result.running.heating.samples, 1);
});

test('a recorder gap starts a fresh 15-minute unknown-context guard and prevents transitions across it', () => {
    const rows = [...series(0, 900), row(1200, { '125': '38' }), ...series(1230, 2100, 30, { '125': '38' })];
    const result = analyzeText(hp1(rows));
    assert.equal(result.gapsOver90s, 1);
    assert.equal(result.exclusions.unknown_context, 60);
    assert.equal(result.settings.dp125C.changes, 0);
    assert.equal(result.running.heating.samples, 2);
});

test('defrost and its full 15-minute recovery are excluded from running ranges', () => {
    const rows = [...series(0, 900), row(930, { '115': '40', '116': '0' }), ...series(960, 1830)];
    const result = analyzeText(hp1(rows));
    assert.equal(result.exclusions.defrost, 1);
    assert.equal(result.exclusions.defrost_recovery, 29);
    assert.equal(result.running.heating.samples, 2);
});

test('faults and a stopped compressor fail closed', () => {
    const rows = [...series(0, 900), row(930, { '15': '1' }), ...series(960, 1830), row(1860, { '115': '0' })];
    const result = analyzeText(hp1(rows));
    assert.equal(result.exclusions.fault, 1);
    assert.equal(result.exclusions.unknown_context, 60);
    assert.equal(result.exclusions.compressor_stopped, 1);
    assert.equal(result.running.heating.samples, 1);
});

test('power-off and cooling-mode samples are not counted as running heating', () => {
    const rows = [...series(0, 900), row(930, { '1': '0' }), row(960, { '5': 'cool' })];
    const result = analyzeText(hp1(rows));
    assert.equal(result.exclusions.power_off, 1);
    assert.equal(result.exclusions.non_heat_mode, 1);
    assert.equal(result.running.heating.samples, 1);
});

test('missing required readbacks fail closed on hp1 keyframes', () => {
    const missingCurrent = HEADER + '\n0,CCC,1,heat,0,,40,500,36,1,0,0\n';
    const result = analyzeText(missingCurrent);
    assert.equal(result.exclusions.missing_values, 1);
    assert.equal(result.running.heating.samples, 0);
});

test('stale, missing, invalid, and fault rows each restart the trustworthy-data guard', () => {
    const cases = [
        ['stale_hp', { st: 'SCC' }],
        ['missing_values', { '112': '' }],
        ['invalid_values', { '132': '2' }],
        ['fault', { '15': '1' }]
    ];
    for (const [reason, bad] of cases) {
        const rows = [...flatSeries(0, 900), flatRow(930, bad), ...flatSeries(1020, 1920)];
        const result = analyzeText(flat(rows));
        assert.equal(result.exclusions[reason], 1, reason);
        assert.equal(result.exclusions.unknown_context, 60, reason);
        assert.equal(result.running.heating.samples, 2, reason);
    }
});

test('naive timestamps are deterministic across a local daylight-saving jump', () => {
    const rows = [flatRowAt('2026-03-29 01:59:30'), flatRowAt('2026-03-29 03:00:00')];
    const result = analyzeText(flat(rows));
    assert.equal(result.gapsOver90s, 1);
    assert.equal(result.exclusions.unknown_context, 2);
});

test('numeric readbacks require finite decimal syntax, integer fault bits, and a DP125 in 15..55', () => {
    const underflow = '0.' + '0'.repeat(400) + '1';
    for (const [key, value] of [
        ['125', '0xFF'], ['15', '1e-999'], ['125', underflow], ['125', '14'], ['125', '56'], ['132', '2'],
        ['125', '55.000000000000001'], ['132', '1.00000000000000001'], ['115', '30.000000000000001'], ['115', '10000000.0000000001'], ['15', '0.5'], ['15', '9007199254740992']
    ]) {
        const result = analyzeText(flat([flatRow(0, { [key]: value })]));
        assert.equal(result.exclusions.invalid_values, 1, `${key}=${value.slice(0, 16)}`);
        assert.equal(result.settings.samples, 0);
    }
    for (const dp125 of ['15', '55']) {
        const result = analyzeText(flat([...flatSeries(0, 870), flatRow(900, { '125': dp125 })]));
        assert.equal(result.exclusions.invalid_values, 0, `DP125=${dp125}`);
        assert.equal(result.settings.samples, 1);
    }
});

test('malformed records are rejected rather than silently decoded as evidence', () => {
    assert.throws(() => analyzeText('2026-12-31 12:00:00,CCC,0'), /malformed CSV row/);
    assert.throws(() => analyzeText('#hp1 bad header\n'), /malformed or empty hp1/);
    assert.throws(() => analyzeText(flat([flatRow(0)]).replace('2026-12-31', '2026-02-30')), /invalid timestamp/);
    assert.throws(() => analyzeText(hp1([row(0)]).replace('2026-12-31', '2026-02-30')), /malformed or empty hp1/);
    for (const data of [
        '#hp1 2026-12-31 12 cols=st,t\n0,CCC\n',
        '#hp1 2026-12-31 12 cols=t,st,st\n0,CCC,C\n',
        '#hp1 2026-12-31 12 cols=t,st\n0,CCC,1,extra\n'
    ]) assert.throws(() => analyzeText(data), /malformed or empty hp1/);
});

test('CLI reads one local gzip file and emits aggregate JSON only', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hp-capabilities-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'synthetic.csv.gz');
    fs.writeFileSync(file, zlib.gzipSync(hp1(series(0, 900))));
    const cli = path.join(__dirname, '..', 'tools', 'heatpump-capabilities.js');
    const run = spawnSync(process.execPath, [cli, file], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const output = JSON.parse(run.stdout);
    assert.equal(output.running.heating.samples, 1);
    assert.doesNotMatch(run.stdout, /2026-12-31|500/);
});

test('replayed sections cannot inflate evidence and a new section needs its own context', () => {
    const first = hp1(series(0, 900));
    assert.throws(() => analyzeText(first.repeat(2)), /chronological/);
    const result = analyzeText(first + hp1(series(930, 1800)));
    assert.equal(result.running.heating.samples, 1);
});
