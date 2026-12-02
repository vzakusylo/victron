'use strict';
// The checks made on the GX after the d#180 deploy of 14 Nov 2026 for the heating power controller, as tests:
// - with the settings of the GX and the supply on the owner's curve it stays in Silent and writes nothing
// - a redeployed node first collects a full 10-min window, then makes one step
// - the stuck-supply kick with the saved kickMin 1 / kickSec 60: Smart for a minute, at most every 2 min
// - it holds during a DHW cycle and 10 min after it, and starts its window again afterwards
// - a DHW cycle aborted by Er03 puts the owner's heating curve back
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadNode, readSource } = require('./harness');

test('one automation tick builds a DHW model per dashboard output, not another for status', () => {
    let builds = 0;
    const file = '40 Heat pump automations.js';
    const source = readSource(file).replace('function dhwModel() {', 'function dhwModel() { countDhwBuild();');
    const gx = loadNode(file, source, undefined, { countDhwBuild: () => { builds++; } });
    const now = Date.parse('2026-11-22T12:00:00Z');
    const { result } = gx.run({ topic: 'tick' }, { now });
    const [page, ...otherOutputs] = result;
    const view = gx.flow.get('dhwView');
    assert.deepEqual(otherOutputs, [null, null, null, null, null]);
    assert.deepEqual(Object.fromEntries(Object.keys(page.payload.dhw).map(key => [key, view[key]])), page.payload.dhw);
    assert.equal(view.at, now);
    assert.deepEqual(view.status, { kind: 'idle', text: 'Idle: heat pump not connected / data stale', since: 0 });
    page.payload.dhw.shower.enabled = !view.shower.enabled;
    assert.notEqual(page.payload.dhw.shower.enabled, view.shower.enabled);
    assert.equal(builds, 2);
});

const S = 1000, MIN = 60 * S;
const NOW = new Date(2026, 10, 14, 20, 10).getTime();
// Settings read from the GX on 14 Nov 20:10 (heat controller On, owner's curve P23 38 / P24 4).
const GX_HEAT = { lagUp: 1, overC: 0, gapMax: 3, stepMin: 12, ampPct: 85, allowPowerful: false, maxBoost: 4, kickMin: 1, kickSec: 60 };

function heating({ dhw = 'off', dhwLastEnd = NOW - 5 * 3600000, cfg = GX_HEAT, modes = {},
    heatCurve = { p23: 38, p24: 4, at: NOW - 3600000 }, modules, extra = {} } = {}) {
    const node = loadNode('40 Heat pump automations.js', undefined, undefined, modules);
    const load = node.run({ topic: 'load', payload: JSON.stringify({
        master: true, modes: Object.assign({ dhw, heat: 'live', df_exchange_off: 'off', df_exchange_on: 'off', hp_er03_restart: 'off' }, modes),
        heat: cfg, dhw: { showerForce: false }, heatCurve, dhwLastEnd, ...extra
    }) }, { now: NOW });
    node.context.set('lastDefrost', NOW - 60 * MIN);
    const writes = [];
    function tick(t, over = {}, valve = false, bypass = false) {
        node.flow.set('heatPump', {
            hp: { state: 'CONNECTED', lastData: t, dps: Object.assign({
                1: true, 2: 'mute', 15: 0, 101: 31, 102: 36, 103: -2, 104: 60, 108: 47, 112: 3, 115: 69, 116: 596,
                125: 36, 132: '1', 133: 38, 134: 4
            }, over) },
            valve: { state: 'CONNECTED', lastData: t, dps: { 1: valve } },
            bypass: { state: 'CONNECTED', lastData: t, dps: { 1: bypass } }
        });
        const call = node.run({ topic: 'tick' }, { now: t });
        for (const m of call.sent) {
            for (const [port, device] of [[1, 'pump'], [3, 'bypass'], [4, 'valve']]) {
                if (m && m[port] && m[port].payload && m[port].payload.operation === 'SET') {
                    writes.push({ t, device, dps: m[port].payload.dps, set: m[port].payload.set });
                }
            }
        }
        return call;
    }
    const heat = () => node.context.get('heat');
    function restart(t) {
        const init = loadNode('40 Heat pump automations.init.js', undefined, node.flow);
        Object.assign(init.context.data, node.context.data);
        init.run({}, { now: t });
        Object.assign(node.context.data, init.context.data);
    }
    return { node, load, tick, heat, writes, restart };
}

test('dashboard reports absent devices and rounds ages for devices with readings', () => {
    const c = heating({ modes: { df_exchange_off: 'dry' } });
    const initial = c.load.result[0].payload;
    assert.deepEqual(initial.devices, {
        hp: { state: 'UNKNOWN', age: null },
        valve: { state: 'UNKNOWN', age: null },
        bypass: { state: 'UNKNOWN', age: null }
    });
    c.node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: NOW } });
    const view = c.node.run({ topic: 'tick' }, { now: NOW + 1500 }).result[0].payload;
    assert.equal(view.updatedMs, NOW + 1500);
    assert.deepEqual(view.devices.hp, { state: 'CONNECTED', age: 2 });
    assert.deepEqual(view.counts, { off: 2, dry: 1, live: 0 });
});

test('defrost start scene requires three matching ticks and resets at the supply threshold', () => {
    const c = heating({ modes: { df_exchange_off: 'dry' } });
    const values = { 102: 26, 103: 13, 115: 31, 116: 0 };
    const scene = (now, over = values) => c.tick(now, over).result[0].payload.rules.find(r => r.id === 'df_exchange_off');
    assert.equal(scene(NOW).ok, true);
    assert.equal(scene(NOW + S, { ...values, 102: 27 }).ok, false);
    scene(NOW + 2 * S);
    assert.equal(scene(NOW + 3 * S).lastFire, 0);
    assert.equal(scene(NOW + 4 * S).lastFire, NOW + 4 * S);
    assert.deepEqual(c.writes, []);
});

test('owner pause stands by, keeps the valve on heating, and restores after settings reload', () => {
    const c = heating({ dhw: 'live' });
    const conditions = { 103: 5, 108: 50 };
    c.tick(NOW, conditions);
    c.node.run({ topic: 'ui', payload: { action: 'hpPause', minutes: 30 } }, { now: NOW + S });
    c.tick(NOW + 10 * S, conditions);
    assert.deepEqual(c.writes.map(({ device, dps, set }) => [device, dps, set]), [['pump', 133, 0]]);
    const saved = JSON.parse(JSON.stringify(c.node.context.get('settings')));
    const restarted = heating({ dhw: 'live', extra: saved });
    restarted.tick(NOW + 2 * MIN, { ...conditions, 133: 0 });
    assert.equal(restarted.node.flow.get('dhwView').pauseStandby, true);
    assert.equal(restarted.writes.length, 0);
    restarted.node.run({ topic: 'ui', payload: { action: 'hpResume' } }, { now: NOW + 3 * MIN });
    restarted.tick(NOW + 4 * MIN, { ...conditions, 133: 0 });
    assert.deepEqual(restarted.writes.map(({ device, dps, set }) => [device, dps, set]), [['pump', 133, 38]]);
});

test('pause does not interrupt an active DHW cycle or take priority over frost or tank protection', () => {
    const active = heating({ dhw: 'live' });
    active.tick(NOW - S, { 103: 5, 108: 50 });
    const d = active.node.context.get('dhw');
    Object.assign(d, { state: 'VALVE', since: NOW - S, startAt: NOW - 2 * MIN, live: true });
    active.node.context.get('settings').pauseUntil = NOW + 30 * MIN;
    active.tick(NOW, { 103: 5, 108: 40, 133: 0, 115: 0 }, true);
    assert.equal(d.state, 'VALVE');
    assert.deepEqual(active.writes, []);
    for (const [values, reason] of [[{ 103: -1, 108: 50 }, 'frost protection'], [{ 103: 5, 108: 27 }, 'tank protection']]) {
        const c = heating({ extra: { pauseUntil: NOW + 30 * MIN } });
        c.tick(NOW, values);
        assert.equal(c.node.flow.get('dhwView').pause.protection, reason);
        assert.equal(c.writes.length, 0);
    }
});

test('local control turns off with an expired pause and an unavailable heating circuit', () => {
    const c = heating();
    const conditions = { 103: 5, 108: 50 };
    const ui = (payload, now) => c.node.run({ topic: 'ui', payload }, { now });
    c.tick(NOW, conditions);
    ui({ action: 'hpPause', minutes: 1 }, NOW + S);
    c.tick(NOW + 10 * S, conditions);
    assert.deepEqual(c.writes.map(w => w.set), [0]);
    const afterExpiry = NOW + 2 * MIN;
    c.tick(afterExpiry, { ...conditions, 1: false, 133: 0 });
    assert.equal(c.node.flow.get('dhwView').pauseStandby, true);
    assert.equal(ui({ action: 'master', on: false }, afterExpiry + S).result[0].payload.master, false);
    assert.equal(c.node.context.get('settings').pauseUntil, 0);
    assert.equal(c.node.flow.get('dhwView').pauseStandby, false);
    c.tick(afterExpiry + 10 * S, { ...conditions, 133: 0 });
    assert.deepEqual(c.writes.map(w => w.set), [0], 'no automatic restore after OFF');
    ui({ action: 'ownerCurve', requestId: 'restore', p23: 38, p24: 4 }, afterExpiry + 11 * S);
    assert.equal(c.node.context.get('ownerCurveRequest')?.requestId, 'restore');
});

test('pause restore warns once across reload and retries after a frost defrost window', () => {
    const c = heating({ extra: { pauseStandby: true, pauseUntil: NOW + 2 * MIN } });
    const frost = { 103: -3, 108: 50, 133: 0 };
    c.node.context.set('lastDefrost', NOW - 30 * MIN);
    c.tick(NOW, { ...frost, 116: 0 });
    c.tick(NOW + MIN, frost);
    c.tick(NOW + 5 * MIN, frost);
    assert.equal(c.node.flow.get('dhwView').pauseStandby, true);
    assert.deepEqual(c.writes, []);
    const warnings = run => run.node.context.get('log').filter(e => /pause restore is still pending/.test(e.text));
    assert.equal(warnings(c).length, 1);
    const saved = JSON.parse(JSON.stringify(c.node.context.get('settings')));
    const restarted = heating({ extra: saved });
    restarted.node.context.set('lastDefrost', NOW);
    restarted.tick(NOW + 10 * MIN, frost);
    assert.equal(restarted.node.flow.get('dhwView').pauseStandby, true);
    assert.equal(warnings(restarted).length, 0);
    restarted.tick(NOW + 16 * MIN, frost);
    assert.deepEqual(restarted.writes.map(w => [w.dps, w.set]), [[133, 38]]);
    assert.equal(restarted.node.flow.get('dhwView').pauseStandby, true, 'wait for read-back');
    restarted.tick(NOW + 17 * MIN, { ...frost, 133: 38 });
    assert.equal(restarted.node.flow.get('dhwView').pauseStandby, false);
    restarted.tick(NOW + 30 * MIN, { ...frost, 133: 38, 116: 0 });
    assert.equal(restarted.writes.length, 1);
});

test('pause protection needs ten continuous minutes above both recovery thresholds', () => {
    const c = heating({ extra: { pauseUntil: NOW + 60 * MIN }, cfg: { kickMin: 0 } });
    const tick = (minute, outdoor, tank, p23) => c.tick(NOW + minute * MIN, { 103: outdoor, 108: tank, 133: p23 });
    tick(0, 5, 50, 38);    // pause immediately
    tick(1, 0, 50, 0);     // frost protection immediately
    for (let i = 2; i < 13; i++) tick(i, i % 2 ? -0.1 : 0.1, 50, 38);
    for (let i = 13; i < 18; i++) tick(i, 1, 36, 38);
    tick(18, 1, 35, 38);   // above the tank floor, but below its recovery threshold
    for (let i = 19; i < 29; i++) tick(i, 1, 36, 38);
    assert.deepEqual(c.writes.map(w => w.set), [0, 38]);
    tick(29, 1, 36, 38);
    assert.deepEqual(c.writes.map(w => w.set), [0, 38, 0]);
});

test('gentle heating waits for sustained high Hz, then uses the configured P23 step and spacing', () => {
    const c = heating({ cfg: { kickMin: 0, maxHz: 60, maxP23Step: 1, gentleStepMin: 5, preferSilent: true } });
    for (let i = 0; i < 9; i++) c.tick(NOW + i * 20 * S, { 115: 70 });
    assert.deepEqual(c.writes, []);
    c.tick(NOW + 3 * MIN, { 115: 70 });
    assert.deepEqual(c.writes.map(({ dps, set }) => [dps, set]), [[133, 37]]);
    const pending = c.node.context.get('queue');
    assert.equal(pending.length, 0);
    for (let i = 10; i < 24; i++) c.tick(NOW + i * 20 * S, { 115: 70, 133: 37 });
    assert.equal(c.writes.length, 1);
});

test('a gentle P23 reduction holds off raises for at least ten minutes, even with no configured spacing', () => {
    for (const spacing of [0, 12]) {
        const c = heating({ cfg: { ...GX_HEAT, kickMin: 0, maxHz: 60, gentleStepMin: spacing } });
        for (let i = 0; i <= 18; i++) c.tick(NOW + i * 10 * S, { 115: 70 });
        assert.deepEqual(c.writes.map(w => w.set), [36]);
        const loweredAt = NOW + 3 * MIN;
        const dwell = Math.max(10, spacing);
        for (let i = 1; i < 6 * dwell; i++) c.tick(loweredAt + i * 10 * S, { 115: 55, 133: 36 });
        assert.deepEqual(c.writes.map(w => w.set), [36]);
        c.tick(loweredAt + dwell * MIN, { 115: 55, 133: 36 });
        assert.deepEqual(c.writes.map(w => w.set), [36, 38]);
    }
});

test('DHW retries only with clear fault, after the delay, and never past the persisted limit', () => {
    for (const [elapsed, fault, count, starts] of [[29, 0, 0, false], [31, 1, 0, false], [31, 0, 1, true], [31, 0, 2, false]]) {
        const c = heating({ dhw: 'live', extra: { dhw: { autoRetry: true, retryMax: 2 },
            dhwBlock: { at: NOW - elapsed * MIN, retryable: true, why: 'Er03' }, retryCount: count, dhwLastEnd: NOW - elapsed * MIN } });
        for (let i = 0; i < 4; i++) c.tick(NOW + i * 10 * S, { 15: fault, 103: 5, 108: 33 });
        const s = c.node.context.get('settings');
        assert.equal(!s.dhwBlock, starts);
        assert.equal(s.retryCount, count + Number(starts));
    }
});

test('a pre-d#247 Er03 block loaded without an explicit retry flag stays blocked', () => {
    const dhwBlock = { at: NOW - 90 * MIN, why: 'fault Er03 (water flow)' };
    const c = heating({ dhw: 'live', extra: { dhw: { autoRetry: true }, dhwBlock } });
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, { 103: 5, 108: 33 });
    assert.deepEqual(c.node.context.get('settings').dhwBlock, dhwBlock);
    assert.equal(c.node.context.get('dhw').state, 'HEATING');
    assert.deepEqual(c.writes, []);
});

test('Er03 abort retries after the wait, then mails at the limit and resets on Allow DHW again', () => {
    const c = heating({ dhw: 'live', extra: { dhw: { autoRetry: true, retryMax: 1, retryWait: 30 } } });
    const alerts = loadNode('47 Heat pump alerts.js', undefined, c.node.flow);
    const demand = { 103: 5, 108: 33 };
    const state = () => c.node.context.get('dhw').state;
    const settings = () => c.node.context.get('settings');
    const start = t => { for (let i = 0; i < 3; i++) c.tick(t + i * 10 * S, demand); };
    function abort(t) {
        assert.equal(state(), 'STOP');
        c.tick(t, { ...demand, 115: 0, 133: 0 });
        assert.equal(state(), 'VALVE');
        const at = t + 10 * S;
        const call = c.tick(at, { ...demand, 15: 1, 115: 0, 133: 0 }, true);
        assert.equal(state(), 'HEATING');
        assert.equal(settings().dhwBlock.retryable, true);
        for (const out of call.sent) if (out[5]?.event?.rule === 'dhw') alerts.run(out[5], { now: at });
        for (const timer of call.timers) if (timer.ms === MIN) timer.cb(); // Expire the wall-clock curve lease before the next simulated tick.
        return at;
    }
    start(NOW);
    const first = abort(NOW + 40 * S);
    assert.equal(alerts.context.get('st').pending.length, 0, 'retryable abort does not mail');
    start(first + 29 * MIN);
    assert.equal(state(), 'HEATING');
    start(first + 30 * MIN);
    assert.equal(settings().dhwBlock, null, c.node.context.get('dhw').why);
    assert.equal(settings().retryCount, 1);
    const terminal = abort(first + 30 * MIN + 40 * S);
    const mail = alerts.run({ topic: 'tick' }, { now: terminal + 5 * MIN }).result;
    assert.match(JSON.parse(mail.payload).text, /Er03.*DHW blocked until allowed again/);
    start(terminal + 31 * MIN);
    assert.equal(state(), 'HEATING');
    assert.equal(settings().retryCount, 1);
    assert.ok(settings().dhwBlock);
    c.node.run({ topic: 'ui', payload: { action: 'dhwResume' } }, { now: terminal + 32 * MIN });
    assert.equal(settings().retryCount, 0);
    assert.equal(settings().dhwBlock, null);
});

test('a clean restart seeds the outdoor curve and resumes heating evaluation after two minutes', () => {
    const c = heating({ dhw: 'live' });
    c.tick(NOW - 10 * S, { 103: -3 });
    c.tick(NOW);
    c.restart(NOW);
    c.node.run({ topic: 'tick' }, { now: NOW + S });
    const view = () => c.node.flow.get('dhwView');
    assert.equal(view().outAvg, -2, 'seed with the current DP 103, not the pre-restart average');
    assert.deepEqual(c.node.context.get('dhw').outS, [[NOW, -2]], 'do not count the cached reading again on the first tick');
    assert.match(view().heat.why, /settling after restart/);
    assert.match(c.node.context.get('dhw').why, /settling after restart/);
    c.tick(NOW + 2 * MIN - S);
    assert.equal(c.heat().paused, NOW + S);
    c.tick(NOW + 2 * MIN);
    assert.equal(c.heat().paused, 0);
    assert.equal(c.heat().target, 36);
    assert.deepEqual(c.heat().samples.at(-1)?.slice(0, 2), [NOW + 2 * MIN, 0]);
});

test('a defrost at restart, or immediately after a clean restart, holds outdoor samples for the real quiet period', () => {
    for (const activeAtStart of [true, false]) {
        const c = heating();
        c.tick(NOW - 10 * S);
        if (activeAtStart) c.tick(NOW, { 116: 0, 103: 40 });
        c.restart(NOW);
        c.tick(NOW + S, { 116: 0, 103: 40 });
        const view = () => c.node.flow.get('dhwView');
        assert.equal(view().outAvg, activeAtStart ? null : -2);
        assert.match(view().heat.why, /defrost now/);
        c.tick(NOW + 2 * MIN, { 103: 40 });
        assert.equal(view().outHeld, true);
        assert.equal(view().outAvg, activeAtStart ? null : -2);
        assert.match(view().heat.why, /defrost < 15 min ago/);
        c.tick(NOW + S + 15 * MIN);
        assert.equal(view().outAvg, -2);
        assert.equal(view().outHeld, false);
    }
});

test('a clear fan reading right after defrost does not qualify for the short restart settle', () => {
    const c = heating();
    c.tick(NOW - MIN, { 116: 0, 103: 40 });
    c.tick(NOW, { 103: 40 });
    c.restart(NOW);
    c.tick(NOW + 2 * MIN, { 103: 40 });
    const view = c.node.flow.get('dhwView');
    assert.equal(view.outAvg, null);
    assert.match(view.heat.why, /defrost < 15 min ago/);
    assert.equal(c.node.context.get('lastDefrost'), NOW - MIN, 'retain the real defrost timestamp');
});

test('a retained flow view protects defrost recovery even when the node context is lost', () => {
    const c = heating({ dhw: 'live' });
    c.tick(NOW - MIN, { 116: 0, 103: 40 });
    c.tick(NOW, { 103: 40 });
    for (const key of Object.keys(c.node.context.data)) delete c.node.context.data[key];
    c.restart(NOW);
    c.tick(NOW + 2 * MIN, { 103: 40 });
    const view = c.node.flow.get('dhwView');
    assert.equal(view.outAvg, null);
    assert.equal(view.outHeld, true);
});

test('loss of the defrost readings during the short settle restores the conservative hold', () => {
    const c = heating();
    c.tick(NOW);
    c.restart(NOW);
    c.tick(NOW + S, { 116: undefined, 103: 40 });
    c.tick(NOW + 2 * MIN, { 103: 40 });
    const view = c.node.flow.get('dhwView');
    assert.equal(view.outAvg, -2);
    assert.equal(view.outHeld, true);
    assert.match(view.heat.why, /defrost < 15 min ago/);
});

test('a stale or missing pre-restart view cannot rule out defrost during a reporting gap', () => {
    for (const missing of [false, true]) {
        const c = heating();
        c.tick(NOW - 6 * MIN);
        const plant = c.node.flow.get('heatPump');
        plant.hp.lastData = NOW;
        plant.hp.dps[103] = 40;
        if (missing) c.node.flow.set('dhwView', undefined);
        c.restart(NOW);
        c.tick(NOW + 2 * MIN, { 103: 40 });
        const view = c.node.flow.get('dhwView');
        assert.equal(view.outAvg, null);
        assert.equal(view.outHeld, true);
    }
});

test('steady automations tick writes node context once and still publishes the view', () => {
    const c = heating();
    c.tick(NOW);
    const { context } = c.node;
    const set = context.set;
    const writes = [];
    context.set = (key, value) => { writes.push(key); set(key, value); };
    const at = NOW + 10 * S;
    const call = c.tick(at);
    assert.equal(writes.length, 1, 'context.set calls on a steady tick');
    assert.equal(c.node.flow.get('dhwView').at, at);
    assert.equal(call.result[0].payload.updatedMs, at);
    const { counts, rules } = call.result[0].payload;
    assert.deepEqual(counts, { off: 3, dry: 0, live: 0 });
    assert.deepEqual(rules.map(({ id, mode, running }) => [id, mode, running]), [
        ['df_exchange_off', 'off', null],
        ['df_exchange_on', 'off', null],
        ['hp_er03_restart', 'off', null]
    ]);
});

test('steady automations tick does not serialize settings or working state', () => {
    const serialized = [];
    const c = heating({ modules: { JSON: {
        parse: JSON.parse,
        stringify(value, ...args) { serialized.push(value); return JSON.stringify(value, ...args); }
    } } });
    c.tick(NOW);
    serialized.length = 0;
    const call = c.tick(NOW + 10 * S);
    assert.equal(serialized.length, 0, 'JSON.stringify calls on a steady tick');
    assert.equal(call.result[0].payload.master, true);
});

test('a defrost edge still saves settings once with one context write', () => {
    const c = heating();
    c.tick(NOW);
    const { context } = c.node;
    const set = context.set;
    let writes = 0;
    context.set = (key, value) => { writes++; set(key, value); };
    const at = NOW + 10 * S;
    const defrost = { 116: 0, 115: 68 };
    const edge = c.tick(at, defrost);
    assert.equal(writes, 1);
    const saves = edge.sent.flatMap(out => out[2] ? [JSON.parse(out[2].payload)] : []);
    assert.equal(saves.length, 1);
    assert.deepEqual(saves[0].defrostStarts, [at]);
    assert.equal(context.get('inDefrost'), true);
    assert.equal(context.get('preDefSupply'), 36);
    assert.equal(c.tick(at + 10 * S, defrost).sent.some(out => out[2]), false);
    assert.equal(writes, 2);
});

test('heating controller with the GX settings keeps Silent and writes nothing while the supply is on the curve', () => {
    const c = heating();
    for (let i = 0; i <= 90; i++) c.tick(NOW + i * 10 * S);
    assert.deepEqual(c.writes, []);
    const view = c.node.flow.get('dhwView').heat;
    assert.equal(view.mode, 'live');
    assert.equal(view.target, 36, 'owner curve P23 38 / P24 4 at the outdoor average of -2 °C');
    assert.equal(view.lag, 0);
    assert.equal(view.pumpMode, 'Silent');
    assert.equal(view.boost, 0);
    assert.deepEqual(view.cfg, { bandDown: 1, bandUp: 0, stepMin: 12, ampPct: 85, allowPowerful: false, maxBoost: 4, maxCurveOffset: 4, kickMin: 1, kickSec: 60, offCurveC: 1, offCurveMin: 45, band: false,
        maxHz: 0, maxP23Step: 0, gentleStepMin: 0, preferSilent: false },
        'saved lagUp / overC become the band limits; gapMax is gone; the P6 pump band ships off');
});

test('a redeployed heating controller collects a full window before its first and only step', () => {
    // kick off (kickMin 0), so only the controller itself can write
    const c = heating({ cfg: Object.assign({}, GX_HEAT, { kickMin: 0 }) });
    let mode = 'mute';
    // supply 3 °C below the curve from the first tick: below the band (−1)
    for (let i = 0; i <= 70; i++) {
        c.tick(NOW + i * 10 * S, { 102: 33, 101: 31, 2: mode });
        if (c.writes.length) mode = c.writes[c.writes.length - 1].set;   // the pump follows the command
    }
    assert.deepEqual(c.writes.map((w) => [w.dps, w.set]), [[2, 'smart']]);
    assert.ok(c.writes[0].t - NOW >= 9 * MIN, 'no step before 9 min of samples');
    assert.ok(c.heat().samples.length < 20, 'the window starts again after a step');
});

test('default gentle settings preserve the d#247 lag-and-recovery write trace', () => {
    const c = heating({ cfg: { ...GX_HEAT, kickMin: 0 } });
    for (let i = 0; i <= 198; i++) {
        c.tick(NOW + i * 10 * S, {
            2: i <= 54 ? 'mute' : 'smart', 102: i <= 126 ? 33 : 43,
            115: 78, 133: i <= 126 ? 38 : 40
        });
    }
    assert.deepEqual(c.writes.map(w => [(w.t - NOW) / S, w.dps, w.set]), [
        [540, 2, 'smart'], [1260, 133, 40], [1980, 133, 38]
    ]);
});

test('a heating mode step denied by DHW keeps its samples and retries when the lease expires', () => {
    const c = heating({ cfg: { ...GX_HEAT, kickMin: 0 } });
    const lowSupply = { 102: 33, 101: 31, 2: 'mute' };
    for (let i = 0; i < 54; i++) c.tick(NOW + i * 10 * S, lowSupply);
    const expiry = NOW + 10 * MIN;
    c.node.context.set('hpModeLease', { writer: 'dhw', priority: 4, generation: 1, until: expiry });
    c.tick(NOW + 9 * MIN, lowSupply);
    assert.match(c.heat().why, /mode held by a higher writer/);
    assert.equal(c.heat().lastStep, 0);
    assert.equal(c.heat().modeCmd, null);
    assert.ok(c.heat().samples.length > 20);
    assert.deepEqual(c.writes, []);
    c.tick(expiry, lowSupply);
    assert.deepEqual(c.writes.map(w => [w.dps, w.set]), [[2, 'smart']]);
    assert.equal(c.heat().lastStep, expiry);
    assert.deepEqual(c.heat().samples, []);
});

test('a heating mode step superseded in the queue does not consume its cooldown', () => {
    const c = heating({ cfg: { ...GX_HEAT, kickMin: 0 } });
    const lowSupply = { 102: 33, 101: 31, 2: 'mute' };
    for (let i = 0; i < 54; i++) c.tick(NOW + i * 10 * S, lowSupply);
    const queuedAt = NOW + 9 * MIN;
    c.node.context.set('pumping', true);
    c.node.context.set('pumpAt', queuedAt);
    c.tick(queuedAt, lowSupply);
    const queued = c.node.context.get('queue').find(w => w.dps === 2);
    assert.equal(queued?.set, 'smart');
    assert.equal(c.heat().lastStep, 0);
    const expiry = queuedAt + MIN;
    c.node.context.set('hpModeLease', { writer: 'dhw', priority: 4, generation: queued.modeGeneration + 1, until: expiry });
    c.node.context.set('pumping', false);
    c.tick(queuedAt + S, lowSupply);
    assert.deepEqual(c.writes, []);
    assert.equal(c.heat().lastStep, 0);
    c.tick(expiry, lowSupply);
    assert.deepEqual(c.writes.map(w => [w.dps, w.set]), [[2, 'smart']]);
});

test('with the GX kick settings a supply stuck below the curve gets Smart for about a minute, at most every 2 min', () => {
    // kickMin 1 / kickSec 60 as saved on the GX; supply flat 3 °C below the curve, inside a wide band (no step)
    const c = heating({ cfg: Object.assign({}, GX_HEAT, { lagUp: undefined, bandDown: 5 }) });
    let mode = 'mute';
    for (let i = 0; i <= 72; i++) {
        c.tick(NOW + i * 10 * S, { 102: 33, 101: 30, 2: mode });
        if (c.writes.length) mode = c.writes[c.writes.length - 1].set;
    }
    assert.ok(c.writes.every((w) => w.dps === 2), 'only the pump mode is written, never the curve');
    const smart = c.writes.filter((w) => w.set === 'smart'), mute = c.writes.filter((w) => w.set === 'mute');
    assert.ok(smart.length >= 2 && smart.length <= 6, 'kicks: ' + smart.length);
    for (let i = 1; i < smart.length; i++) assert.ok(smart[i].t - smart[i - 1].t >= 2 * MIN, 'at most one kick per 2 x kickMin');
    for (const k of smart.slice(0, mute.length)) {
        const back = mute.find((w) => w.t > k.t);
        assert.ok(back && back.t - k.t >= 60 * S && back.t - k.t <= 90 * S, 'Silent again after kickSec');
    }
    assert.equal(mode === 'mute' || c.node.context.get('kick').phase === 'smart', true, 'never left in Smart outside a kick');
});

test('bypass ON remains the visible kick blocker after the startup quiet period', () => {
    const c = heating({ cfg: { bandDown: 5, kickMin: 3, kickSec: 60 } });
    c.node.context.set('lastDefrost', NOW);
    c.node.context.set('startedAt', NOW);
    const supply = { 102: 33, 101: 30, 125: 36 };
    c.tick(NOW + 14 * MIN, supply, false, true);
    assert.match(c.node.flow.get('dhwView').heat.why, /defrost < 15 min ago/);
    for (let i = 0; i <= 24; i++) c.tick(NOW + 15 * MIN + i * 10 * S, supply, false, true);
    const view = c.node.flow.get('dhwView');
    assert.match(view.heat.why, /bypass ON/);
    assert.equal(view.outHeld, true, 'the recovery hold still protects outdoor sampling');
    assert.deepEqual(c.writes, []);
});

test('a running DHW cycle does not qualify for a stuck-supply kick', () => {
    const c = heating({ dhw: 'live', cfg: { bandDown: 5, kickMin: 1, kickSec: 60 } });
    for (let i = 0; i < 30; i++) c.tick(NOW + i * 10 * S, { 108: 49 });

    const at = NOW + 5 * MIN;
    const d = c.node.context.get('dhw');
    Object.assign(d, { state: 'DHW', since: at - 30 * S, startAt: at - 3 * MIN, startTank: 44,
        run: (at - 3 * MIN) + ':dhw', live: true,
        p23Cmd: 22, p24Cmd: 12, goal: 25, p24Goal: 12, tickAt: at - 30 * S });
    c.node.context.set('dhw', d);
    for (let i = 0; i <= 6; i++) {
        c.tick(at + i * 10 * S, { 108: 44, 133: 22, 134: 12, 102: 45, 101: 41 }, true);
        assert.equal(c.node.context.get('dhw').state, 'DHW');
    }

    const kick = c.node.context.get('kick');
    assert.equal(kick.phase, null);
    assert.deepEqual(kick.s, []);
    assert.ok(!c.writes.some(w => w.device === 'pump' && String(w.dps) === '2' && w.set === 'smart'));
});

test('a rejected Smart kick does not schedule a protection-priority Silent restore', () => {
    const c = heating({ cfg: { bandDown: 5, kickMin: 1, kickSec: 60 } });
    const supply = { 102: 33, 108: 50 };
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, supply);
    c.node.context.set('hpModeLease', { writer: 'dhw', priority: 4, generation: 1, until: NOW + 80 * S });
    c.tick(NOW + 30 * S, supply);
    assert.equal(c.node.context.get('kick').last, NOW + 30 * S);
    assert.equal(c.node.context.get('kick').phase, null);
    c.tick(NOW + 90 * S, { ...supply, 2: 'smart' });
    assert.deepEqual(c.writes.filter(w => w.dps === 2), []);
});

test('a kick still in the queue at the end of its window cannot send Smart late', () => {
    const c = heating({ cfg: { bandDown: 5, kickMin: 1, kickSec: 20 } });
    const supply = { 102: 33, 108: 50 };
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, supply);
    c.node.context.set('pumping', true);
    c.node.context.set('pumpAt', NOW + 30 * S);
    c.tick(NOW + 30 * S, supply);
    assert.equal(c.node.context.get('kick').phase, 'smart');
    assert.equal(c.node.context.get('queue').find(w => w.dps === 2)?.set, 'smart');
    c.node.context.set('pumping', false);
    c.tick(NOW + 50 * S, supply);
    assert.equal(c.node.context.get('kick').phase, null);
    assert.deepEqual(c.writes.filter(w => w.dps === 2), []);
});

test('forced DHW starts by ending an active heating kick and restoring Silent', () => {
    const c = heating({ dhw: 'live', cfg: { bandDown: 5, kickMin: 1, kickSec: 60 } });
    for (let i = 0; i <= 3; i++) c.tick(NOW + i * 10 * S, { 102: 33, 108: 50 });
    assert.equal(c.node.context.get('kick').phase, 'smart');
    assert.equal(c.writes.at(-1).set, 'smart');
    c.node.context.set('pumping', false); // The harness does not run the write-gap timer.
    const at = NOW + 40 * S;
    c.node.run({ topic: 'ui', payload: { action: 'dhwForceRun', on: true } }, { now: at });
    c.tick(at, { 2: 'smart', 108: 25 });
    assert.equal(c.node.context.get('dhw').state, 'STOP');
    assert.equal(c.node.context.get('kick').phase, null);
    assert.deepEqual(c.writes.filter(w => w.t === at && w.dps === 2).map(w => w.set), ['mute']);
});

test('pending DHW and the post-cycle cooldown discard kick samples', () => {
    const c = heating({ dhw: 'live', cfg: { bandDown: 5, kickMin: 1, kickSec: 60 } });
    const lowSupply = { 102: 33, 108: 50 };
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, lowSupply);
    c.tick(NOW + 30 * S, { ...lowSupply, 108: 25 });
    const d = c.node.context.get('dhw');
    assert.equal(d.state, 'HEATING');
    assert.ok(d.streak > 0);
    assert.deepEqual(c.node.context.get('kick').s, []);
    d.lastEnd = NOW + MIN;
    for (let i = 0; i <= 6; i++) c.tick(d.lastEnd + i * 10 * S, lowSupply);
    assert.deepEqual(c.node.context.get('kick').s, []);
    assert.deepEqual(c.writes, []);
});

test('heating controller holds during a DHW cycle and for 10 min after it', () => {
    const c = heating({ dhw: 'live' });
    for (let i = 0; i < 30; i++) c.tick(NOW + i * 10 * S, { 108: 49 });   // tank warm: no DHW start
    assert.ok(c.heat().samples.length > 20);

    // a running cycle: valve on the tank, boiler curve set
    const at = NOW + 5 * MIN;
    const d = c.node.context.get('dhw');
    Object.assign(d, { state: 'DHW', since: at - 30 * S, startAt: at - 3 * MIN, startTank: 44, run: (at - 3 * MIN) + ':dhw', live: true,
        p23Cmd: 22, p24Cmd: 12, goal: 25, p24Goal: 12, tickAt: at - 30 * S });
    c.node.context.set('dhw', d);
    c.tick(at, { 108: 44, 133: 22, 134: 12, 102: 45, 101: 41 }, true);
    assert.equal(c.node.context.get('dhw').state, 'DHW');
    assert.match(c.heat().why, /^waiting: DHW cycle running/);
    assert.deepEqual(c.heat().samples, [], 'samples from before the cycle are dropped');

    // the cycle is over: valve on heating, owner's curve back
    const end = NOW + 8 * MIN;
    const e = c.node.context.get('dhw');
    Object.assign(e, { state: 'HEATING', run: null, lastEnd: end });
    c.node.context.set('dhw', e);
    c.tick(NOW + 12 * MIN, { 108: 49 });
    assert.match(c.heat().why, /DHW cycle ended < 10 min ago/);
    c.tick(NOW + 19 * MIN, { 108: 49 });
    assert.doesNotMatch(c.heat().why, /^waiting/);
    assert.ok(c.writes.every((w) => w.dps !== 2), 'the heating controller made no mode step meanwhile');
});

test('DHW controller starts a cycle after three fresh tank-demand ticks', () => {
    const c = heating({ dhw: 'live' });
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, { 108: 25 });
    assert.equal(c.node.context.get('dhw').state, 'STOP');
    assert.ok(c.writes.some(w => w.device === 'pump' && String(w.dps) === '133' && w.set === 0),
        'the pump curve is set to P23 0 before the valve moves');
});

test('DHW demand waits out the 15-minute quiet period after deploy', () => {
    const c = heating({ dhw: 'live' });
    c.node.context.set('lastDefrost', NOW);
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, { 108: 25 });
    assert.equal(c.node.context.get('dhw').state, 'HEATING');
    assert.deepEqual(c.writes, []);

    for (let i = 0; i < 3; i++) c.tick(NOW + 16 * MIN + i * 10 * S, { 108: 25 });
    assert.equal(c.node.context.get('dhw').state, 'STOP');
    assert.ok(c.writes.some(w => w.device === 'pump' && String(w.dps) === '133' && w.set === 0));
});

test('a DHW cycle aborted by Er03 writes the owner heating curve back and the heating controller resumes', () => {
    const c = heating({ dhw: 'live' });
    const d = c.node.context.get('dhw');
    Object.assign(d, { state: 'DHW', since: NOW - 30 * S, startAt: NOW - 3 * MIN, startTank: 44, run: (NOW - 3 * MIN) + ':dhw', live: true,
        outAvg: -1.9, outS: [[NOW - MIN, -1.9]], p23Cmd: 22, p24Cmd: 12, goal: 25, p24Goal: 12, tickAt: NOW - 30 * S });
    c.node.context.set('dhw', d);

    // 14 Nov 19:56: Er03, 0 Hz, valve on the tank, boiler curve P23 22 / P24 12
    const fault = { 15: 1, 115: 0, 116: 0, 101: 36, 102: 36, 108: 44, 133: 22, 134: 12 };
    const restored = c.tick(NOW, fault, true);
    assert.equal(c.node.context.get('dhw').state, 'HEATING');
    assert.equal(c.node.context.get('settings').dhwBlock.why, 'fault Er03 (water flow)');
    for (const timer of restored.timers) if (timer.ms === 1500) timer.cb();
    const queued = restored.sent.flatMap(m => [m[1]?.payload, m[4]?.payload].filter(Boolean));
    const has = (dps, set) => queued.some((w) => String(w.dps) === String(dps) && w.set === set);
    assert.ok(has(1, false), 'valve back to heating');
    assert.ok(has(134, 4), 'owner P24');
    assert.ok(has(133, 38), 'owner P23');

    // 10 min later, pump back on the owner's curve: the heating controller decides again
    c.tick(NOW + 11 * MIN);
    assert.doesNotMatch(c.heat().why, /^waiting/);
});

function endFaultedDhw(c) {
    const d = c.node.context.get('dhw');
    Object.assign(d, { state: 'DHW', since: NOW - 30 * S, startAt: NOW - 3 * MIN,
        startTank: 44, run: (NOW - 3 * MIN) + ':dhw', live: true,
        outAvg: -2, outS: [[NOW - MIN, -2]], p23Cmd: 22, p24Cmd: 12, tickAt: NOW - 30 * S });
    c.node.context.set('dhw', d);
    c.tick(NOW, { 15: 1, 115: 0, 116: 0, 108: 44, 133: 22, 134: 12 }, true);
    assert.equal(c.node.context.get('dhw').state, 'HEATING', 'must exercise DHW exit');
    return c.writes.filter(w => w.device === 'pump')
        .concat((c.node.context.get('queue') || []).filter(w => w.role === 'hp'))
        .filter(w => [133, 134].includes(Number(w.dps))).map(w => [Number(w.dps), w.set]);
}

test('HP-SETTINGS-1: invalid saved curve must not be restored on DHW fault', () => {
    const c = heating({ dhw: 'live', heatCurve: { p23: 41, p24: 31, at: NOW - MIN } });
    assert.deepEqual(endFaultedDhw(c), []);
});

for (const [param, values] of Object.entries({ p23: [-1, 41, '38'], p24: [0, 31, '4'] })) {
    for (const value of values) {
        test(`invalid saved ${param} ${JSON.stringify(value)} is ignored and logged without device writes`, () => {
            const c = heating({ heatCurve: { p23: 38, p24: 4, [param]: value } });
            assert.equal(c.node.context.get('settings').heatCurve, null);
            assert.ok(c.load.sent.some(m => m[5]?.event?.kind === 'warn' &&
                m[5].event.text === 'stored heating curve invalid (P23 ' +
                JSON.stringify(param === 'p23' ? value : 38) + ' / P24 ' +
                JSON.stringify(param === 'p24' ? value : 4) + ') → ignored, re-captured from the pump'));
            assert.ok(c.load.sent.every(m => !m[1] && !m[3] && !m[4]));
        });
    }
}

test('invalid saved curve is replaced only by in-range live heating values', () => {
    const c = heating({ dhw: 'dry', heatCurve: { p23: -1, p24: 4 } });
    c.tick(NOW, { 133: 41, 134: 4 });
    assert.equal(c.node.context.get('settings').heatCurve, null);
    c.tick(NOW + 10 * S, { 133: 39, 134: 5 }, true);
    assert.equal(c.node.context.get('settings').heatCurve, null, 'valve must be on heating');
    c.tick(NOW + 15 * S, { 133: 39, 134: 5 }, null);
    assert.equal(c.node.context.get('settings').heatCurve, null, 'an unknown valve position cannot establish the baseline');
    c.tick(NOW + 20 * S, { 133: 39, 134: 5 });
    assert.deepEqual(c.node.context.get('settings').heatCurve, { p23: 39, p24: 5, at: NOW + 20 * S });
    assert.deepEqual(c.writes, []);
});

test('valid saved curves at both ends of the pump ranges are still restored on DHW fault', () => {
    for (const [p23, p24] of [[0, 30], [40, 1]]) {
        const c = heating({ dhw: 'live', heatCurve: { p23, p24 } });
        assert.deepEqual(endFaultedDhw(c), [[134, p24], [133, p23]]);
    }
});

test('pump dispatch refuses out-of-range queued curve commands and still sends a valid one', () => {
    const c = heating({ dhw: 'live' });
    const run = (dps, set, at) => {
        c.node.context.set('hpCurveLease', { generation: at, until: at + MIN });
        c.node.context.set('queue', [{ rule: 'dhw', cloud: 'DHW controller', role: 'hp', dps, set, modeGeneration: at }]);
        c.node.context.set('pumping', true);
        c.node.context.set('pumpAt', at - 5 * MIN);
        return c.tick(at).sent;
    };
    for (const [dp, value] of [[133, -1], ['134', 31]]) {
        const messages = run(dp, value, NOW);
        assert.ok(messages.some(m => m[5]?.event?.kind === 'warn' && m[5].event.text.includes(`DP ${dp} = ${value}`)));
        assert.ok(!messages.some(m => m[1]));
    }
    assert.deepEqual(run(133, 0, NOW + S).map(m => m[1]?.payload).filter(Boolean), [{ operation: 'SET', dps: 133, set: 0 }]);
    assert.deepEqual(c.node.context.get('queue'), []);
});

test('DHW compressor protection steps the curve down after three sustained minutes', () => {
    const c = heating({ dhw: 'live' });
    const d = c.node.context.get('dhw');
    Object.assign(d, { state: 'DHW', since: NOW - 30 * S, startAt: NOW - 3 * MIN, startTank: 44,
        run: (NOW - 3 * MIN) + ':dhw', live: true, outAvg: -2, outS: [[NOW, -2]],
        p23Cmd: 40, p24Cmd: 12, p24Goal: 12, goal: 40, tickAt: NOW - 30 * S,
        prot: { steps: 0, hotSince: NOW - 3 * MIN, at: 0, cut: 0, reason: '' } });
    c.node.context.set('dhw', d);
    c.tick(NOW, { 2: 'smart', 104: 100, 108: 44, 112: 9, 115: 81, 133: 40, 134: 12 }, true);

    assert.equal(c.node.context.get('dhw').prot.steps, 1);
    assert.equal(c.node.context.get('dhw').prot.cut, 2);
    assert.ok(c.node.context.get('queue').some(w => w.rule === 'dhw' && String(w.dps) === '133' && w.set < 40));
});

test('defrost start turns the bypass on after three matching ticks', () => {
    const c = heating({ modes: { df_exchange_off: 'live' } });
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, { 102: 26, 103: 5, 115: 40, 116: 0 });
    assert.deepEqual(c.writes.map(w => [w.device, w.dps, w.set]), [['bypass', 1, true]]);
});

test('defrost recovery turns the bypass off after three matching ticks', () => {
    const c = heating({ modes: { df_exchange_on: 'live' } });
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, { 102: 30, 103: 5, 115: 40, 116: 596, 125: 36, 132: '1' }, false, true);
    assert.deepEqual(c.writes.map(w => [w.device, w.dps, w.set]), [['bypass', 1, false]]);
});

test('Er03 restart starts with a valve-to-heating command only after three matching ticks', () => {
    const c = heating({ modes: { hp_er03_restart: 'live' } });
    for (let i = 0; i < 3; i++) c.tick(NOW + i * 10 * S, { 15: 1 }, true);
    assert.deepEqual(c.writes.map(w => [w.device, w.dps, w.set]), [['valve', 1, false]]);
});
