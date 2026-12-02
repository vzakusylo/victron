'use strict';

// Run with node --expose-gc tools/perf/bench-nodes.js for retained heap after GC.
const { performance } = require('node:perf_hooks');
const { loadNode, loadHeatPumpState } = require('../../tests/harness');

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
const state = loadHeatPumpState();
const devices = loadNode('29 Build device status.js');
const widgets = loadNode('14 Build dashboard hourly widgets.js');
const widgetInput = { topic: 'controller-trace', payload: { hourBudget: { usedWh: 240 } } };

function measure(name, interval, tick) {
    for (let i = 0; i < 500; i++) tick(start + i * interval);
    global.gc?.();
    const heap = process.memoryUsage().heapUsed;
    const before = performance.now();
    for (let i = 500; i < 1500; i++) {
        if (!tick(start + i * interval).result) throw new Error(`${name}: no output on tick ${i}`);
    }
    const elapsed = performance.now() - before;
    global.gc?.();
    console.log(`${name}\t${(elapsed / 1000).toFixed(4)}\t${((process.memoryUsage().heapUsed - heap) / 1024).toFixed(1)}`);
}

console.log(`Node ${process.version} | node\tms/tick\theap delta KiB (${global.gc ? 'after GC' : 'GC uncontrolled'})`);
measure('01 grid control', 2000, now => grid.run({ topic: 'grid-control-tick' }, { now }));
measure('34 heat pump state', 5000, now => state.run(hp, { now }));
heat.flow.set('heatPump', state.flow.get('heatPump'));
measure('40 heat pump tick', 5000, now => {
    heat.flow.get('heatPump').hp.lastData = now;
    return heat.run({ topic: 'tick' }, { now });
});
measure('29 device status', 30000, now => devices.run({ topic: 'device-status-exec', payload: sample }, { now }));
measure('14 hourly widgets', 5000, now => widgets.run(widgetInput, { now }));
