'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { loadNode } = require('./harness');
const MIN = 60000;
const NOW = Date.parse('2026-11-13T11:00:00Z');

function controller({ now = NOW, enabled = true, mode = 'live', motion = true, history = [], source } = {}) {
    const node = loadNode('40 Heat pump automations.js', source);
    node.run({ topic: 'load', payload: JSON.stringify({
        master: true, modes: { dhw: mode, heat: 'off', df_exchange_off: 'off', df_exchange_on: 'off', hp_er03_restart: 'off' },
        dhw: { showerForce: enabled }, heatCurve: { p23: 38, p24: 4, at: now - 3600000 },
        dhwLastEnd: now - 5 * MIN, showerHistory: history
    }) }, { now });
    const d = node.context.get('dhw');
    Object.assign(d, { state: 'HEATING', since: now - 3600000, outAvg: 1, outS: [[now - MIN, 1]], lastEnd: now - 5 * MIN });
    node.context.set('lastDefrost', now - 3600000);
    node.context.set('shower', { samples: [[now - 2 * MIN, 50], [now - MIN, 50]],
        lastValve: false, valveAt: now - 10 * MIN, episode: null, demand: null, dropC: null });
    if (motion) node.flow.set('bathroomMotion', { source: 'local', value: 'pir', t: now - 1000, seen: now - 1000, lastMotionAt: now - 1000 });
    function tick(t = now, over = {}, valve = false, bypass = false, observedAt = t) {
        node.flow.set('heatPump', {
            hp: { state: 'CONNECTED', lastData: t, dps: Object.assign({
                1: true, 2: 'mute', 15: 0, 101: 32, 102: 35, 103: 1, 104: 60, 108: 49, 112: 3, 115: 60, 116: 550,
                125: 35, 132: '1', 133: 38, 134: 4
            }, over), dpObservedAt: Object.fromEntries([2, 132, 133, 134].map(dp => [dp, observedAt])) },
            valve: { state: 'CONNECTED', lastData: t, dps: { 1: valve }, dpObservedAt: { 1: observedAt } },
            bypass: { state: 'CONNECTED', lastData: t, dps: { 1: bypass } }
        });
        return node.run({ topic: 'tick' }, { now: t });
    }
    return { node, tick };
}

test('local PIR bridge rejects cached/merged motion and retains the positive timestamp after clear', () => {
    const node = loadNode('46 Heat pump local sensors.js');
    const reading = (t, fields) => node.run({ payload: JSON.stringify({
        kind: 'reading', id: 'bfaf117b85c74f0e4cyniz', role: 'dev', t, ...fields
    }) + '\n' }, { now: t });
    reading(NOW, { cached: true, reportedDps: { 101: 'pir' } });
    reading(NOW, { cached: false, dps: { 101: 'pir' }, reportedDps: { 102: 'high' } });
    reading(NOW, { cached: false, dps: { 101: 'pir' } });
    assert.equal(node.flow.get('bathroomMotion'), undefined);
    reading(NOW + 1000, { cached: false, reportedDps: { 101: 'pir' } });
    reading(NOW + 41000, { cached: false, reportedDps: { 101: 'none' } });
    assert.deepEqual(node.flow.get('bathroomMotion'), {
        id: 'bfaf117b85c74f0e4cyniz', t: NOW + 41000, seen: NOW + 41000, value: 'none', source: 'local', lastMotionAt: NOW + 1000
    });
});

test('recorder includes exact motion time and shower demand in the existing delta dataset', () => {
    const node = loadNode('36 Record heat pump data.js');
    node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: NOW, dps: { 108: 49 } } });
    node.flow.set('bathroomMotion', { value: 'none', t: NOW, lastMotionAt: NOW - 40000, source: 'local' });
    node.flow.set('dhwView', { at: NOW, shower: { state: 'requested', enabled: true, requested: true, dropC: 1, expectedAt: NOW + 30 * MIN } });
    const payload = node.run({}, { now: NOW }).result[0].payload.trim().split('\n');
    const columns = payload[0].split('cols=')[1].split(',');
    const values = Object.fromEntries(columns.map((key, i) => [key, payload[1].split(',')[i]]));
    assert.equal(values.motion_state, 'none');
    assert.equal(values.motion_at_ms, String(NOW - 40000));
    assert.equal(values.motion_report_ms, String(NOW));
    assert.equal(values.shower_control_ms, String(NOW));
    assert.equal(values.shower_demand, '1');
    assert.equal(values.shower_drop_c, '1');
    node.flow.get('dhwView').shower.dropC = null;
    const delta = node.run({}, { now: NOW + 30000 }).result[0].payload.trim().split(',');
    assert.equal(delta[columns.indexOf('shower_drop_c')], 'unknown', 'empty delta cells must not carry an old drop across an excluded period');
});

test('recorder clears the tank-drop field when the shower model disappears', () => {
    const node = loadNode('36 Record heat pump data.js');
    node.flow.set('heatPump', { hp: { state: 'CONNECTED', lastData: NOW, dps: { 108: 49 } } });
    node.flow.set('dhwView', { at: NOW, shower: { dropC: 2 } });
    const first = node.run({}, { now: NOW }).result[0].payload.trim().split('\n');
    const columns = first[0].split('cols=')[1].split(',');
    node.flow.set('dhwView', undefined);
    const delta = node.run({}, { now: NOW + 30000 }).result[0].payload.trim().split(',');
    assert.equal(delta[columns.indexOf('shower_drop_c')], 'unknown');
});

test('fresh motion and the first 1 C tank fall start immediately despite cycle interval and hysteresis', () => {
    const { node, tick } = controller();
    tick();
    const d = node.context.get('dhw');
    assert.equal(d.state, 'STOP');
    assert.equal(d.showerStart.type, 'drop');
    assert.match(d.showerStart.reason, /local motion/);
    assert.equal(node.context.get('settings').dhwLastEnd, NOW - 5 * MIN);
});

test('without recent local motion, only a stronger 2 C fall requests early hot-water heating', () => {
    const small = controller({ motion: false });
    small.tick();
    assert.equal(small.node.context.get('dhw').state, 'HEATING');
    const strong = controller({ motion: false });
    strong.tick(NOW, { 108: 48 });
    assert.equal(strong.node.context.get('dhw').state, 'STOP');
    assert.match(strong.node.context.get('dhw').showerStart.reason, /2 °C/);
    const cloud = controller({ motion: false });
    cloud.node.flow.set('bathroomMotion', { source: 'cloud', lastMotionAt: NOW - 1000 });
    cloud.tick();
    assert.equal(cloud.node.context.get('dhw').state, 'HEATING');
});

test('disabled assistance and already hot tanks do not force a cycle', () => {
    const disabled = controller({ enabled: false });
    disabled.tick();
    assert.equal(disabled.node.context.get('dhw').state, 'HEATING');
    const hot = controller();
    hot.tick(NOW, { 108: 50 });
    assert.equal(hot.node.context.get('dhw').state, 'HEATING');
});

test('early preparation requires at least a 1 C deficit at the exact boundary', () => {
    for (const [tank, expected] of [[49.01, 'HEATING'], [49, 'STOP'], [48.99, 'STOP']]) {
        const { node, tick } = controller({ motion: false });
        node.context.get('shower').demand = { id: 'preheat-boundary', type: 'preheat', until: NOW + 10 * MIN, reason: 'learned window' };
        for (let i = 0; i < 8 && node.context.get('dhw').state === 'HEATING'; i++) tick(NOW + i * 10000, { 108: tank });
        assert.equal(node.context.get('dhw').state, expected, String(tank));
        if (expected === 'HEATING') assert.match(node.context.get('dhw').why, /shower minimum 1/);
        assert.equal(node.flow.get('dhwView').shower.minDeficitC, 1);
    }
});

test('hot deployment supplies opt-in defaults without replacing existing settings', () => {
    const { node, tick } = controller();
    delete node.context.get('settings').dhw.showerForce;
    delete node.context.get('settings').dhw.showerLeadMin;
    tick();
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.equal(node.flow.get('dhwView').cfg.showerForce, false);
    assert.equal(node.flow.get('dhwView').cfg.showerLeadMin, 30);
});

test('shower demand keeps defrost, fault, aborted-cycle and heating-priority gates', () => {
    for (const condition of ['defrost', 'recent', 'season', 'fault', 'blocked', 'heating-lag']) {
        const { node, tick } = controller();
        const over = {};
        if (condition === 'defrost') over[116] = 0;
        if (condition === 'recent') node.context.set('lastDefrost', NOW - MIN);
        if (condition === 'season') node.context.get('settings').defrostStarts = [NOW - 85 * MIN];
        if (condition === 'fault') over[15] = 1;
        if (condition === 'blocked') node.context.get('settings').dhwBlock = { at: NOW - MIN, why: 'Er03' };
        if (condition === 'heating-lag') {
            over[103] = -15; over[108] = 38;
            Object.assign(node.context.get('dhw'), { outAvg: -15, outS: [[NOW - MIN, -15]],
                lagS: Array.from({ length: 21 }, (_, i) => [NOW - (20 - i) * MIN, -4]) });
        }
        tick(NOW, over);
        assert.equal(node.context.get('dhw').state, 'HEATING', condition);
    }
    const cold = controller();
    Object.assign(cold.node.context.get('dhw'), { outAvg: -15, outS: [[NOW - MIN, -15]], lagS: [] });
    cold.tick(NOW, { 103: -15, 108: 38 });
    assert.equal(cold.node.context.get('dhw').state, 'STOP', 'only the 3 h cold interval may be bypassed');
});

test('stale HP data cannot force heating from a pending demand', () => {
    const { node, tick } = controller();
    tick();
    node.context.get('dhw').state = 'HEATING';
    node.context.get('shower').demand = { id: 'pending', type: 'drop', until: NOW + MIN, reason: 'test' };
    node.flow.get('heatPump').hp.lastData = NOW - 10 * MIN;
    node.run({ topic: 'tick' }, { now: NOW + 1000 });
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.match(node.context.get('dhw').waitNote, /stale/);
});

test('missing tank or safety measurements never become a zero-temperature forced start', () => {
    for (const dp of [108, 101, 102, 103, 104, 112, 115, 116]) {
        const { node, tick } = controller({ motion: false });
        tick(NOW, { 108: 50 });
        node.context.get('shower').demand = { id: 'pending', type: 'drop', until: NOW + MIN, reason: 'test' };
        node.flow.get('heatPump').hp.dps[dp] = null;
        node.run({ topic: 'tick' }, { now: NOW + 1000 });
        assert.equal(node.context.get('dhw').state, 'HEATING', String(dp));
        assert.match(node.context.get('dhw').why, /valid tank|valid cycle/, String(dp));
    }
});

test('forced starts require boolean valve and bypass readings, not just a fresh connection', () => {
    for (const role of ['valve', 'bypass']) {
        for (const value of [null, undefined, 0, 'false']) {
            const { node, tick } = controller({ motion: false });
            tick(NOW, { 108: 50 });
            node.context.get('shower').demand = { id: 'pending-relay', type: 'drop', until: NOW + MIN, reason: 'tank drop' };
            node.flow.get('heatPump').hp.dps[108] = 49;
            node.flow.get('heatPump')[role].dps[1] = value;
            node.run({ topic: 'tick' }, { now: NOW + 1000 });
            assert.equal(node.context.get('dhw').state, 'HEATING', role + ': ' + value);
            assert.match(node.context.get('dhw').why, /valid cycle measurements/);
        }
    }
});

test('an invalid relay reading stops an active forced cycle and preserves an unknown bypass', () => {
    for (const role of ['valve', 'bypass']) {
        const { node, tick } = controller();
        tick();
        node.flow.get('heatPump')[role].dps[1] = null;
        const call = node.run({ topic: 'tick' }, { now: NOW + 1000 });
        assert.equal(node.context.get('dhw').state, 'HEATING', role);
        assert.equal(node.context.get('settings').dhwBlock, null);
        if (role === 'bypass') {
            assert.ok(!node.context.get('queue').some(e => e.role === 'bypass' && e.set === false));
            assert.ok(!call.sent.some(arr => arr?.[3]?.payload?.set === false));
        }
    }
});

function stopWarnings(node) {
    return node.context.get('log').filter(e => e.text.startsWith('forced cycle safety stop pending: '));
}

test('forced-cycle guard preserves stop decisions and reports the first failing check', () => {
    const cases = [
        ...['hp', 'valve', 'bypass'].flatMap(role => [
            [role + '-unavailable', devices => delete devices[role]],
            [role + '-stale', devices => { devices[role].lastData = NOW - 10 * MIN; }]
        ]),
        ['tank-invalid', ({ hp }) => { hp.dps[108] = null; }],
        ...[15, 101, 102, 103, 104, 112, 115, 116, 132, 133, 134].map(dp =>
            ['cycle-dp-invalid', ({ hp }) => { hp.dps[dp] = null; }]),
        ...['valve', 'bypass'].map(role => ['relay-invalid', devices => { devices[role].dps[1] = 'false'; }]),
        [null, ({ hp }) => { hp.dps[116] = 0; hp.dps[115] = 20; }]
    ];
    for (const [reason, change] of cases) {
        const { node, tick } = controller();
        tick();
        assert.ok(node.context.get('dhw').showerStart);
        change(node.flow.get('heatPump'));
        node.run({ topic: 'tick' }, { now: NOW + 1000 });
        const warnings = stopWarnings(node);
        assert.equal(warnings.length, reason ? 1 : 0, reason);
        if (reason) assert.equal(warnings[0].text.split(' ')[5], reason);
        else assert.ok(node.context.get('dhw').showerStart);
    }
});

test('first safety snapshot is persisted once per latch and captured again after reset', () => {
    const { node, tick } = controller();
    tick();
    const { run, state: phase } = node.context.get('dhw');
    const devices = node.flow.get('heatPump');
    devices.valve.lastData = NOW - 10 * MIN;
    devices.hp.dps[102] = '35';
    const at = NOW + 1000;
    const first = node.run({ topic: 'tick' }, { now: at });
    const [warning] = stopWarnings(node);
    assert.equal(warning.t, at);
    assert.deepEqual(JSON.parse(warning.text.split(' valve-stale ')[1]), {
        run, phase,
        hp: { state: 'CONNECTED', ageMs: 1000, dp: {
            15: 0, 101: 32, 102: '35', 103: 1, 104: 60, 108: 49, 112: 3, 115: 60, 116: 550, 132: '1', 133: 38, 134: 4
        }, missingDp: [] },
        valve: { state: 'CONNECTED', ageMs: 10 * MIN + 1000, dp: { 1: false }, missingDp: [] },
        bypass: { state: 'CONNECTED', ageMs: 1000, dp: { 1: false }, missingDp: [] }
    });
    const persisted = first.sent.map(arr => arr?.[5]).find(msg => msg?.event === warning);
    assert.deepEqual(JSON.parse(persisted.payload), warning);
    devices.hp.state = 'DISCONNECTED';
    node.run({ topic: 'tick' }, { now: at + 1000 });
    assert.deepEqual(stopWarnings(node), [warning]);

    tick(at + 2000);
    const d = node.context.get('dhw');
    assert.equal(d.showerSafetyStopRequested, false);
    Object.assign(d, { showerStart: at + 2000, run: 'next-shower', state: 'RAMP' });
    node.flow.get('heatPump').hp.state = 'DISCONNECTED';
    node.run({ topic: 'tick' }, { now: at + 3000 });
    const warnings = stopWarnings(node);
    assert.equal(warnings.length, 2);
    assert.equal(warnings[0].run, 'next-shower');
    assert.match(warnings[0].text, /pending: hp-unavailable /);
});

test('safety warning summarizes raw values and caps the persisted JSON line at 1 KiB', () => {
    const short = 's'.repeat(32);
    const long = 'a'.repeat(33);
    for (const oversized of [false, true]) {
        const { node, tick } = controller();
        tick();
        const { hp, valve, bypass } = node.flow.get('heatPump');
        Object.assign(hp.dps, oversized
            ? Object.fromEntries([15, 101, 102, 103, 104, 108, 112, 115, 116, 132, 133, 134].map(dp => [dp, '\0'.repeat(32)]))
            : { 101: short, 102: long, 103: { hidden: 'object contents' }, 104: ['array contents', 2], 112: null });
        if (oversized) valve.dps[1] = bypass.dps[1] = '\0'.repeat(32);
        const result = node.run({ topic: 'tick' }, { now: NOW + 1000 });
        const [warning] = stopWarnings(node);
        const persisted = result.sent.map(arr => arr?.[5]).find(msg => msg?.event === warning);
        assert.ok(Buffer.byteLength(persisted.payload) <= 1024);
        const snapshot = JSON.parse(warning.text.split(' cycle-dp-invalid ')[1]);
        assert.equal(snapshot.run, warning.run);
        assert.equal(snapshot.hp.state, 'CONNECTED');
        assert.equal(snapshot.hp.ageMs, 1000);
        if (oversized) {
            assert.equal(snapshot.dpOmitted, true);
            assert.equal(snapshot.hp.dp, undefined);
        } else {
            assert.deepEqual(snapshot.hp.dp, {
                15: 0, 101: short, 102: 'a'.repeat(29) + '...', 103: { type: 'object', size: 1 },
                104: { type: 'array', size: 2 }, 108: 49, 112: null, 115: 60, 116: 550, 132: '1', 133: 38, 134: 4
            });
            assert.deepEqual(snapshot.valve.dp, { 1: false });
        }
    }
});

test('a disconnected or stale forced cycle cancels queued writes and latches restoration until recovery', () => {
    for (const role of ['hp', 'valve', 'bypass']) {
        const { node, tick } = controller();
        const first = tick();
        const { run, state: phase } = node.context.get('dhw');
        delete node.flow.get('heatPump').hp.dps[102];
        node.flow.get('heatPump')[role].state = role === 'valve' ? 'CONNECTED' : 'DISCONNECTED';
        if (role === 'valve') node.flow.get('heatPump').valve.lastData = NOW - 10 * MIN;
        node.context.get('queue').push({ run, rule: 'dhw', role: 'valve', dps: 1, set: true, text: 'old valve ON' });
        const stopped = node.run({ topic: 'tick' }, { now: NOW + 10000 });
        const reason = role + (role === 'valve' ? '-stale' : '-unavailable');
        const snapshot = JSON.parse(stopWarnings(node)[0].text.split(` ${reason} `)[1]);
        assert.equal(snapshot.run, run);
        assert.equal(snapshot.phase, phase);
        assert.equal(snapshot[role].state, role === 'valve' ? 'CONNECTED' : 'DISCONNECTED');
        assert.equal(snapshot[role].ageMs, (role === 'valve' ? 10 * MIN : 0) + 10000);
        assert.equal(snapshot.hp.dp[108], 49);
        assert.deepEqual(snapshot.hp.missingDp, [102]);
        assert.ok(!stopped.sent.some(arr => arr?.[4]), 'no command while a device is unavailable or stale');
        assert.equal(node.context.get('dhw').showerSafetyStopRequested, true, role);
        assert.equal(node.flow.get('dhwView').shower.state, 'stopping');
        assert.ok(!node.context.get('queue').some(e => e.run === run));
        node.context.get('queue').push({ run, rule: 'dhw', role: 'valve', dps: 1, set: true, text: 'late old write' });
        first.timers.find(timer => timer.ms === 1500).cb();
        assert.ok(!first.sent.some(arr => arr?.[4]?.payload?.set === true), 'cancelled run cannot dispatch a late write');
        const recovered = tick(NOW + 20000);
        assert.equal(node.context.get('dhw').state, 'HEATING');
        assert.equal(node.context.get('dhw').showerSafetyStopRequested, false);
        assert.equal(node.context.get('settings').dhwBlock, null);
        assert.ok(recovered.sent.some(arr => arr?.[4]?.payload?.set === false) ||
            node.context.get('queue').some(e => e.role === 'valve' && e.set === false));
    }
});

test('confirmed motion-correlated drops learn a window only on three distinct days', () => {
    const now = new Date(2026, 10, 13, 19, 50).getTime();
    const history = [9, 10, 11].map(day => ({
        at: new Date(2026, 10, day, 20, 15).getTime(), motionAt: new Date(2026, 10, day, 20, 10).getTime(), dropC: 2
    }));
    const warm = controller({ now, motion: false, history });
    for (let i = 0; i < 8 && warm.node.context.get('dhw').state === 'HEATING'; i++) warm.tick(now + i * 10000);
    assert.equal(warm.node.context.get('dhw').state, 'STOP');
    assert.equal(warm.node.context.get('dhw').showerStart.type, 'preheat');
    assert.equal(warm.node.flow.get('dhwView').shower.evidenceDays, 3);
    const paused = controller({ now, motion: false, enabled: false, history });
    paused.tick(now);
    assert.equal(paused.node.flow.get('dhwView').shower.expectedAt, new Date(2026, 10, 13, 20, 15).getTime());
    assert.equal(paused.node.flow.get('dhwView').shower.state, 'paused');
    assert.equal(paused.node.context.get('shower').demand, null);
    for (const bad of [history.slice(0, 2), history.map(e => ({ ...e, at: history[0].at })), history.map(e => ({ ...e, cancelled: true }))]) {
        const wait = controller({ now, motion: false, history: bad });
        for (let i = 0; i < 8; i++) wait.tick(now + i * 10000);
        assert.equal(wait.node.context.get('dhw').state, 'HEATING');
        assert.equal(wait.node.flow.get('dhwView').shower.expectedAt, 0);
    }
});

test('a served preheat window is not started again after settings are reloaded', () => {
    const now = new Date(2026, 10, 13, 19, 50).getTime();
    const history = [9, 10, 11].map(day => ({
        at: new Date(2026, 10, day, 20, 15).getTime(), motionAt: new Date(2026, 10, day, 20, 10).getTime(), dropC: 2
    }));
    const { node, tick } = controller({ now, motion: false, history });
    for (let i = 0; i < 8 && node.context.get('dhw').state === 'HEATING'; i++) tick(now + i * 10000);
    const settings = JSON.parse(JSON.stringify(node.context.get('settings')));
    Object.assign(node.context.get('dhw'), { state: 'HEATING', showerStart: null });
    node.run({ topic: 'load', payload: JSON.stringify(settings) }, { now: now + MIN });
    for (let i = 0; i < 8; i++) tick(now + MIN + i * 10000);
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.equal(node.flow.get('dhwView').shower.requested, false);
});

test('learning requires actual 2 C correlated loss, not a motion event or an ordinary 1 C fall', () => {
    const { node, tick } = controller({ enabled: false });
    tick();
    assert.equal(node.context.get('settings').showerHistory.length, 0);
    tick(NOW + 10000, { 108: 48 });
    assert.equal(node.context.get('settings').showerHistory.length, 1);
    assert.equal(node.context.get('settings').showerHistory[0].dropC, 2);
    const missing = controller({ enabled: false, motion: false });
    missing.tick(NOW, { 108: 48 });
    assert.equal(missing.node.context.get('settings').showerHistory.length, 0);
});

test('stop removes only forced queued writes, restores heating, and supersedes old verification', () => {
    const { node, tick } = controller();
    const first = tick();
    const d = node.context.get('dhw'), run = d.run;
    node.context.get('queue').push({ run, rule: 'dhw', role: 'valve', dps: 1, set: true, text: 'pending valve ON' },
        { run: 'separate', rule: 'other', role: 'hp', dps: 125, set: 35, text: 'unrelated write' });
    node.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: false } }, { now: NOW + 1000 });
    assert.equal(node.context.get('settings').modes.dhw, 'live');
    assert.equal(node.context.get('settings').dhw.showerForce, false);
    assert.ok(node.context.get('queue').some(e => e.run === 'separate'));
    assert.ok(!node.context.get('queue').some(e => e.run === run));
    tick(NOW + 10000);
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.ok(node.context.get('queue').some(e => e.role === 'valve' && e.set === false), 'restore even if valve ON was not acknowledged');
    assert.ok(node.context.get('queue').some(e => e.role === 'hp' && e.dps === 133 && e.set === 38));
    first.timers.find(t => t.ms === 15000).cb();
    assert.ok(node.context.get('log').some(e => e.text.includes('verification superseded')));
});

test('rapid re-enable cannot retract an operator stop already requested', () => {
    const { node, tick } = controller();
    tick();
    node.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: false } }, { now: NOW + 1000 });
    node.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: true } }, { now: NOW + 2000 });
    assert.equal(node.flow.get('dhwView').shower.state, 'stopping');
    tick(NOW + 10000);
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.equal(node.context.get('dhw').showerStart, null);
});

test('node restart drops stale shower slopes and pending requests', () => {
    const init = loadNode('40 Heat pump automations.init.js');
    init.context.set('shower', { samples: [[NOW - MIN, 50]], episode: { at: NOW - MIN }, demand: { until: NOW + MIN } });
    init.run({}, { now: NOW });
    assert.deepEqual(init.context.get('shower'), { samples: [], episode: null, demand: null });
});

test('stop does not disable active defrost bypass or abort ordinary DHW', () => {
    const defrost = controller();
    defrost.tick();
    defrost.node.context.get('dhw').state = 'DEFROST_DHW';
    defrost.node.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: false } }, { now: NOW + 1000 });
    defrost.tick(NOW + 10000, { 116: 0 }, false, true);
    assert.equal(defrost.node.context.get('dhw').state, 'HEATING');
    assert.ok(!defrost.node.context.get('queue').some(e => e.role === 'bypass' && e.set === false));
    const ordinary = controller();
    Object.assign(ordinary.node.context.get('dhw'), { state: 'DHW', live: true, since: NOW - MIN, startAt: NOW - MIN,
        p23Cmd: 30, p24Cmd: 12, rampAt: NOW, dhwMs: MIN, showerStart: null });
    ordinary.node.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: false } }, { now: NOW });
    ordinary.tick(NOW + 1000, {}, true);
    assert.equal(ordinary.node.context.get('dhw').state, 'DHW');
});

test('lost measurements abort a forced cycle without sending stale boiler writes', () => {
    const { node, tick } = controller();
    tick();
    const run = node.context.get('dhw').run;
    node.context.get('queue').push({ run, rule: 'dhw', role: 'valve', dps: 1, set: true, text: 'old valve ON' });
    const stopped = tick(NOW + 10000, { 108: null, 116: null }, false, true);
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.equal(node.context.get('settings').dhwBlock, null);
    assert.equal(node.context.get('settings').modes.dhw, 'live');
    assert.equal(node.context.get('settings').dhwLastEnd, NOW + 10000);
    assert.ok(node.context.get('log').some(e => e.kind === 'warn' && e.text.includes('lost valid cycle measurements')));
    assert.ok(!node.context.get('queue').some(e => e.run === run));
    assert.ok(node.context.get('queue').some(e => e.role === 'valve' && e.set === false));
    assert.ok(!node.context.get('queue').some(e => e.role === 'bypass' && e.set === false));
    node.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: false } }, { now: NOW + 11000 });
    const resumeAt = NOW + 60 * MIN + 10000;
    stopped.timers.find(timer => timer.ms === MIN).cb();
    for (let i = 0; i < 8 && node.context.get('dhw').state === 'HEATING'; i++) tick(resumeAt + i * 10000, { 108: 46 });
    assert.equal(node.context.get('dhw').state, 'STOP', 'ordinary DHW resumes after its normal interval without a manual reset');
    assert.equal(node.context.get('dhw').showerStart, null);
});

const restoreFlag = 'dhw-restore-status';
const restoreMaster = 'f9401d06a4a3fc82d8e605362e881ec3f0d4c7b6';
const restoreGoldenPath = path.join(__dirname, 'fixtures', 'dhw-restore-master-f9401d06.json');
const restoreScenarios = ['confirmed', 'failed', 'defrost'];

function pendingRestore(controller) {
    Object.assign(controller.node.context.get('dhw'), {
        state: 'DHW', live: true, run: 'shower', startAt: NOW - MIN,
        showerStart: { type: 'manual' }, showerStopRequested: true
    });
}

function setCommands(call) {
    return call.sent.flatMap(outputs => [1, 3, 4].flatMap(port =>
        outputs?.[port]?.payload?.operation === 'SET' ? [[port, outputs[port].payload]] : []));
}

function replayRestore(scenario, enabled, source) {
    const { node, tick } = controller({ motion: false, source });
    node.global.set('featureFlags', { [restoreFlag]: { enabled } });
    pendingRestore({ node });
    const collector = loadNode('34 Heat pump state.js', undefined, node.flow);
    const feedback = (role, dps, now) => collector.run({ topic: role, payload: { data: { dps } } },
        { now, global: node.global });
    const frames = [];
    const defrost = scenario === 'defrost';
    const capture = call => {
        for (const timer of call.timers) if (timer.ms === 1500) timer.cb();
        const { restore, ...view } = node.flow.get('dhwView');
        const outputHash = createHash('sha256').update(JSON.stringify([call.result, call.sent])).digest('hex');
        frames.push({ restore, view, writes: setCommands(call), outputHash });
    };
    capture(tick(NOW, { 2: 'smart', 132: '0', 133: 20, 134: 12 }, true, !defrost));
    const at = NOW + 10000;
    if (scenario !== 'failed') {
        feedback('valve', { 1: false }, at);
        feedback('hp', { 2: 'mute', 132: '1', 133: 20, 134: 4 }, at);
    }
    capture(tick(at, defrost ? { 116: 0 } : { 133: 20 }, false, defrost,
        scenario === 'failed' ? NOW : at));
    if (scenario !== 'failed') feedback('hp', { 133: 38 }, NOW + 14000);
    // Same value re-reported after the deadline, before the next verifier.
    feedback('valve', { 1: false }, NOW + 20000);
    feedback('hp', { 2: 'mute', 132: '1', 133: 38, 134: 4 }, NOW + 20000);
    capture(tick(NOW + 20000, defrost ? { 116: 0 } : {}, false, defrost));
    const model = loadNode('34 Heat pump state.js');
    model.flow.set('dhwView', node.flow.get('dhwView'));
    model.run({ topic: 'hp', payload: { data: { dps: { 108: 49 } } } }, { now: NOW + 20000 }).timers[0].cb();
    assert.deepEqual(model.flow.get('heatPumpModel').dhwChart.restore, frames[2].restore);
    return frames;
}

function goldenRestoreFrames(frames) {
    return frames.map(({ view, writes, outputHash }) => {
        const status = view.status;
        if (status.kind === 'defrost') {
            assert.equal(status.text, 'Defrost since ' + new Date(status.since).toTimeString().slice(0, 5));
            view = { ...view, status: { ...status, text: 'Defrost since ' + new Date(status.since).toISOString().slice(11, 16) + ' UTC' } };
        }
        return { view, writes, outputHash };
    });
}

// Regenerate from the pinned origin/master Node-RED function, never from the working tree:
// node tests/shower-dhw.test.js --regenerate-restore-golden
if (process.argv.includes('--regenerate-restore-golden')) {
    const flows = JSON.parse(execFileSync('git', ['show', `${restoreMaster}:flows.json`],
        { encoding: 'utf8', maxBuffer: 8 << 20 }));
    // The exported node's perf wrapper needs a clock, not the host process.
    const source = 'const __perfProcess = { hrtime: { bigint: () => 0n } };\n' +
        flows.find(node => node.type === 'function' && node.name === 'Heat pump automations').func;
    const rows = restoreScenarios.map(scenario => `    "${scenario}": [\n` +
        goldenRestoreFrames(replayRestore(scenario, false, source)).map(frame => '      ' + JSON.stringify(frame)).join(',\n') + '\n    ]');
    fs.writeFileSync(restoreGoldenPath, `{\n  "originMaster": "${restoreMaster}",\n  "scenarios": {\n${rows.join(',\n')}\n  }\n}\n`);
}

for (const scenario of restoreScenarios) {
    test(`DHW restore ${scenario}: master frames with flag off and identical writes with flag on`, () => {
        const off = replayRestore(scenario, false);
        const on = replayRestore(scenario, true);
        assert.deepEqual(JSON.parse(JSON.stringify(goldenRestoreFrames(off))), require(restoreGoldenPath).scenarios[scenario]);
        const unchanged = ({ view, writes }) => ({ view, writes });
        assert.deepEqual(on.map(unchanged), off.map(unchanged));
        assert.ok(off.every(frame => frame.restore === undefined));
        assert.equal(on[0].view.state, 'HEATING');
        assert.notEqual(on[0].view.shower.state, 'stopping');
        assert.deepEqual(on[0].restore, { at: NOW, valve: 'pending', curve: 'pending', dp2: 'pending' });
        assert.ok(on[0].writes.some(([port, payload]) => port === 4 && payload.set === false));
        assert.ok(on[0].writes.some(([port, payload]) => port === 1 && payload.dps === 2 && payload.set === 'mute'));
        const expected = scenario === 'failed' ? 'failed' : 'confirmed';
        assert.deepEqual(on[2].restore, { at: NOW, valve: expected, curve: expected, dp2: expected });
        if (scenario === 'failed') assert.equal(on[1].restore.dp2, 'pending', 'cached matching DP 2 is not confirmation');
        if (scenario === 'confirmed') {
            assert.deepEqual(on[1].restore, { at: NOW, valve: 'confirmed', curve: 'pending', dp2: 'confirmed' });
        }
        if (scenario === 'defrost') {
            assert.equal(on[0].view.outHeld, false);
            assert.equal(on[1].view.outHeld, true, 'defrost starts after restore was pending');
            assert.equal(on[1].restore.curve, 'pending');
            assert.ok(on.slice(1).every(frame => !frame.writes.some(([port, payload]) => port === 3 && payload.set === false)));
        }
    });
}

test('controller off reports not attempted despite fresh matching valve feedback', () => {
    const fixture = controller({ motion: false });
    const { node, tick } = fixture;
    node.global.set('featureFlags', { [restoreFlag]: { enabled: true } });
    pendingRestore(fixture);
    node.run({ topic: 'ui', payload: { action: 'mode', id: 'dhw', mode: 'off' } }, { now: NOW });
    assert.deepEqual(setCommands(tick(NOW + 1000)), []);
    assert.deepEqual(node.flow.get('dhwView').restore, {
        at: NOW + 1000, valve: 'not attempted', curve: 'not attempted', dp2: null
    });
});

test('a same-millisecond read-back confirms a dispatched DHW restore write', () => {
    const fixture = controller({ motion: false });
    const { node, tick } = fixture;
    node.global.set('featureFlags', { [restoreFlag]: { enabled: true } });
    pendingRestore(fixture);
    const issued = tick(NOW, { 2: 'smart' }, true);
    assert.deepEqual(setCommands(issued)[0], [4, { operation: 'SET', dps: 1, set: false }]);
    assert.equal(node.flow.get('dhwView').restore.valve, 'pending');

    const collector = loadNode('34 Heat pump state.js', undefined, node.flow);
    collector.run({ topic: 'valve', payload: { data: { dps: { 1: false } } } },
        { now: NOW, global: node.global });
    const refreshed = node.run({ topic: 'ui', payload: { action: 'refresh' } }, { now: NOW });
    assert.equal(refreshed.result[0].payload.dhw.restore.valve, 'confirmed');
});

test('a late queued restore gets a full feedback window after actual dispatch', () => {
    const fixture = controller({ motion: false });
    const { node, tick } = fixture;
    node.global.set('featureFlags', { [restoreFlag]: { enabled: true } });
    pendingRestore(fixture);
    node.context.set('pumping', true);
    node.context.set('pumpAt', NOW);
    assert.deepEqual(setCommands(tick(NOW, { 2: 'smart' }, true)), []);

    const late = NOW + 80000;
    const refreshed = node.run({ topic: 'ui', payload: { action: 'refresh' } }, { now: late });
    assert.equal(refreshed.result[0].payload.dhw.restore.valve, 'pending');

    const released = tick(late + 1000, { 2: 'smart' }, true);
    assert.deepEqual(setCommands(released)[0], [4, { operation: 'SET', dps: 1, set: false }]);
    for (const timer of released.timers) if (timer.ms === 1500) timer.cb();
    assert.equal(node.flow.get('dhwView').restore.valve, 'pending');

    const collector = loadNode('34 Heat pump state.js', undefined, node.flow);
    collector.run({ topic: 'valve', payload: { data: { dps: { 1: false } } } },
        { now: late + 5000, global: node.global });
    tick(late + 6000, { 2: 'smart' });
    assert.equal(node.flow.get('dhwView').restore.valve, 'confirmed');
    assert.equal(node.flow.get('dhwView').restore.dp2, 'not sent', 'expired DP 2 lease was dropped without a SET');
    assert.ok(!setCommands(released).some(([port, payload]) => port === 1 && payload.dps === 2));
});

test('restarting during a pending restore clears the published view and chart', () => {
    const fixture = controller({ motion: false });
    const { node, tick } = fixture;
    node.global.set('featureFlags', { [restoreFlag]: { enabled: true } });
    pendingRestore(fixture);
    tick(NOW, { 2: 'smart', 133: 20, 134: 12 }, true);
    const chart = loadNode('34 Heat pump state.js', undefined, node.flow);
    const publish = now => {
        chart.run({ topic: 'hp', payload: { data: { dps: { 108: 49 } } } }, { now }).timers[0].cb();
        return chart.flow.get('heatPumpModel').dhwChart;
    };
    assert.equal(publish(NOW + 1000).restore.valve, 'pending');
    loadNode('40 Heat pump automations.init.js', undefined, node.flow)
        .run({}, { now: NOW + 2000, context: node.context });
    assert.equal(node.flow.get('dhwView').restore, undefined);
    assert.equal(publish(NOW + 3000).restore, undefined);
    tick(NOW + 10000);
    assert.equal(node.flow.get('dhwView').restore, undefined);
});

test('ordinary DHW never escalates power without a valid supply reading', () => {
    for (const mode of ['mute', 'smart']) {
        for (const supply of [undefined, null, '']) {
            const { node, tick } = controller({ enabled: false, motion: false });
            node.context.get('settings').dhw.allowPowerful = true;
            Object.assign(node.context.get('dhw'), { state: 'DHW', live: true, run: 'ordinary', since: NOW - MIN,
                startAt: NOW - 12 * MIN, p23Cmd: 30, p24Cmd: 12, rampAt: NOW, dhwMs: 12 * MIN,
                prog: { t: NOW - 10 * MIN, sup: 40 }, showerStart: null });
            const call = tick(NOW, { 2: mode, 102: supply }, true);
            assert.equal(node.context.get('dhw').state, 'DHW');
            assert.ok(!call.sent.some(arr => arr?.some?.(msg => msg?.payload?.operation === 'SET' && msg.payload.dps === 2)));
            assert.ok(!node.context.get('queue').some(e => e.role === 'hp' && e.dps === 2));
            assert.ok(Number.isNaN(node.context.get('dhw').prog.sup));
        }
    }
});

test('heating-lag history excludes a missing supply instead of interpreting it as zero', () => {
    for (const supply of [undefined, null]) {
        const { node, tick } = controller({ enabled: false, motion: false });
        tick(NOW, { 102: supply });
        assert.deepEqual(node.context.get('dhw').lagS, []);
    }
});

test('genuine Er03 still blocks a forced DHW cycle until allowed again', () => {
    const { node, tick } = controller();
    tick();
    node.context.get('dhw').state = 'DHW';
    tick(NOW + 10000, { 15: 1 }, true);
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.match(node.context.get('settings').dhwBlock.why, /Er03/);
});

test('lost measurements during Test-mode shower DHW never affect the real cooldown', () => {
    const { node, tick } = controller({ mode: 'dry' });
    tick();
    const lastEnd = node.context.get('settings').dhwLastEnd;
    const call = tick(NOW + 10000, { 108: null });
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.equal(node.context.get('settings').dhwLastEnd, lastEnd);
    assert.equal(node.context.get('settings').dhwBlock, null);
    assert.ok(!call.sent.some(arr => arr?.some?.(msg => msg?.payload?.operation === 'SET')));
});

test('stop of a Test-mode forced cycle performs no real write or real-cycle cooldown update', () => {
    const { node, tick } = controller({ mode: 'dry' });
    tick();
    assert.equal(node.flow.get('dhwView').shower.state, 'test');
    const lastEnd = node.context.get('settings').dhwLastEnd;
    node.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: false } }, { now: NOW + 1000 });
    const call = tick(NOW + 10000);
    assert.equal(node.context.get('dhw').state, 'HEATING');
    assert.equal(node.context.get('settings').dhwLastEnd, lastEnd);
    assert.ok(!call.sent.some(arr => arr?.some?.(msg => msg?.payload?.operation === 'SET')));
});

test('UI stop is immediate without confirmation and the command bridge preserves false', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '35 Heat pump page.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
    const messages = [];
    const scope = { msg: { payload: { dhwChart: { cfg: {}, shower: { enabled: true } } } },
        $watch() {}, $on() {}, send: msg => messages.push(msg) };
    new Function('scope', 'document', 'confirm', 'setTimeout', 'clearTimeout', source)(
        scope, new EventTarget(), () => { throw new Error('Stop must not ask for confirmation'); }, () => 1, () => {}
    );
    scope.hpShowerForce(false);
    assert.deepEqual(messages[0], { topic: 'ui', payload: { action: 'dhwShowerForce', on: false } });
    const bridge = loadNode('37 Heat pump command.js');
    assert.equal(bridge.run(messages[0]).result[3].payload.on, false);
    assert.equal(bridge.run({ topic: 'ui', payload: { action: 'dhwShowerForce', on: 'false' } }).result, null);
});

test('lost shower commands time out independently of model changes, allow retry, and cancel on acknowledgement', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '35 Heat pump page.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
    for (const on of [true, false]) {
        const timers = [], cleared = [], messages = [], watchers = new Map(), handlers = new Map();
        const scope = { msg: { payload: { dhwChart: { shower: { enabled: !on, minDeficitC: 1 } } } },
            $watch: (name, fn) => watchers.set(name, fn), $on: (name, fn) => handlers.set(name, fn),
            $apply: fn => fn(), send: msg => messages.push(msg) };
        new Function('scope', 'document', 'confirm', 'setTimeout', 'clearTimeout', source)(scope, new EventTarget(), () => true,
            (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, id => cleared.push(id));
        scope.hpShowerForce(on);
        assert.equal(scope.hp.showerSent, on);
        watchers.get('msg.payload.dhwChart.cfg.showerForce')(!on);
        assert.equal(scope.hp.showerSent, on, 'unchanged reported boolean must not count as an acknowledgement');
        assert.equal(timers[0].ms, 60000);
        timers[0].fn();
        assert.equal(scope.hp.showerSent, null);
        assert.match(scope.hp.showerError, /not confirmed.*Retry/);
        scope.hpShowerForce(on);
        assert.equal(messages.length, 2);
        assert.equal(scope.hp.showerError, '');
        scope.msg.payload.dhwChart.shower.enabled = on;
        watchers.get('msg.payload.dhwChart.cfg.showerForce')(on);
        assert.equal(scope.hp.showerSent, null);
        assert.ok(cleared.includes(2));
        timers[1].fn();
        assert.equal(scope.hp.showerError, '', 'a stale timeout must not overwrite an acknowledged request');
        scope.hpShowerForce(!on);
        handlers.get('$destroy')();
        assert.ok(cleared.includes(3));
        timers[2].fn();
        assert.equal(scope.hp.showerSent, null);
    }
});

test('the operator can disable new forced starts while a safety restoration is waiting', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '35 Heat pump page.html'), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
    const messages = [];
    const scope = { msg: { payload: { dhwChart: { shower: { enabled: true, state: 'stopping' } } } },
        $watch() {}, $on() {}, send: msg => messages.push(msg) };
    new Function('scope', 'document', 'confirm', 'setTimeout', 'clearTimeout', source)(
        scope, new EventTarget(), () => { throw new Error('Stop must not ask for confirmation'); }, () => 1, () => {}
    );
    scope.hpShowerForce(false);
    assert.equal(messages[0].payload.on, false);
});
