'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { advanceFreshness } = require('../lib/grid/freshness.cjs');
const { parseYaml } = require('../tools/test-gx/run-scenarios');
const winter = require('./fixtures/grid/winter-night.json');

const epoch = 'original-owner';
const ages = { grid_w: 10_000, batt_v: 30_000, pv_w: 60_000 };
const input = {
    'system./Ac/Grid/L1/Power': 'grid_w',
    'battery./Dc/0/Voltage': 'batt_v',
    'system./Dc/Pv/Power': 'pv_w'
};

function replay(key, value, start, end) {
    let frozen;
    let steady;
    let frames = 0;
    for (let now = start; now <= end; now += 5000) {
        const frame = { now, maxAgeMs: ages[key], epoch, value };
        assert.equal(advanceFreshness(undefined, frame).status, 'unknown', `no source stamp at ${now}`);
        steady = advanceFreshness(steady, { ...frame, acquisitionAt: now });
        assert.equal(steady.status, 'fresh',
            `identical payload with a new acquisition at ${now}`);
        frozen = advanceFreshness(frozen, { ...frame, acquisitionAt: now === start ? start : undefined });
        assert.equal(frozen.status,
            now - start < ages[key] ? 'fresh' : 'stale', `cached sample at ${now}`);
        frames++;
    }
    assert.equal(frames, Math.floor((end - start) / 5000) + 1);
    assert.equal(frozen?.status, 'stale', 'replay must end with expired acquisition evidence');
}

test('winter-night replay: healthy zero PV and frozen zero PV can have identical payloads', () => {
    const [first, second] = winter.samples;
    assert.equal(first.readings.pvW, 0);
    replay('pv_w', first.readings.pvW, 0, Date.parse(`${second.at}Z`) - Date.parse(`${first.at}Z`));
});

for (const file of ['grid-stale-inputs.yml', 'grid-edges-stale-ct.yml']) {
    const scenarios = parseYaml(fs.readFileSync(path.join(__dirname, '../tools/test-gx/scenarios', file), 'utf8'));
    for (const scenario of scenarios) {
        test(`freshness replay: ${scenario.name}`, () => {
            const freeze = scenario.steps.find(step => step.stale);
            const [[source, seconds]] = Object.entries(freeze.stale);
            const key = input[source];
            assert.ok(key);
            const readings = { ...scenario.initial.inputs };
            for (const step of scenario.steps) {
                if (step === freeze) break;
                Object.assign(readings, step.inputs);
            }
            assert.ok(Number.isFinite(readings[key]));
            assert.ok(ages[key] < seconds * 1000);
            // Fixture command freezes the path; only the test knows the last
            // acquisition time. The cached 5 s emissions themselves carry none.
            const start = Number.parseInt(freeze.when, 10) * 1000;
            replay(key, readings[key], start, start + seconds * 1000 - 5000);
        });
    }
}

test('disconnect and owner replacement invalidate cached evidence until a new acquisition', () => {
    const frame = { now: 1000, maxAgeMs: 1000, epoch };
    const fresh = advanceFreshness(undefined, { ...frame, acquisitionAt: 1000 });
    const stale = advanceFreshness(fresh, { ...frame, now: 2000 });
    assert.equal(stale.status, 'stale');
    assert.equal(advanceFreshness(fresh, { ...frame, epoch: 'replacement' }).status, 'unknown');

    const disconnected = advanceFreshness(fresh, { ...frame, now: 1100, connected: false, acquisitionAt: 1100 });
    assert.equal(disconnected.status, 'unavailable');
    const reconnect = { ...frame, now: 1200, connected: true };
    assert.equal(advanceFreshness(disconnected, { ...reconnect, acquisitionAt: 1150 }).status, 'unknown');
    assert.equal(advanceFreshness(disconnected, {
        ...reconnect, epoch: 'replacement', acquisitionAt: 1150
    }).status, 'fresh');
    const reconnected = advanceFreshness(disconnected, reconnect);
    assert.equal(reconnected.status, 'unknown', 'same owner, old sample still inside age limit');
    const delayed = advanceFreshness(reconnected, { ...reconnect, acquisitionAt: 1050 });
    assert.equal(delayed.status, 'unknown', 'delayed acquisition predates disconnect');
    const offline = advanceFreshness(delayed, { ...reconnect, now: 1300, acquisitionAt: 1150 });
    assert.equal(offline.status, 'unknown', 'acquisition during disconnect predates reconnect');
    assert.equal(advanceFreshness(offline, {
        ...reconnect, now: 1300, epoch: 'replacement', acquisitionAt: 1150
    }).status, 'fresh', 'the old epoch cutoff does not carry into a replacement');
    assert.equal(advanceFreshness(offline, { ...reconnect, now: 1300, acquisitionAt: 1400 }).status, 'unknown');
    for (const acquisitionAt of [1200, 1300]) {
        assert.equal(advanceFreshness(offline, { ...reconnect, now: 1300, acquisitionAt }).status, 'fresh');
    }
});
