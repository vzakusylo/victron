'use strict';

// Run with node --expose-gc tools/perf/bench-nodes.js for retained heap after GC.
const { performance } = require('node:perf_hooks');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { loadNode: loadSource, readSource, ROOT } = require('../../tests/harness');
const { needsAsyncPerf, wrapNode } = require('./wrap-node');

const instrument = process.argv.includes('--instrumented');
const perfProcess = { hrtime: process.hrtime };
function loadNode(file) {
    if (!instrument) return loadSource(file);
    const asyncPerf = needsAsyncPerf(readFileSync(join(ROOT, file), 'utf8'));
    return loadSource(file, wrapNode(readSource(file), file.replace(/^\d\d |\.js$/g, ''), asyncPerf),
        undefined, { __perfProcess: perfProcess, __perfV8: require('node:v8') });
}

process.env.TZ = 'Europe/Oslo';
const start = Date.parse('2026-11-22T23:00:00+01:00');
const hp = { topic: 'hp', payload: { data: { dps: {
    1: true, 2: 'mute', 5: 'heat', 15: 1, 101: 30, 102: 35, 108: 44, 112: 4, 115: 45, 116: 0
} } } };
const sample = [
    '@@HOST synthetic-gx', '@@MODEL Cerbo GX', '@@NCPU 2', '@@LOAD 0.6 0.5 0.4 1/10',
    '@@TEMP /synthetic/zone0 51500', '@@MEM MemTotal: 102400 kB', '@@MEM MemAvailable: 62400 kB',
    '@@DF device 1000 300 700 30% /data', '@@SAMPLE 1', '@@CPU cpu 100 0 0 900',
    '@@SAMPLE 2', '@@CPU cpu 120 0 0 980'
].join('\n');

const grid = loadNode('01 Battery + Grid Controller.js');
for (const [topic, payload] of [['battery-voltage', 53], ['battery-consumed-ah', -200], ['grid-power', 1200]]) {
    grid.run({ topic, payload }, { now: start });
}
const heat = loadNode('40 Heat pump automations.js');
const state = loadNode('34 Heat pump state.js');
const devices = loadNode('29 Build device status.js');
const widgets = loadNode('14 Build dashboard hourly widgets.js');
const widgetInput = { topic: 'controller-trace', payload: { hourBudget: { usedWh: 240 } } };

function measure(name, interval, tick, dashboardPorts = []) {
    for (let i = 0; i < 500; i++) tick(start + i * interval);
    global.gc?.();
    const heap = process.memoryUsage().heapUsed;
    let elapsed = 0;
    let bytes = 0;
    for (let i = 500; i < 1500; i++) {
        const before = performance.now();
        const { result, sent } = tick(start + i * interval);
        elapsed += performance.now() - before;
        for (const output of [result, ...sent]) {
            for (const port of dashboardPorts) {
                const messages = (Array.isArray(output) ? output : [output])[port];
                for (const msg of Array.isArray(messages) ? messages : [messages]) {
                    if (msg?.payload === undefined) continue;
                    bytes += Buffer.byteLength(typeof msg.payload === 'string' ? msg.payload : JSON.stringify(msg.payload));
                }
            }
        }
    }
    global.gc?.();
    console.log(`${name}\t${(elapsed / 1000).toFixed(4)}\t${((process.memoryUsage().heapUsed - heap) / 1024).toFixed(1)}\t${(bytes / 1000).toFixed(1)}`);
}

console.log(`Node ${process.version} (${instrument ? 'instrumented' : 'baseline'}) | node\tms/tick\theap delta KiB (${global.gc ? 'after GC' : 'GC uncontrolled'})\tdashboard payload bytes/tick`);
measure('01 grid control', 2000, now => grid.run({ topic: 'grid-control-tick' }, { now }), [9]);
measure('34 heat pump state', 5000, now => {
    const call = state.run(hp, { now });
    for (const { cb } of call.timers) cb();
    return call;
});
heat.flow.set('heatPump', state.flow.get('heatPump'));
measure('40 heat pump tick', 5000, now => {
    heat.flow.get('heatPump').hp.lastData = now;
    return heat.run({ topic: 'tick' }, { now });
}, [0]);
measure('29 device status sample result', 30000, now => devices.run({ topic: 'device-status-exec', payload: sample }, { now }), [0]);
measure('29 device status refresh', 30000, now => devices.run({ topic: 'refresh' }, { now }), [0]);
measure('14 hourly widgets', 5000, now => widgets.run(widgetInput, { now }), [0, 1, 2, 3]);
const analytics = loadNode('02 Build analytics tab model.js');
measure('02 analytics', 5000, now => analytics.run(widgetInput, { now }), [0, 1, 2, 3, 4, 5]);
const deviceModel = loadNode('50 Devices model.js');
const deviceRead = '@@DBUSJSON {"devices":[]}\n@@VISIBILITY\n{"hidden":[]}\n@@ROOM_EXCLUSIONS\n["hp","acc","plate"]';
measure('50 devices read result', 120000, now => deviceModel.run({ topic: 'read', payload: deviceRead }, { now }), [0]);
measure('50 devices refresh', 120000, now => deviceModel.run({ topic: 'refresh' }, { now }), [0]);
const temperatures = loadNode('57 Sensor history.js');
measure('57 temperature history request', 5000, now => temperatures.run({ topic: 'ui' }, { now }), [0]);
const historyRead = JSON.stringify({ day: '2026-11-22', sensors: [{ key: 'room', points: [[start, 21.4]] }] });
measure('57 temperature history result', 5000, now => temperatures.run({ topic: 'read', payload: historyRead }, { now }), [0]);

const noop = 'return msg;';
const nodeArgs = ['msg', 'env', '__perfProcess'];
const baseline = new Function(...nodeArgs, noop);
const wrapped = new Function(...nodeArgs, wrapNode(noop, 'wrapper benchmark'));
const benchmarkEnv = { get: () => undefined };
function perCall(handler) {
    const count = 100000;
    const begin = performance.now();
    for (let i = 0; i < count; i++) handler(hp, benchmarkEnv, perfProcess);
    return (performance.now() - begin) / count;
}
perCall(baseline);
perCall(wrapped);
const deltas = Array.from({ length: 5 }, () => perCall(wrapped) - perCall(baseline)).sort((a, b) => a - b);
console.log(`Wrapper-only median overhead: ${deltas[2].toFixed(5)} ms/call`);
