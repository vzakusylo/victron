'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'grid', 'usage-monitor.js'), 'utf8');
const create = new Function(`${source}\nreturn createGridUsageMonitor;`)();

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-usage-'));
    t.after(() => fs.rmSync(dir, { recursive: true }));
    const warnings = [];
    t.after(() => assert.deepEqual(warnings, []));
    const monitor = () => create(fs, dir, text => warnings.push(text));
    const read = day => JSON.parse(fs.readFileSync(path.join(dir, `${day}.json`), 'utf8'));
    const sample = async (instance, ts, watts = 3600) => {
        const result = instance.sample(Date.parse(ts), watts, 1000, 0.5, 1);
        if (result) await result.written;
        return result?.view;
    };
    return { dir, monitor, read, sample };
}

test('Oslo repeated DST hours are distinct; spring skips the missing local hour', async t => {
    const f = fixture(t);
    for (const [day, before, after] of [
        ['2026-10-25', '2026-10-25T00:59:59Z', '2026-10-25T01:00:01Z'],
        ['2027-03-28', '2027-03-28T00:59:59Z', '2027-03-28T01:00:01Z']
    ]) {
        const m = f.monitor();
        await f.sample(m, before);
        const view = await f.sample(m, after);
        const rows = f.read(day).hours;
        assert.equal(rows.length, 2);
        assert.equal(rows[1].start - rows[0].start, 3600000);
        assert.deepEqual(rows.map(row => row.importKWh), [0.001, 0.001]);
        assert.equal(view.overAllowanceHours, 2);
        assert.equal(view.maxOverWh, 0.5);
        assert.equal(view.minutesAboveSetpoint, 2000 / 60000);
    }
});

test('Oslo month boundary closes the prior day and resets monthly peaks', async t => {
    const f = fixture(t);
    const m = f.monitor();
    await f.sample(m, '2026-11-30T22:59:59Z');
    const view = await f.sample(m, '2026-11-30T23:00:01Z');
    assert.equal(f.read('2026-11-30').summary.month, '2026-11');
    assert.equal(f.read('2026-11-30').hours[0].wh, 1);
    assert.equal(f.read('2026-12-01').hours[0].wh, 1);
    assert.equal(view.month, '2026-12');
    assert.equal(view.overAllowanceHours, 1);
    assert.deepEqual(view.topHours, [{ start: Date.parse('2026-11-30T23:00:00Z'), billedKWh: 0.001 }]);
});

test('restart restores mid-hour totals without counting downtime and rotates only old daily files', async t => {
    const f = fixture(t);
    for (const file of ['2026-08-01.json', '2026-08-01.txt']) fs.writeFileSync(path.join(f.dir, file), '{}');
    const before = f.monitor();
    await f.sample(before, '2026-12-04T10:00:00Z');
    await f.sample(before, '2026-12-04T10:00:29Z');
    await f.sample(before, '2026-12-04T10:00:30Z');
    assert.equal(f.read('2026-12-04').hours[0].wh, 1);
    const after = f.monitor();
    const restored = await f.sample(after, '2026-12-04T10:20:00Z');
    assert.equal(restored.importKWh, 0.001);
    await f.sample(after, '2026-12-04T10:20:29Z');
    await f.sample(after, '2026-12-04T10:20:30Z');
    assert.equal(f.read('2026-12-04').hours[0].wh, 2);
    assert.equal(fs.existsSync(path.join(f.dir, '2026-08-01.json')), false);
    assert.equal(fs.existsSync(path.join(f.dir, '2026-08-01.txt')), true);
});

test('monthly tariff ranking uses the top billed hour from each of three different days', async t => {
    const f = fixture(t);
    for (const [day, peaks] of [[1, [8000, 9000]], [2, [6000]], [3, [5000]], [4, [4000]]]) {
        const key = `2026-12-0${day}`;
        const hours = peaks.map((billedWh, i) => ({
            start: Date.parse(`${key}T0${i}:00:00Z`), wh: billedWh, billedWh, overWh: 0, aboveMs: 0
        }));
        fs.writeFileSync(path.join(f.dir, `${key}.json`), JSON.stringify({ day: key, hours }));
    }
    const view = await f.sample(f.monitor(), '2026-12-05T10:00:00Z');
    assert.deepEqual(view.topHours.map(hour => hour.billedKWh), [9, 6, 5]);
});
