const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { readGrid, readGridDirectory, readHeatPump, subtractHeatPump, fillShortGaps, removeBase, detectEvents, cluster, label } =
    require('../tools/loads/learn-profiles');
const { household } = require('./fixtures/loads/generate');
const kettleFixture = require('./fixtures/loads/kettle.json');
const { readCapture, sampleEdges, auditEdges, profile } = require('../tools/loads/learn-kitchen');

const hour = '2026-12-05-20+1';
const start = Date.parse('2026-12-05T19:00:00Z') / 1000;

test('replays mixed Grid Live archives without counting an interrupted rotation twice', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grid-replay-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const csv = load => `second,gridW,loadW\n0,5000,${load}\n`;
    fs.writeFileSync(path.join(dir, `${hour}.csv`), csv(6000));
    fs.writeFileSync(path.join(dir, `${hour}.csv.gz`), gzipSync(csv(9999)));
    fs.writeFileSync(path.join(dir, '2026-12-05-21+1.csv.gz'), gzipSync(csv(7000)));
    fs.writeFileSync(path.join(dir, '2026-12-05-22+1.csv.gz.tmp'), 'interrupted');
    const expected = [...readGrid(csv(6000), hour), ...readGrid(csv(7000), '2026-12-05-21+1')];
    assert.deepEqual(readGridDirectory(dir, new Map()), expected);
});

function grid(length, watts) {
    return readGrid('second,gridW,loadW\n' + Array.from({ length }, (_, i) => `${i},0,${watts(i)}`).join('\n'), hour);
}

test('aligns Oslo recordings and carries forward sparse heat-pump power only while samples are fresh', () => {
    const heat = readHeatPump('#hp1 2026-12-05 20 cols=t,st,pw\n0,C,800\n30,,\n60,,1200',
        new Map([[hour.slice(0, 13), start]]));
    assert.deepEqual(heat, [
        { second: start, watts: 800 }, { second: start + 30, watts: 800 }, { second: start + 60, watts: 1200 }
    ]);
    const corrected = subtractHeatPump(grid(155, i => i < 60 ? 1200 : 1600), heat);
    assert.equal(corrected[59].watts, 400);
    assert.equal(corrected[60].watts, 400);
    assert.equal(corrected[151].watts, null);
});

test('decodes older heat-pump logs and excludes the apparent step pair from delayed heat-pump readings', () => {
    const encoded = watts => {
        const phase = Buffer.alloc(8);
        phase.writeUIntBE(watts, 5, 3);
        return phase.toString('base64');
    };
    const heat = readHeatPump(`#hp1 2026-12-05 20 cols=t,m6\n0,${encoded(0)}\n30,\n60,${encoded(1400)}\n90,`,
        new Map([[hour.slice(0, 13), start]]));
    assert.deepEqual(heat.map(s => s.watts), [0, 0, 1400, 1400]);
    const corrected = subtractHeatPump(grid(100, i => i < 40 ? 400 : 1800), heat);
    assert.equal(corrected[50].watts, 1800);
    assert.equal(corrected[60].watts, 400);
    assert.deepEqual(detectEvents(removeBase(corrected)), []);
});

test('rolling tenth percentile discards bursts and resets after a recording gap', () => {
    const samples = grid(11, i => i < 2 ? 400 : 2000).filter(s => s.second !== start + 9);
    const result = removeBase(samples, 5);
    assert.deepEqual(result.map(s => s.base), [400, 400, 400, 400, 400, 400, 2000, 2000, 2000, 2000]);
});

test('matches a completed rise and fall but rejects unclosed and gapped events', () => {
    const samples = grid(450, i => 400 + ((i >= 20 && i < 200) || i >= 400 ? 2100 : 0));
    const events = detectEvents(removeBase(samples));
    assert.equal(events.length, 1);
    assert.equal(events[0].start, start + 20);
    assert.equal(events[0].trace.length, 180);
    assert.deepEqual(events[0].trace, Array(180).fill(2100));
    assert.equal(detectEvents(removeBase(samples.filter(s => s.second !== start + 100))).length, 0);
});

test('ignores a rise that never exceeds 600 W within three seconds', () => {
    const samples = grid(60, i => i < 25 ? 400 + Math.max(0, i - 20) * 200 : i < 45 ? 1400 : 400);
    assert.deepEqual(detectEvents(removeBase(samples)), []);
});

test('retains a steady event after it fills the entire rolling baseline window', () => {
    const samples = grid(1500, i => i >= 40 && i < 1440 ? 2400 : 400)
        .filter(s => s.second !== start + 800);
    const [event] = detectEvents(removeBase(fillShortGaps(samples)));
    assert.equal(event.trace.length, 1400);
    assert.equal(event.trace[1000], 2000);
    assert.equal(cluster([event])[0].name, 'boiler');
});

test('does not interpolate a missing step edge or a longer dropout', () => {
    const samples = grid(7, i => i < 2 ? 400 : 1400).filter(s => [0, 2, 6].includes(s.second - start));
    assert.deepEqual(fillShortGaps(samples), samples);
});

test('does not label an irregular trace as a boiler even when its median watts and duration match', () => {
    const samples = grid(1500, i => {
        if (i < 40 || i >= 1440) return 400;
        if (i >= 400 && i < 800) return 1500;
        return 2400;
    });
    const events = detectEvents(removeBase(samples));
    assert.ok(events.length > 0);
    assert.equal(cluster(events).some(group => group.name === 'boiler'), false);
});

test('clusters thermostat pulses without crossing gaps, and preserves on/off seconds', () => {
    const samples = grid(205, i => 400 + (i >= 20 && i < 170 && (i - 20) % 60 < 30 ? 1500 : 0));
    const [hob] = cluster(detectEvents(removeBase(samples)));
    assert.equal(hob.name, 'hob');
    assert.deepEqual(hob.profile.trace.slice(25, 35), [1500, 1500, 1500, 1500, 1500, 0, 0, 0, 0, 0]);
    const gapped = samples.filter(s => s.second !== start + 68);
    assert.equal(cluster(detectEvents(removeBase(gapped))).some(g => g.name === 'hob'), false);
});

test('builds a measured fixture from median-aligned events and leaves ambiguous pulses unknown', () => {
    const event = (watts, duration) => ({ watts, trace: Array(duration).fill(watts), shape: 'steady', hours: [hour] });
    const [kettle, ambiguous] = cluster([event(2000, 160), event(2100, 180), event(2000, 800)]);
    assert.equal(kettle.name, 'kettle');
    assert.deepEqual(kettle.profile, {
        source: 'measured', watts: 2050, measuredWatts: 2050, duration: 170, shape: 'steady',
        trace: Array(170).fill(2050), minWatts: 2000, maxWatts: 2100, minDuration: 160,
        maxDuration: 180, count: 2, sourceHours: [hour]
    });
    assert.equal(ambiguous.name, 'unknown-1');
    assert.equal(label({ watts: 2300, duration: 12000, shape: 'steady' }), 'ev');
});

test('household replay uses measured one-second variations with power and duration overrides', () => {
    const baseline = household([]);
    const measured = household([['kettle', 7]]);
    const scaled = household([['kettle', 7, { watts: 2 * kettleFixture.watts, duration: 2 }]]);
    const expected = i => kettleFixture.trace[i] * kettleFixture.watts / kettleFixture.measuredWatts;
    assert.ok(Math.abs(measured[7] - baseline[7] - expected(0)) < 1e-9);
    assert.ok(Math.abs(measured[8] - baseline[8] - expected(1)) < 1e-9);
    assert.ok(Math.abs(scaled[7] - baseline[7] - 2 * expected(0)) < 1e-9);
    assert.ok(kettleFixture.trace.length < kettleFixture.duration);
    assert.ok(Math.abs(measured[7 + kettleFixture.trace.length] - baseline[7 + kettleFixture.trace.length] -
        expected(0)) < 1e-9);
    assert.equal(scaled[9], baseline[9]);
    assert.equal(measured[7 + kettleFixture.duration], baseline[7 + kettleFixture.duration]);
});

test('labelled replay holds each sample and does not credit an edge to two labels', () => {
    const samples = readCapture('utc,gridW,loadW\n00:00:01,0,400\n00:00:05,0,1600\n00:00:09,0,1560\n00:00:13,0,400');
    const measured = profile(samples, 5, 13, 400, 1200);
    assert.equal(measured.source, 'measured-labelled');
    assert.deepEqual(measured.trace, [1200, 1200, 1200, 1200, 1160, 1160, 1160, 1160]);
    const labels = [{ name: 'kettle', second: 5, sign: 1 }, { name: 'coffee', second: 9, sign: 1 },
        { name: 'off', second: 13, sign: -1 }];
    assert.deepEqual(auditEdges(sampleEdges(samples), labels).map(item => item.hit), [true, false, true]);
    assert.deepEqual(detectEvents(removeBase(samples)), []);
});

test('microwave max replay uses its labelled isolated segment and coffee uses its own trace', () => {
    const microwave = require('./fixtures/loads/microwave.json');
    const coffee = require('./fixtures/loads/coffee.json');
    const baseline = household([]);
    const trace = household([['microwave', 0, { variant: 'max' }], ['coffee', 20]]);
    const max = microwave.measured.alternate.max;
    assert.equal(trace[0] - baseline[0], max.trace[0]);
    assert.equal(trace[max.duration], baseline[max.duration]);
    assert.ok(Math.abs(trace[20] - baseline[20] - coffee.trace[0] * coffee.watts / coffee.measuredWatts) < 1e-9);
});
