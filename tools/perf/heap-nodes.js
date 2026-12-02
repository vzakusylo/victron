'use strict';

// node --expose-gc tools/perf/heap-nodes.js
const { serialize } = require('node:v8');
const { execFileSync } = require('node:child_process');
const { expand } = require('../includes');
const { loadNode, ROOT } = require('../../tests/harness');

if (!global.gc) throw new Error('Run with --expose-gc');
process.env.TZ = 'Europe/Oslo';
const DAY = 86400000;
const start = Date.parse('2026-11-22T00:00:00+01:00');
const ref = process.argv[2]; // Optional Git ref for the numbered node sources.
const kib = bytes => (bytes / 1024).toFixed(1);
function heap() {
    global.gc();
    global.gc();
    return process.memoryUsage().heapUsed;
}

async function profile(file, interval, input, modules, warmup) {
    const source = ref ? expand(execFileSync('git', ['show', `${ref}:${file}`], { encoding: 'utf8' }), ROOT) : undefined;
    const node = loadNode(file, source, undefined, modules);
    if (warmup) await warmup(node);
    const before = heap();
    for (let t = start; t < start + DAY; t += interval) {
        const call = node.run(input(t), { now: t });
        for (const { cb } of call.timers) cb();
        if (call.result instanceof Promise) await call.result;
    }
    await new Promise(resolve => setImmediate(resolve));
    const after = heap();
    console.log(`${file}: ${kib(after - before)} KiB heap growth after GC (24 h)`);
    const keys = [];
    for (const [scope, store] of [['context', node.context], ['flow', node.flow]]) {
        for (const key of Object.keys(store.data)) {
            const value = store.get(key);
            if (value === undefined) continue;
            const bytes = serialize(value).length;
            keys.push({ scope, store, key, bytes });
        }
    }
    keys.sort((a, b) => b.bytes - a.bytes);
    for (const { scope, store, key, bytes } of keys) {
        const retained = heap();
        store.set(key, undefined);
        console.log(`  ${scope}.${key}: ${kib(retained - heap())} KiB released; ${kib(bytes)} KiB serialized`);
    }
}

async function main() {
    // Key releases are marginal in the reported order. Shared references are
    // charged only to the last key that retains them; small GC deltas are noisy.
    await profile('01 Battery + Grid Controller.js', 2000, () => ({ topic: 'grid-control-tick' }), {}, node => {
        for (const [topic, payload] of [['battery-voltage', 53], ['battery-consumed-ah', -200], ['grid-power', 1200]]) {
            node.run({ topic, payload }, { now: start });
        }
    });
    const widgetInput = { topic: 'controller-trace', payload: { hourBudget: { usedWh: 240 } } };
    await profile('02 Build analytics tab model.js', 5000, () => widgetInput);
    await profile('14 Build dashboard hourly widgets.js', 5000, () => widgetInput);
    await profile('40 Heat pump automations.js', 5000, () => ({ topic: 'tick' }), {}, node => {
        const state = loadNode('34 Heat pump state.js', undefined, node.flow);
        const call = state.run({ topic: 'hp', payload: { data: { dps: {
            1: true, 2: 'mute', 5: 'heat', 15: 1, 101: 30, 102: 35, 108: 44, 112: 4, 115: 45, 116: 0
        } } } }, { now: start });
        for (const { cb } of call.timers) cb();
    });
    await profile('42 Automation log.js', 60000, t => ({
        topic: 'log', event: { t, kind: 'info', text: 'Synthetic dispatch observation' }
    }), {}, node => {
        node.context.set('loaded', '2026-11-22');
        node.context.set('days', Array.from({ length: 400 }, (_, i) => ({
            day: new Date(start - (i + 1) * DAY).toISOString().slice(0, 10), count: 10
        })));
    });
    await profile('46 Heat pump local sensors.js', 600000, t => ({
        topic: 'stdout',
        payload: `${'ignored line\n'.repeat(3500)}{"kind":"reading","t":${t}`
    }));
    await profile('48 Payback model.js', DAY, () => ({ topic: 'read', payload:
        '@@CSV\n' + Array.from({ length: 365 * 24 }, (_, i) =>
            `${new Date(start + i * 3600000).toISOString().slice(0, 13).replace('T', ' ')},1000,2000,300,1000`).join('\n')
    }));
    await profile('58 Record sensor temperatures.js', 120000, t => ({
        payload: { temperatureSensors: [{ key: 'room:Temperature', online: true, t, value: 21.4 }] }
    }), { fs: { openSync() { throw Object.assign(new Error('synthetic missing file'), { code: 'ENOENT' }); } } });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
