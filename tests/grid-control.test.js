'use strict';
process.env.TZ = 'Europe/Oslo';

const assert = require('node:assert/strict');
const test = require('node:test');
const { loadGrid, loadNode, readSource } = require('./harness');

const { decideGrid, getConstants, sanitizeHighVoltageSettings } = new Function(
    `${readSource('01 Battery + Grid Controller.js').split('\nconst now = new Date();')[0]}
    return { decideGrid, getConstants, sanitizeHighVoltageSettings };`
)();

test('pure control returns setpoint, DVCC, VE.Bus and flags without changing inputs', () => {
    const state = Object.freeze({ manualDischarge: Object.freeze({ active: false }), voltageLimitActive: false, forceChargeLimiterActive: false });
    const base = {
        now: new Date('2026-11-12T23:00:00+01:00'), C: Object.freeze(getConstants()),
        highVoltageSettings: Object.freeze(sanitizeHighVoltageSettings({ enabled: true, start: 55.2, release: 55, full: 55.4 })),
        batteryVoltage: 53, consumedAhDeficit: 200, previousGridSetpoint: 5000,
        hasGridPowerReading: true, storedGridPowerW: 800, gridPowerSignedW: 800,
        storedAcLoadPowerW: 800, storedPvChargerPowerW: 0, solarGenerationW: 0,
        manualDischargeStopVoltage: 52, storedExportGuard: Object.freeze({})
    };
    const night = decideGrid(Object.freeze(base), state);
    assert.deepEqual([night.windowName, night.finalChargeCurrent, night.finalGridSetpoint, night.gridCurrentLimitA], ['NIGHT', 25, 6440, 31]);
    const limited = decideGrid({ ...base, batteryVoltage: 55.4 }, state);
    assert.ok(limited.voltageLimitActive);
    assert.ok(limited.limitFlags.includes('HV'));
    assert.ok(limited.finalChargeCurrent < night.finalChargeCurrent);
    assert.deepEqual(decideGrid(base, state), night);
});

const freshnessInputs = {
    now: new Date('2026-11-12T23:00:00+01:00'), C: getConstants(),
    highVoltageSettings: sanitizeHighVoltageSettings({ enabled: true, start: 55.2, release: 55, full: 55.4, exportGuardEnabled: true }),
    batteryVoltage: 53, consumedAhDeficit: 200, previousGridSetpoint: 5000,
    hasGridPowerReading: true, storedGridPowerW: 800, gridPowerSignedW: 800,
    storedAcLoadPowerW: 1800, storedPvChargerPowerW: 0, solarGenerationW: 0,
    manualDischargeStopVoltage: 52, storedExportGuard: {}, freshGrid: true
};

test('stale AC load pauses manual discharge without cancelling the request', () => {
    const manualDischarge = { active: true };
    const fresh = decideGrid({ ...freshnessInputs, freshLoad: true }, { manualDischarge });
    const staleInputs = { ...freshnessInputs, freshLoad: false };
    const stale = decideGrid(staleInputs, { manualDischarge });
    const ordinary = decideGrid(staleInputs, { manualDischarge: { active: false } });
    assert.equal(fresh.manualDischargeEnabled, true);
    assert.equal(fresh.finalGridSetpoint, 740);
    assert.notEqual(fresh.finalGridSetpoint, ordinary.finalGridSetpoint);
    assert.deepEqual(stale.manualDischarge, manualDischarge);
    assert.equal(stale.manualDischargeEnabled, false);
    assert.equal(stale.finalGridSetpoint, ordinary.finalGridSetpoint);
});

test('stale grid CT neither adjusts nor activates the export guard', () => {
    const state = { manualDischarge: { active: false } };
    const active = { active: true, boostW: 500, since: '2026-11-12T21:59:00.000Z', lastAdjustTs: +freshnessInputs.now - 60000 };
    const inactive = { active: false, boostW: 0, since: '', lastAdjustTs: 0 };
    const inputs = { ...freshnessInputs, gridPowerSignedW: -600, storedGridPowerW: 0, storedExportGuard: active };
    assert.ok(decideGrid(inputs, state).exportGuard.boostW > active.boostW);
    assert.deepEqual([
        decideGrid({ ...inputs, freshGrid: false }, state).exportGuard,
        decideGrid({ ...inputs, freshGrid: false, storedExportGuard: inactive }, state).exportGuard
    ], [active, inactive]);
});

test('live-chart write failure warns without suppressing raw control outputs', () => {
    const now = freshnessInputs.now;
    const tick = fail => {
        const control = loadNode('01 Battery + Grid Controller.js');
        control.run({ topic: 'battery-voltage', payload: 53 }, { now });
        control.run({ topic: 'battery-consumed-ah', payload: -200 }, { now });
        if (fail) {
            const set = control.context.set;
            control.context.set = (key, value) => {
                if (key === 'gridLiveSetpoint') throw new Error('injected live-chart failure');
                set(key, value);
            };
        }
        return control.run({ topic: 'grid-control-tick' }, { now });
    };
    const healthy = tick(false);
    assert.deepEqual(healthy.result.slice(0, 3).map(msg => msg.topic),
        ['charge-current-limit', 'grid-setpoint', 'ac-input-current-limit']);
    const failing = tick(true);
    assert.ok(failing.warnings.some(warning => warning.includes('injected live-chart failure')));
    assert.deepEqual(failing.result.slice(0, 4), healthy.result.slice(0, 4));
    assert.deepEqual(failing.result.slice(10), healthy.result.slice(10));
});

test('legacy budgets and tariff context survive the split, including the first rollover', () => {
    const grid = loadGrid();
    const at = Date.parse('2026-10-25T02:00:00+02:00');
    const last = at + 3597000;
    const key = '2026-10-25 02';
    const budget = usedWh => ({ hourKey: key, usedWh, lastTs: last, startTs: at, fullHourCoverage: true });
    for (const [k, v] of Object.entries({
        batteryVoltage: 53, batteryConsumedAh: 0, gridPowerW: 1200, gridCurrentLimitA: 32,
        hourBudget: budget(1199), acLoadBudget: budget(599), solarBudget: budget(299),
        hourPeak: { hourKey: key, peakW: 1500 }, lastTraceTs: last,
        tariffDay: { dayKey: '2026-10-25', gridWh: 300, peakBillableWh: 210, peakHourKey: '2026-10-25 01' },
        tariffMonth: { monthKey: '2026-10', dayPeaks: { '2026-10-24': 1700 } },
        tariffHistoryState: { monthKey: '2026-10', loadedAt: at, hours: 2 }
    })) grid.context.set(k, v);
    const { result } = grid.run({ topic: 'grid-power', payload: 1200 }, { now: at + 3600000 });
    assert.equal(result[2].topic, 'ac-input-current-limit');
    assert.deepEqual(Object.fromEntries(['hourKey', 'gridWh', 'acWh', 'solarWh', 'peakW'].map(k => [k, result[4].payload[k]])),
        { hourKey: key, gridWh: 1199, acWh: 599, solarWh: 299, peakW: 1500 });
    assert.equal(result[5].payload.tariff.todayGridWh, 1499);
    assert.deepEqual(result[5].payload.tariff.monthTopPeaksWh, [1700, 839]);
    assert.equal(grid.bookkeeping.context.get('hourBudget').hourKey, key + '+0100');
    assert.equal(result[6], null, 'loaded history must not be re-requested');
});

test('control still emits all actuator messages without running Grid bookkeeping', () => {
    const { control } = loadGrid();
    const now = new Date('2026-11-12T23:00:00+01:00');
    const cadence = { topic: 'grid-control-tick' };
    assert.equal(control.run({ topic: 'battery-voltage', payload: 53 }, { now }).result, null);
    const waiting = control.run(cadence, { now });
    assert.match(waiting.status.text, /WAITING FOR BMS/);
    assert.equal(control.run({ topic: 'battery-consumed-ah', payload: -200 }, { now }).result, null);
    const { result } = control.run(cadence, { now });
    assert.deepEqual(result.slice(0, 3).map(m => m.topic), ['charge-current-limit', 'grid-setpoint', 'ac-input-current-limit']);
    assert.deepEqual(result.slice(3, 7), [null, null, null, null]);
    assert.ok(result[7].tick.decision);
    assert.equal(result.length, 12);
    assert.deepEqual(result.slice(10), [null, null]);
    assert.equal(result[8], null);
    assert.match(control.run(cadence, { now }).status.text,
        /NIGHT 6440 W .*25 A DVCC .*31 A AC/);
});

test('grid ticks reuse the Oslo dashboard date within an hour and reset at Oslo midnight', () => {
    let formats = 0;
    const control = loadNode('01 Battery + Grid Controller.js', undefined, undefined, {
        Intl: { DateTimeFormat: class extends Intl.DateTimeFormat {
            constructor(...args) {
                super(...args);
                formats++;
            }
        } }
    });
    const now = Date.parse('2026-03-29T21:59:56Z');
    control.run({ topic: 'battery-voltage', payload: 53 }, { now });
    control.run({ topic: 'battery-consumed-ah', payload: -200 }, { now });
    const tick = time => control.run({ topic: 'grid-control-tick' }, { now: time }).result;
    const first = tick(now);
    assert.equal(first[0].topic, 'charge-current-limit');
    assert.equal(first[1].topic, 'grid-setpoint');
    const dashboard = control.context.get('gridDashboard');
    assert.equal(dashboard.feedbackAlertsDay, '2026-03-29');
    dashboard.feedbackAlerts = 3;
    dashboard.feedbackAlertsTotal = 7;
    tick(now + 2000);
    assert.equal(formats, 1);
    assert.equal(control.context.get('gridDashboard').feedbackAlerts, 3);
    tick(now + 4000);
    assert.equal(formats, 2);
    const midnight = control.context.get('gridDashboard');
    assert.equal(midnight.feedbackAlertsDay, '2026-03-30');
    assert.equal(midnight.feedbackAlerts, 0);
    assert.equal(midnight.feedbackAlertsTotal, 7);
});

test('a failed first bookkeeping tick retries the legacy seed without overwriting stored state', () => {
    const { control, bookkeeping, flow } = loadGrid();
    const now = new Date('2026-11-12T23:15:00+01:00');
    const hourKey = '2026-11-12 23';
    const budget = { hourKey, usedWh: 240, lastTs: +now, startTs: +now - 900000, fullHourCoverage: true };
    const month = { monthKey: '2026-11', dayPeaks: { '2026-11-11': 1700 } };
    control.context.set('hourBudget', budget);
    control.context.set('tariffMonth', month);
    const tick = () => structuredClone(control.run({ topic: 'grid-control-tick' }, { now }).result[7]);
    const set = bookkeeping.context.set;
    bookkeeping.context.set = (key, value) => {
        if (key === 'tariffMonth') throw new Error('injected bookkeeping error');
        set(key, value);
    };
    assert.throws(() => bookkeeping.run(tick()), /injected bookkeeping error/);
    assert.equal(flow.get('gridBookkeepingSeeded'), undefined);
    bookkeeping.context.set = set;
    bookkeeping.context.set('hourBudget', { ...budget, usedWh: 250 });
    const retry = tick();
    assert.deepEqual(retry.tick.legacy.tariffMonth, month);
    bookkeeping.run(retry);
    assert.deepEqual(bookkeeping.context.get('tariffMonth'), month);
    assert.equal(bookkeeping.context.get('hourBudget').usedWh, 250);
    assert.equal(flow.get('gridBookkeepingSeeded'), true);
    assert.equal(tick().tick.legacy, undefined);
});

test('waiting tick retains its bookkeeping shape and the second Oslo 02:00 reasserts the hourly limit once', () => {
    const { control } = loadGrid();
    const at = Date.parse('2026-10-25T02:00:00+01:00');
    const tick = now => control.run({ topic: 'grid-control-tick' }, { now });
    const waiting = tick(at - 60000);
    assert.deepEqual(waiting.result.slice(0, 7), Array(7).fill(null));
    assert.deepEqual(waiting.status, { fill: 'grey', shape: 'ring', text: 'WAITING FOR BATTERY VOLTAGE' });
    assert.equal(waiting.result[7].tick.decision, null);
    assert.equal(waiting.result[7].tick.sendGridCurrentLimit, false);
    assert.equal(control.context.get('gridControlHourKey'), '2026-10-25 02');

    control.context.set('batteryVoltage', 53);
    control.context.set('batteryConsumedAh', 0);
    control.context.set('gridCurrentLimitA', 31);
    const rolled = tick(at);
    assert.equal(rolled.result[7].tick.sendGridCurrentLimit, true);
    assert.equal(rolled.result[7].tick.decision.gridCurrentLimitA, 31);
    assert.equal(control.context.get('gridControlHourKey'), '2026-10-25 02+0100');
    assert.deepEqual(rolled.result[2], { topic: 'ac-input-current-limit', payload: 31 });
    assert.equal(tick(at + 2000).result[7].tick.sendGridCurrentLimit, false);
});

test('cadence coalesces sensor bursts, but a CT step over 1 kW runs immediately', () => {
    const now = Date.parse('2026-11-12T23:00:00+01:00');
    const run = repeats => {
        const { control } = loadGrid();
        const input = (topic, payload, ms) => control.run({ topic, payload }, { now: now + ms }).result;
        assert.equal(input('battery-voltage', 53, 0), null);
        assert.equal(input('battery-consumed-ah', -200, 0), null);
        assert.equal(input('grid-power', 1000, 0), null);
        assert.ok(input('grid-control-tick', undefined, 0)[1]);
        for (let i = 0; i < repeats; i++) {
            assert.equal(input('ac-load-power', 1500, 10 + i), null);
            assert.equal(input('grid-power', 2000, 10 + i), null);
        }
        assert.equal(input('ac-load-power', null, 150), null);
        assert.equal(control.context.get('gridInputArrivals').acLoadPowerW, now + 9 + repeats);
        assert.equal(control.context.get('acLoadPowerW'), 1500);
        const step = input('grid-power', 2001, 200);
        assert.equal(step[7].tick.gridPowerSignedW, 2001);
        assert.equal(input('grid-power', 2001, 201), null);
        const tick = input('grid-control-tick', undefined, 2000);
        return [step[0], step[1], tick[0], tick[1]];
    };
    assert.deepEqual(run(1), run(100));
});

test('cache-only Victron samples bypass the controller but the cadence and immediate CT response remain', () => {
    const flows = require('../flows.json');
    const id = 'e4766632305fb432';
    const upstream = flows.filter(node => node.wires?.flat().includes(id));
    const injects = upstream.filter(node => node.type === 'inject');
    assert.deepEqual(injects.filter(node => node.repeat || node.crontab).map(node => [node.topic, node.repeat]), [
        ['grid-control-tick', '2'], ['grid-live-second', '1']
    ]);
    const cacheId = 'grid-telemetry-cache-01';
    const direct = upstream.filter(node => node.type.startsWith('victron-input-'));
    assert.deepEqual(direct.map(node => node.name).sort(), ['AC Loads power', 'GRID CT import power']);
    const cached = flows.filter(node => node.wires?.flat().includes(cacheId));
    const inputs = [...direct, ...cached];
    assert.deepEqual(inputs.map(node => node.name).sort(), [
        '', 'AC Loads power', 'Battery SmartShunt consumed Ah', 'DC System Power', 'GRID CT import power',
        'Grid L1 voltage', 'Grid live battery current', 'PV Charger Power'
    ]);
    assert.ok(inputs.every(node => node.onlyChanges === false));
    const readings = {
        '07c74490cafdc55a': ['batteryVoltage', 53, 53],
        '0ee582b64b26e2e7': ['batteryConsumedAh', -200, 200],
        '751d13b6d943e5e5': ['gridPowerW', 1000, 1000],
        '11e303e775ec959c': ['acLoadPowerW', 1500, 1500],
        'dc7f2a1c3e8b09c4': ['dcPowerW', -100, -100],
        'pv-charger-input-01': ['pvChargerPowerW', 450, 450]
    };
    const { control } = loadGrid();
    const cache = loadNode('75 Grid telemetry cache.js', undefined, control.flow);
    const now = new Date('2026-11-12T23:00:00+01:00');
    const emittedTopic = node => node.name || `${node.serviceObj.name} - ${node.pathObj.name}`;
    const currentInput = inputs.find(node => node.name === 'Grid live battery current');
    assert.equal(currentInput.path, '/Dc/0/Current');
    assert.equal(currentInput.service, inputs.find(node => node.id === '07c74490cafdc55a').service);
    const voltageInput = inputs.find(node => node.name === 'Grid L1 voltage');
    assert.equal(voltageInput.path, '/Ac/ActiveIn/L1/V');
    assert.equal(voltageInput.service, flows.find(node => node.id === '66951950bfa6d862').service);
    for (const node of inputs.filter(node => node !== currentInput && node !== voltageInput)) {
        const [key, payload, expected] = readings[node.id];
        if (cached.includes(node)) {
            assert.equal(cache.run({ topic: emittedTopic(node), payload }, { now }).result, null);
            assert.deepEqual(control.flow.get('gridSensorCache')[key], { value: expected, at: +now });
            assert.equal(control.context.get(key), undefined);
        } else {
            control.run({ topic: emittedTopic(node), payload }, { now });
            assert.equal(control.context.get(key), expected);
        }
    }
    const voltage = inputs.find(node => node.id === '07c74490cafdc55a');
    const voltageTopic = emittedTopic({ ...voltage, serviceObj: { name: 'Renamed SmartShunt' } });
    cache.run({ topic: voltageTopic, payload: 54 }, { now });
    cache.run({ topic: voltageTopic, payload: 54 }, { now: +now + 1 });
    cache.run({ topic: voltageTopic, payload: 'invalid' }, { now: +now + 2 });
    assert.deepEqual(control.flow.get('gridSensorCache').batteryVoltage, { value: 54, at: +now + 1 });
    cache.run({ topic: emittedTopic(currentInput), payload: '-3' }, { now });
    cache.run({ topic: emittedTopic(voltageInput), payload: 245 }, { now });
    assert.equal(control.flow.get('gridLiveCurrent').value, 3);
    assert.equal(control.flow.get('gridLineVoltage')[0].voltage, 245);
    const decision = control.run({ topic: 'grid-control-tick' }, { now: +now + 5 }).result[7].tick.decision;
    assert.equal(decision.lineVoltage.volts, 245);
    const ct = inputs.find(node => node.id === '751d13b6d943e5e5');
    const { result } = control.run({ topic: emittedTopic(ct), payload: 2001 }, { now });
    assert.equal(result[7].topic, 'grid-power');
    assert.equal(result[7].tick.gridPowerSignedW, 2001);
});

test('cached arrivals preserve cadence, CT-spike, manual and recorder outputs from the direct path', () => {
    const direct = loadGrid().control;
    const routed = loadGrid().control;
    const cache = loadNode('75 Grid telemetry cache.js', undefined, routed.flow);
    const now = Date.parse('2026-11-12T22:00:00Z');
    const replay = (topic, payload, offset, cached = false) => {
        const msg = { topic, payload };
        const opts = { now: now + offset, env: { TEST_GX_HOUR_BUDGET: '0' } };
        const oldCall = direct.run({ ...msg }, opts);
        const newCall = (cached ? cache : routed).run({ ...msg }, opts);
        assert.deepEqual(newCall.result, oldCall.result, topic);
    };
    replay('SmartShunt - Battery voltage (V)', 54, 0, true);
    replay('Battery SmartShunt consumed Ah', -42, 0, true);
    replay('DC System Power', -260, 100, true);
    replay('PV Charger Power', 375, 200, true);
    replay('Grid live battery current', -5, 300, true);
    replay('Grid L1 voltage', 241, 400, true);
    replay('AC Loads power', 1550, 500);
    replay('GRID CT import power', 1200, 600);
    replay('grid-control-tick', undefined, 2000);
    replay('AC Loads power', 3200, 2500);
    replay('GRID CT import power', 2500, 2600);
    replay('manual-discharge', true, 2800);
    replay('grid-live-second', undefined, 3000);
    replay('grid-control-tick', undefined, 64000);
    replay('grid-live-second', undefined, 65000);
    assert.deepEqual(routed.context.get('gridLiveSeconds'), direct.context.get('gridLiveSeconds'));
});

test('the split is an additive deployment, preserving old wires and consumer destinations', () => {
    const flows = require('../flows.json');
    const current = flows.find(n => n.name === 'Battery + Grid Controller');
    assert.deepEqual(current.wires[3], ['233d4e08d8a8fe38', '58e14304c415b27e']);
    assert.deepEqual(current.wires[8], ['hpa-logfile-01', 'hpl-fn-01', 'hpal-fn-01']);
    assert.deepEqual(current.wires.slice(10), [['902ee92400d4d4af'], ['b85e512d33d6a7cc']]);
    // Reconstruct the historical G1 split before the G3 alarm and G4 history rewiring.
    const source = { ...current, outputs: 8, wires: current.wires.slice(0, 8).map((w, i) => i === 3 ? w.slice(0, 1) : w) };
    const group = flows.find(n => n.id === source.g);
    const book = flows.find(n => n.name === 'Grid bookkeeping');
    const old = { ...source, outputs: 7, wires: [
        ['c1803b5fed00bfc2'], ['70b033ccd4654b3e'], ['66951950bfa6d862'], ['233d4e08d8a8fe38'],
        ['69795160ade5462a', '3e942ddd06fba83c'], ['5545bd538ffe3183', '6b9848413d671fe5', 'e55aa7c921171c88'],
        ['7a3e91c45d2b8f06']
    ] };
    assert.deepEqual(source.wires.slice(0, 7), old.wires);
    assert.deepEqual(source.wires[7], [book.id]);
    assert.deepEqual(book.wires, old.wires.slice(3));
    assert.equal(book.g, source.g);
    assert.ok(group.nodes.includes(book.id));
});

test('tariff history bypasses control and the heartbeat uses the existing alarm destinations', () => {
    const flows = require('../flows.json');
    const ctl = flows.find(n => n.name === 'Battery + Grid Controller');
    const book = flows.find(n => n.name === 'Grid bookkeeping');
    const history = flows.find(n => n.id === '7a3e91c45d2b8f06');
    const health = flows.find(n => n.id === 'grid-loop-health-01');
    assert.ok(history.wires[0].includes(book.id));
    assert.ok(!history.wires.flat().includes(ctl.id));
    assert.deepEqual(health.wires[0], ctl.wires[8]);
    assert.ok(ctl.wires[3].includes(health.wires[1][0]));
});
