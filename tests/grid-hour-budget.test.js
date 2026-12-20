const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { loadNode } = require('./harness');

const lib = name => readFileSync(join(__dirname, '..', 'lib', 'grid', `${name}.js`), 'utf8');
const { household } = require('./fixtures/loads/generate');
const { C, planGridHour, gridBudgetCurrentLimit, checkGridHour, getGridCurrentForSetpoint } = new Function(
    `${lib('constants')}\n${lib('helpers')}\n${lib('hour-budget')}\nreturn { C: getConstants(), planGridHour, gridBudgetCurrentLimit, checkGridHour, getGridCurrentForSetpoint };`
)();

test('both grid current caps use nominal voltage for invalid readings and 1 A for invalid power', () => {
    for (const limit of [(watts, volts) => getGridCurrentForSetpoint(watts, C, volts),
        (watts, volts) => gridBudgetCurrentLimit({ tight: false, spareWh: 100 }, watts, volts, C)]) {
        const nominal = limit(2300, C.GRID_NOMINAL_VOLTAGE);
        for (const volts of [0, -230, NaN, Infinity, C.GRID_NOMINAL_VOLTAGE * 0.8 - 1]) {
            assert.equal(limit(2300, volts), nominal);
        }
        assert.ok(limit(2300, C.GRID_NOMINAL_VOLTAGE * 0.8) > nominal);
        assert.equal(limit(NaN, C.GRID_NOMINAL_VOLTAGE), 1);
    }
});
const input = {
    second: 0, allowanceWh: 4950, usedWh: 0, measuredW: 200, writtenW: 4950,
    loadW: 800, inverterMaxW: 3300, saturated: false, volts: 230
};

test('quiet minutes grow the available import setpoint without exceeding the input cap', () => {
    const first = planGridHour(null, input, C);
    assert.equal(first.plannedW, 4950);
    const later = planGridHour(first, { ...input, second: 1800, usedWh: 100 }, C);
    assert.equal(later.plannedW, 7360);
    assert.equal(gridBudgetCurrentLimit(later, later.targetW, input.volts, C), 32);
});

test('sustained meter miss corrects the target, but saturation disables correction', () => {
    let plan;
    const step = { ...input, measuredW: 5600 };
    for (let second = 0; second < 5; second++) {
        plan = planGridHour(plan, { ...step, second }, C);
        assert.equal(plan.flags.includes('MISS'), second >= 3);
    }
    assert.ok(plan.targetW < plan.plannedW);
    plan = planGridHour(plan, { ...step, second: 5, saturated: true }, C);
    assert.ok(plan.flags.includes('SAT'));
    assert.equal(plan.targetW, plan.plannedW);
});

test('projection flags risk before consuming the allowance, and stale samples use the floor', () => {
    const projected = planGridHour(null, { ...input, measuredW: 5300 }, C);
    assert.ok(projected.flags.includes('RISK'));
    assert.equal(gridBudgetCurrentLimit(projected, projected.targetW, input.volts, C), 22.6);
    const stale = planGridHour(projected, { ...input, second: 1, measuredW: null }, C);
    assert.ok(stale.flags.includes('STALE'));
    assert.equal(stale.targetW, C.MIN_GRID_SETPOINT);
    assert.equal(gridBudgetCurrentLimit(stale, stale.targetW, input.volts, C), 1);
});

function simulate(trace, { allowanceWh = 4950, warm = true, dcl = 85, lag = 5, restart = -1 } = {}) {
    let plan, usedWh = 0, satSeconds = 0, discharge = 0, writtenW = allowanceWh, writeAt = 0;
    const inverterMaxW = Math.min(dcl * 54, warm ? 3300 : 4000);
    for (const [second, loadW] of trace.entries()) {
        if (second === restart) plan = undefined;
        discharge += (Math.max(0, Math.min(inverterMaxW, loadW - writtenW)) - discharge) / lag;
        const measuredW = Math.max(0, loadW - discharge);
        usedWh += measuredW / 3600;
        plan = planGridHour(plan, { ...input, second, allowanceWh, usedWh, measuredW, writtenW,
            loadW, inverterMaxW, saturated: discharge >= inverterMaxW - 10 }, C);
        if (plan.flags.includes('SAT')) satSeconds++;
        if (Math.abs(plan.targetW - writtenW) >= 50 || second - writeAt >= 10) {
            writtenW = plan.targetW;
            writeAt = second;
        }
    }
    return { ...checkGridHour({ usedWh, allowanceWh, satSeconds }, true), usedWh, satSeconds };
}

const scenarios = [
    ['dinner peak', [['hob', 300], ['hob', 530], ['oven', 0], ['kettle', 600], ['dishwasher', 720], ['heatPump', 0]]],
    ['morning peak', [['kettle', 0], ['microwave', 20], ['hair', 90], ['boiler', 0], ['heatPump', 0, { watts: 2000 }]]],
    ['laundry', [['washer', 0], ['dryer', 0], ['heatPump', 0]]],
    ['car and house', [['ev', 0], ['hob', 2400, { duration: 900 }], ['oven', 2400, { duration: 900 }],
        ['boiler', 900, { duration: 1800 }], ['heatPump', 0]], { allowanceWh: 4950 / 0.70 }],
    ['late spike', [['kettle', 3300], ['oven', 3300]]],
    ['early spike', [['boiler', 180, { watts: 8600, duration: 300 }], ['heatPump', 480]]],
    ['summer solar', [['kettle', 120], ['hob', 0], ['ac', 400]], { allowanceWh: 1950, solar: 800 }],
    ['summer night', [['ev', 0], ['heatPump', 0]], { allowanceWh: 1950 / 0.70 }],
    ['restart mid-hour', [['ev', 0], ['oven', 1100], ['heatPump', 0]], { restart: 1800 }],
    ['ESS lag', [['oven', 0], ['hob', 900], ['kettle', 1400], ['heatPump', 0]], { lag: 10, warm: false }]
];
const kitchenProfiles = new Set(['oven', 'hob', 'kettle', 'microwave', 'coffee']);
const kitchenBaseline = {
    'dinner peak': [2268, 8473],
    'morning peak': [141, 3500],
    laundry: [0, 0],
    'car and house': [825, 4530],
    'late spike': [333, 4849],
    'early spike': [0, 0],
    'summer solar': [558, 3950],
    'summer night': [0, 0],
    'restart mid-hour': [990, 2700],
    'ESS lag': [1818, 6680]
};
for (const [name, events, options] of scenarios) {
    test(`${name} preserves pre-PR kitchen energy and peak`, () => {
        const base = household([]);
        const load = household(events.filter(([appliance]) => kitchenProfiles.has(appliance)))
            .map((watts, i) => watts - base[i]);
        const [expectedWh, expectedPeakW] = kitchenBaseline[name];
        const wh = load.reduce((sum, watts) => sum + watts, 0) / 3600;
        const peakW = Math.max(...load);
        assert.ok(Math.abs(wh - expectedWh) <= expectedWh * 0.2, `${name}: ${wh} Wh vs ${expectedWh} Wh`);
        assert.ok(Math.abs(peakW - expectedPeakW) <= expectedPeakW * 0.2, `${name}: ${peakW} W vs ${expectedPeakW} W`);
    });
    test(`${name} stays within the hour allowance`, () => {
        const result = simulate(household(events, options), options);
        assert.ok(result.usedWh <= (options?.allowanceWh ?? 4950), `${result.usedWh} Wh`);
        assert.equal(result.status, 'PASS');
    });
}

test('winter saturation can pass; an impossible summer hour fails with the hardware reason', () => {
    const trace = household([['boiler', 0, { watts: 8100, duration: 1800 }]]);
    const winter = simulate(trace);
    assert.ok(winter.satSeconds > 0);
    assert.ok(winter.usedWh <= 4950);
    assert.equal(winter.status, 'PASS');
    const summer = simulate(trace, { allowanceWh: 1950, dcl: 60 });
    assert.ok(trace.reduce((wh, loadW) => wh + Math.max(0, loadW - 60 * 54) / 3600, 0) > 1950);
    assert.ok(summer.satSeconds > 0);
    assert.ok(summer.usedWh > 1950);
    assert.equal(summer.status, 'FAIL');
    assert.equal(summer.reason, 'battery/inverter limit');
});

test('recorded Oslo night hour passes using actual measured import, not the planned target', () => {
    const csv = readFileSync(join(__dirname, '..', 'docs', 'grid-hour-budget-data', '2026-12-04-23+1.csv'), 'utf8');
    const rows = csv.trim().split(/\r?\n/).slice(1);
    let plan, usedWh = 0;
    const allowanceWh = 4950 / 0.70;
    for (const line of rows) {
        const [second, measuredW, loadW, , , writtenW] = line.split(',').map(value => value ? Number(value) : null);
        usedWh += Math.max(0, measuredW) / 3600;
        plan = planGridHour(plan, { ...input, second, allowanceWh, usedWh, measuredW, loadW, writtenW }, C);
    }
    assert.equal(plan.usedWh, usedWh);
    assert.ok(usedWh <= allowanceWh);
    assert.equal(checkGridHour({ usedWh, allowanceWh }, rows.length >= 3420).status, 'PASS');
});

test('controller resumes the checkpoint and sends exactly one failure notification at rollover', () => {
    const hour = Date.parse('2026-07-16T10:00:00Z');
    const saved = { hour, allowanceWh: 1950, factor: 1, second: 1799, usedWh: 2050,
        samples: 1800, maxW: 5400, missSeconds: 15, satSeconds: 90, staleSeconds: 0,
        topLoads: [8500, 8300, 8100] };
    const fs = { readFileSync: () => JSON.stringify({ progress: saved }),
        promises: { mkdir: async () => {}, writeFile: async () => {}, appendFile: async () => {},
            rename: async () => {}, readdir: async () => [] } };
    const controller = loadNode('01 Battery + Grid Controller.js', undefined, undefined, { gridLiveFs: fs });
    controller.flow.set('controllerConstantsOverrides', { HOUR_BUDGET_ENABLED: 1 });
    const send = (topic, payload, second) => controller.run({ topic, payload }, { now: hour + second * 1000 });
    send('grid-power', 3600, 1800);
    send('grid-live-second', null, 1800);
    assert.equal(controller.context.get('gridBudgetPlan').usedWh, 2051);
    assert.equal(controller.flow.get('gridFlexibleLoadAtRisk'), true);
    const first = send('grid-live-second', null, 3600).result;
    assert.match(first[3].payload, /battery\/inverter limit.*8500 W, 8300 W, 8100 W/);
    assert.equal(send('grid-live-second', null, 3601).result[3], null);
    assert.equal(controller.context.get('gridBudgetLastHour').status, 'FAIL');
});

for (const { gap, usedWh, status } of [
    { gap: 60, usedWh: 6900, status: 'UNVERIFIED' },
    { gap: 10, usedWh: 7060, status: 'UNVERIFIED' },
    { gap: 10, usedWh: 7200, status: 'FAIL' }
]) test(`${usedWh} Wh before a ${gap}-second restart at 7 kW ends ${status}`, () => {
    const hour = Date.parse('2026-11-16T22:00:00Z');
    const allowanceWh = 4950 / 0.70;
    const progress = { hour, allowanceWh, factor: 0.70, second: 3598 - gap, usedWh,
        samples: 3599 - gap, maxW: 7000, missSeconds: 0, satSeconds: 0, staleSeconds: 0,
        topLoads: [7000], lastPlannedW: 6900, lastWrittenW: 7000, lastMeasuredW: 6800 };
    const fs = { readFileSync: () => JSON.stringify({ progress }),
        promises: { mkdir: async () => {}, writeFile: async () => {}, appendFile: async () => {},
            rename: async () => {}, readdir: async () => [] } };
    const controller = loadNode('01 Battery + Grid Controller.js', undefined, undefined, { gridLiveFs: fs });
    controller.flow.set('controllerConstantsOverrides', { HOUR_BUDGET_ENABLED: 1 });
    const send = (topic, payload, second) => controller.run({ topic, payload }, { now: hour + second * 1000 });
    // Resume one hour-second before rollover with a fresh, zero-import CT sample.
    send('grid-power', 0, 3599);
    send('grid-live-second', null, 3599);
    const plan = controller.context.get('gridBudgetPlan');
    const gapWh = gap * 7000 / 3600;
    assert.equal(plan.usedWh, usedWh + gapWh);
    assert.equal(controller.context.get('gridBudgetAccounting').restartGapWh, gapWh);
    assert.equal(plan.leftWh, allowanceWh - plan.usedWh);
    const alarm = send('grid-live-second', null, 3600).result[3];
    if (status === 'FAIL') assert.match(alarm.payload, /Hour over budget: controller miss/);
    else assert.equal(alarm, null);
    assert.equal(controller.context.get('gridBudgetLastHour').status, status);
    assert.equal(controller.context.get('gridBudgetLastHour').reason,
        status === 'FAIL' ? 'controller miss' : 'estimated restart gap');
});

test('default log mode polls read-only telemetry and attributes an over-budget hour to proven saturation', async () => {
    const samples = {
        '/Info/MaxDischargeCurrent': 60, '/Io/AllowToDischarge': 1, '/Dc/Battery/Soc': 50,
        '/Dc/Battery/Power': -3240, '/Alarms/HighTemperature': 1, '/Alarms/Overload': 0,
        '/Ac/Out/L1/P': 8200, '/Ac/ActiveIn/L1/P': 5100, '/Dc/0/Current': -60,
        '/Settings/CGwacs/BatteryLife/MinimumSocLimit': 20
    };
    const reads = [];
    const dbus = { systemBus: () => ({
        connection: { on() {}, stream: { on() {}, destroy() {} } },
        invoke({ path, member }, callback) {
            assert.equal(member, 'GetValue');
            reads.push(path);
            callback(null, [null, [samples[path]]]);
        }
    }) };
    const controller = loadNode('01 Battery + Grid Controller.js', undefined, undefined, { dbus });
    const hour = Date.parse('2026-11-16T12:00:00Z');
    const send = (topic, payload, second) => controller.run({ topic, payload }, { now: hour + second * 1000 });
    send('grid-control-tick', null, 3598);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads.sort(), Object.keys(samples).sort());
    controller.context.set('gridBudgetAccounting', { hour, allowanceWh: 4950, factor: 1, second: 3598,
        usedWh: 5100, samples: 3599, maxW: 5100, missSeconds: 0, satSeconds: 0, staleSeconds: 0, topLoads: [] });
    controller.context.set('gridWriteFeedback', [null, { value: 4950 }]);
    send('battery-voltage', 54, 3599);
    send('grid-power', 5100, 3599);
    assert.equal(send('grid-live-second', null, 3599).result, null);
    assert.equal(controller.context.get('gridBudgetAccounting').satSeconds, 1);
    send('grid-live-second', null, 3600);
    const out = send('grid-control-tick', null, 3600).result;
    assert.match(out[3].payload, /battery\/inverter limit/);
});

test('redeploy aborts a stalled budget poll and late completion cannot release its replacement', async () => {
    const { EventEmitter } = require('node:events');
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const makeBus = () => {
        const stream = Object.assign(new EventEmitter(), {
            destroy() { this.destroyed = true; this.emit('close'); }
        });
        const replies = [];
        return {
            connection: Object.assign(new EventEmitter(), { stream }),
            invoke(_request, callback) { replies.push(callback); },
            replies
        };
    };
    const oldBus = makeBus();
    const freshBus = makeBus();
    const filename = '01 Battery + Grid Controller.js';
    const original = loadNode(filename, undefined, undefined, { dbus: { systemBus: () => oldBus } });
    const replacement = loadNode(filename, undefined, undefined, { dbus: { systemBus: () => freshBus } });
    const context = original.context;
    const tick = { topic: 'grid-control-tick' };
    const opts = { context, now: Date.parse('2026-11-16T12:00:00Z') };
    const stalled = original.run(tick, opts);
    assert.ok(oldBus.replies.length > 0);
    assert.equal(context.get('gridBudgetPoll').pending, true);

    original.close();
    assert.equal(oldBus.connection.stream.destroyed, true);
    assert.equal(context.get('gridBudgetPoll').pending, false);
    replacement.run(tick, opts);
    assert.equal(freshBus.replies.length, oldBus.replies.length);
    const freshPending = context.get('gridBudgetPoll');
    assert.equal(freshPending.pending, true);

    original.close();
    for (const reply of oldBus.replies) reply(null, ['i', [10]]);
    await flush();
    assert.equal(context.get('gridBudgetPoll'), freshPending);
    assert.equal(freshBus.connection.stream.destroyed, undefined);
    assert.deepEqual(stalled.warnings, []);

    for (const reply of freshBus.replies) reply(null, ['i', [42]]);
    await flush();
    const poll = context.get('gridBudgetPoll');
    assert.equal(poll.pending, false);
    assert.equal(poll.values.soc, 42);
});

test('disabling the planner restores the fixed VE.Bus limit even while budget read-back is pending', () => {
    const controller = loadNode('01 Battery + Grid Controller.js');
    controller.flow.set('controllerConstantsOverrides', { HOUR_BUDGET_ENABLED: 1 });
    const start = Date.parse('2026-11-16T12:00:00Z');
    const send = (topic, payload, offset = 0) => controller.run({ topic, payload }, { now: start + offset }).result;
    send('battery-voltage', 54);
    send('battery-consumed-ah', -40);
    send('grid-power', 1000);
    send('ac-load-power', 1500);
    assert.equal(send('grid-live-second')[2].payload, 32);
    controller.flow.set('controllerConstantsOverrides', { HOUR_BUDGET_ENABLED: 0 });
    assert.equal(send('grid-control-tick', null, 1000)[2].payload, 23.5);
    assert.equal(send('grid-control-tick', null, 2000)[2], null);
});

test('Test GX selects fixed mode before its first actuator write', () => {
    const controller = loadNode('01 Battery + Grid Controller.js');
    const now = Date.parse('2026-07-16T10:00:00Z');
    const send = (topic, payload) => controller.run({ topic, payload },
        { now, env: { TEST_GX_HOUR_BUDGET: '0' } }).result;
    send('battery-voltage', 54);
    send('battery-consumed-ah', -40);
    send('grid-power', 1000);
    send('ac-load-power', 1500);
    assert.equal(send('grid-live-second'), null);
    const outputs = send('grid-control-tick');
    assert.equal(outputs[1].payload, 1950);
    assert.equal(outputs[2].payload, 9.5);
});

test('first-deploy defaults record measured import without replacing fixed setpoints', () => {
    const controller = loadNode('01 Battery + Grid Controller.js');
    const now = Date.parse('2026-07-16T10:00:00Z');
    const send = (topic, payload) => controller.run({ topic, payload }, { now }).result;
    send('battery-voltage', 54);
    send('battery-consumed-ah', -40);
    send('grid-power', 1800);
    send('ac-load-power', 1500);
    assert.equal(send('grid-live-second'), null);
    assert.equal(controller.context.get('gridBudgetPlan').usedWh, 0.5);
    const outputs = send('grid-control-tick');
    assert.equal(outputs[1].payload, 1950);
    assert.equal(outputs[2].payload, 9.5);
});

test('hour-window flag stays OFF by default and ON expires only samples at or before the strict cutoff', () => {
    const rows = Object.freeze([Object.freeze([0, 100]), Object.freeze([1, 200]),
        Object.freeze([1, 300]), Object.freeze([2, 400])]);
    const constants = { ...C, HOUR_BUDGET_LOAD_WINDOW_S: 2, HOUR_BUDGET_GRID_WINDOW_S: 2 };
    const previous = Object.freeze({ ...planGridHour(null, input, C), second: 2, projectedAt: 2,
        load: rows, grid: rows });
    const nextInput = { ...input, second: 3, loadW: 500, measuredW: 600 };
    const off = planGridHour(previous, nextInput, constants);
    const on = planGridHour(previous, nextInput, constants, true);
    assert.equal(Object.hasOwn(previous, 'windowOrder'), false);
    assert.equal(Object.hasOwn(off, 'windowOrder'), false);
    assert.equal(Object.hasOwn(on, 'windowOrder'), false);
    assert.deepEqual(on, off);
    assert.deepEqual(on.load, [[2, 400], [3, 500]]);
    assert.deepEqual(on.grid, [[2, 400], [3, 600]]);
    assert.equal(rows.length, 4);
});

test('ordered hourly windows skip the retained tail without mutating previous state', () => {
    let reads = 0;
    const load = Array.from({ length: 600 }, (_, i) => {
        const row = [i, 800];
        Object.defineProperty(row, '0', { get() { reads++; return i; } });
        return Object.freeze(row);
    });
    const previous = planGridHour(null, input, C, true);
    previous.second = 599;
    previous.projectedAt = 599;
    previous.load = Object.freeze(load);
    previous.grid = Object.freeze([[480, 250], [481, 300]]);
    Object.freeze(previous);
    const plan = planGridHour(previous, { ...input, second: 600, measuredW: null }, C, true);
    assert.ok(reads <= 2, 'only inspect the expired prefix and first retained sample');
    assert.equal(plan.load.length, 600);
    assert.equal(plan.load[0], load[1]);
    assert.deepEqual(plan.load.at(-1), [600, 800]);
    assert.deepEqual(plan.grid, [[481, 300]]);
    assert.equal(previous.grid.length, 2);
});

test('ordered proof survives planner reconstruction but not JSON restoration', () => {
    const createPlanner = () => new Function(
        `${lib('constants')}\n${lib('helpers')}\n${lib('hour-budget')}\nreturn { C: getConstants(), planGridHour };`
    )();
    const firstPlanner = createPlanner();
    const nextPlanner = createPlanner();
    const previous = firstPlanner.planGridHour(null, input, firstPlanner.C, true);
    let reads = 0;
    const load = Array.from({ length: 600 }, (_, i) => {
        const sample = [i, 800];
        Object.defineProperty(sample, '0', { get() { reads++; return i; } });
        return Object.freeze(sample);
    });
    previous.second = 599;
    previous.projectedAt = 599;
    previous.load = Object.freeze(load);
    previous.grid = Object.freeze([[480, 250], [481, 300]]);
    const [proof] = Object.getOwnPropertySymbols(previous);
    assert.equal(Object.getOwnPropertyDescriptor(previous, proof).enumerable, false);
    assert.equal(previous[Symbol.for('victron.grid-hour-window.ordered-plan')], true);
    assert.equal(JSON.stringify(previous).includes('ordered-plan'), false);
    reads = 0;

    const next = nextPlanner.planGridHour(previous, { ...input, second: 600, measuredW: null, loadW: NaN },
        nextPlanner.C, true);
    assert.ok(reads <= 2, `a recompiled planner should trust the nonserialized proof; read ${reads} samples`);
    assert.equal(next.load.length, 599);
    assert.deepEqual(next.grid, [[481, 300]]);

    const restored = JSON.parse(JSON.stringify(previous));
    restored.second = 2;
    restored.projectedAt = 2;
    restored.load = [[2, 400], [1, 900]];
    restored.windowOrder = true;
    const restoredNext = nextPlanner.planGridHour(restored, { ...input, second: 3, loadW: NaN },
        { ...nextPlanner.C, HOUR_BUDGET_LOAD_WINDOW_S: 2 }, true);
    assert.deepEqual(restoredNext.load, [[2, 400]]);
});

test('restored out-of-order samples and clock rollback retain exact filter semantics', () => {
    const restored = { ...planGridHour(null, input, C), second: 10, projectedAt: -Infinity,
        load: [[1, 100], [4, 400], [2, 200]], grid: [[0, 50], [4, 500], [1, 150]], windowOrder: true };
    for (const second of [5, 4, 11, 12]) {
        const nextInput = { ...input, second, loadW: 700 + second, measuredW: 900 + second };
        const expected = planGridHour(restored, nextInput, C);
        const actual = planGridHour(restored, nextInput, C, true);
        assert.deepEqual(actual, expected, `second ${second}`);
        restored.second = second;
        restored.load = actual.load;
        restored.grid = actual.grid;
        restored.projectedAt = actual.projectedAt;
    }
});

test('restored stale ordered marker cannot bypass exact filtering of out-of-order samples', () => {
    const constants = { ...C, HOUR_BUDGET_LOAD_WINDOW_S: 2 };
    const previous = { ...planGridHour(null, input, C), second: 2, projectedAt: 2,
        load: [[2, 400], [1, 900]], windowOrder: true };
    const nextInput = { ...input, second: 3, loadW: NaN };
    const expected = planGridHour(previous, nextInput, constants);
    const actual = planGridHour(previous, nextInput, constants, true);
    assert.deepEqual(actual, expected);
    assert.deepEqual(actual.load, [[2, 400]]);
    assert.equal(Object.hasOwn(actual, 'windowOrder'), false);
});

test('hour rollover preserves ordered sample state and matches the exact-filter planner', () => {
    const oldPlan = planGridHour(null, { ...input, second: 3599 }, C, true);
    const rolled = { ...oldPlan, second: -2, projectedAt: -Infinity, overSince: null,
        load: oldPlan.load.map(([at, watts]) => [at - 3600, watts]),
        grid: oldPlan.grid.map(([at, watts]) => [at - 3600, watts]) };
    const nextInput = { ...input, second: 0, loadW: 1200, measuredW: 350 };
    const expected = planGridHour(rolled, nextInput, C);
    const actual = planGridHour(rolled, nextInput, C, true);
    assert.deepEqual(actual, expected);
});
