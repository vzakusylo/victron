'use strict';

// Usage: node tools/perf/bench-gx-cpu.js <baseline-ref> [--controllers-only] (after flows.js sync).
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { loadNode, ROOT } = require('../../tests/harness');
const current = require('../../flows.json');

const ref = process.argv[2];
const mode = process.argv[3];
if (!ref || (mode !== undefined && mode !== '--controllers-only') || process.argv.length > 4) {
    throw new Error('Usage: bench-gx-cpu.js <baseline-ref> [--controllers-only]');
}
const baseline = JSON.parse(execFileSync('git', ['show', `${ref}:flows.json`], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
}));
process.env.TZ = 'Europe/Oslo';
const start = Date.parse('2026-12-04T18:57:00+01:00');
const options = now => ({ now, env: { PERF_NODES_ENABLED: 'false' } });
const history = Buffer.from(JSON.stringify({ deploys: Array.from({ length: 10 }, (_, id) => ({
    id, version: 'synthetic', samples: Array.from({ length: 13 }, () => ({
        at: start, status: 'OK', checks: Array.from({ length: 12 }, (_, i) => ({
            id: `check-${i}`, name: `Synthetic check ${i}`, level: 'OK', detail: 'within the expected range'
        }))
    }))
})) }));
const readFile = () => history.toString('utf8');
const disk = { lstatSync: () => undefined, statSync: () => ({ mtimeMs: 1, size: history.length, ino: 1 }), readFileSync: readFile };

function from(flows, name, modules = {}) {
    const node = flows.find(node => node.name === name && node.type === 'function');
    if (!node) throw new Error(`Missing function: ${name}`);
    return loadNode(name, node.func, undefined, { __perfProcess: {}, ...modules });
}

function grid(flows) {
    const node = from(flows, 'Battery + Grid Controller');
    const run = (topic, payload, now) => node.run({ topic, payload }, options(now));
    for (const [topic, payload] of [['battery-voltage', 53], ['battery-consumed-ah', -105], ['grid-power', 4600], ['ac-load-power', 3600]]) {
        run(topic, payload, start);
    }
    run('grid-control-tick', undefined, start);
    return run;
}

function heat(flows, showerForce = false) {
    const node = from(flows, 'Heat pump automations');
    const device = { state: 'CONNECTED', dps: {
        1: true, 2: 'mute', 15: 0, 101: 30, 102: 35, 103: -5, 108: 44, 112: 4, 115: 45, 116: 590,
        125: 36, 132: '1', 133: 38, 134: 12
    } };
    node.flow.set('heatPump', { hp: device, valve: { state: 'CONNECTED', dps: { 1: false } },
        bypass: { state: 'CONNECTED', dps: { 1: false } } });
    node.context.set('settings', { master: false, modes: {}, dhw: { showerForce },
        showerHistory: Array.from({ length: 32 }, (_, i) => {
            const at = start - (1 + Math.floor(i / 2)) * 86400000 + (i % 2) * 600000;
            return { at, motionAt: at - 60000, cancelled: false, dropC: 3 };
        }) });
    return i => {
        const now = start + i * 10000;
        device.lastData = now;
        return node.run({ topic: 'tick' }, options(now));
    };
}

function analytics(flows) {
    const node = from(flows, 'Build analytics tab model');
    node.flow.set('dailySummary', { dateKey: '2026-12-04', hours: [{ hour: '17:00', acWh: 600, solarWh: 100 }] });
    const run = (msg, i) => node.run(msg, options(start + i * 5000)).result;
    const tick = i => run({ topic: 'controller-trace', payload: { window: 'DAY' } }, i);
    return { run, tick };
}

function health(flows) {
    const node = from(flows, 'Read deploy health', { fs: disk });
    return i => node.run({ topic: 'health', ...(flows === baseline ? { payload: readFile() } : {}) }, options(start + i * 30000)).result;
}

function measure(make) {
    const run = make();
    for (let i = 0; i < 500; i++) run(i);
    const before = performance.now();
    for (let i = 500; i < 2500; i++) run(i);
    return (performance.now() - before) / 2000;
}
function compare(label, make) {
    const durations = [[], []];
    for (let pass = 0; pass < 5; pass++) {
        for (const i of [pass % 2, 1 - pass % 2]) {
            durations[i].push(measure(() => make([baseline, current][i])));
        }
    }
    const [before, after] = durations.map(times => times.sort((a, b) => a - b)[2]);
    console.log(`| ${label} | ${before.toFixed(4)} | ${after.toFixed(4)} |`);
}

const gridPair = [grid(baseline), grid(current)];
for (const [i, [topic, payload]] of [
    ['grid-power', 4600], ['ac-load-power', 3600], ['grid-control-tick'],
    ['grid-power', 6700], ['grid-power', 6700], ['grid-control-tick']
].entries()) {
    const [before, after] = gridPair.map(run => run(topic, payload, start + i * 1000));
    assert.deepEqual(after, before);
}
for (const showerForce of [false, true]) {
    const heatPair = [heat(baseline, showerForce), heat(current, showerForce)];
    for (let i = 0; i < 30; i++) assert.deepEqual(heatPair[0](i), heatPair[1](i));
}
if (!mode) {
    const [oldAnalytics, newAnalytics] = [analytics(baseline), analytics(current)];
    assert.equal(newAnalytics.tick(0), null);
    assert.deepEqual(newAnalytics.run({ name: 'Analytics', socketid: 'test-viewer', payload: 'change' }, 0), oldAnalytics.tick(0));
    for (const i of [0, 1]) assert.deepEqual(health(baseline)(i), health(current)(i));
}

console.log(`Baseline ${ref}; Node ${process.version}; median of five synthetic runs (ms/call).`);
console.log('| Node / workload | Before | After |\n| --- | ---: | ---: |');
compare('01 repeated grid telemetry', flows => {
    const run = grid(flows);
    return i => run('grid-power', 4600, start + i * 100);
});
compare('01 scheduled grid decisions (2 s cadence)', flows => {
    const run = grid(flows);
    return i => run('grid-control-tick', undefined, start + i * 2000);
});
compare('40 heat-pump tick with 32 observations (shower force off)', heat);
if (!mode) {
    compare('66 unchanged deploy-health history', health);
    compare('02 analytics, no viewer', flows => analytics(flows).tick);
} else {
    compare('40 heat-pump tick with 32 observations (shower force on)', flows => heat(flows, true));
}
