'use strict';
process.env.TZ = 'Europe/Oslo';
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadNode } = require('./harness');

function controller(at = '2026-12-04T18:57:00+01:00') {
    const node = loadNode('01 Battery + Grid Controller.js');
    node.flow.set('controllerConstantsOverrides', { HOUR_BUDGET_ENABLED: 0 });
    const start = Date.parse(at);
    node.flow.set('highVoltageSettings', { start: 55, release: 54.8, full: 55.8,
        forceChargeEnabled: true, forceChargeGridW: 1353,
        forceChargeLimiterEnabled: true, forceChargeLimiterStart: 53.2, exportGuardEnabled: false });
    const send = (topic, payload, seconds = 0) => node.run({ topic, payload }, { now: start + seconds * 1000 });
    const tick = seconds => send('grid-control-tick', undefined, seconds).result;
    send('battery-voltage', 53);
    send('battery-consumed-ah', -105);
    send('grid-power', 4600);
    send('ac-load-power', 3600);
    return { send, tick, context: node.context, flow: node.flow };
}

test('a whole-house CT step curtails force charge before the DVCC gate opens', () => {
    const { send, tick, context, flow } = controller();
    const initial = tick(0);
    assert.equal(flow.get('gridFlexibleLoadAtRisk'), false);
    assert.ok(initial[0].payload > 0);
    assert.equal(initial[7].tick.decision.windowName, 'FORCE-CHARGE');
    const outputs = send('grid-power', 6700, 1).result;
    const decision = outputs[7].tick.decision;
    assert.ok(decision.limitFlags.includes('FC-TIER-HOLD'));
    assert.equal(flow.get('gridFlexibleLoadAtRisk'), true);
    assert.equal(decision.finalChargeCurrent, 0);
    assert.ok(decision.finalGridSetpoint <= 5000);
    assert.equal(outputs[0], null);
    assert.deepEqual(outputs[10], { topic: 'charge-current-limit', payload: 0 });
    assert.equal(outputs[11], null, 'do not bypass the ESS gate for an unchanged setpoint');
    assert.equal(tick(2)[10], null, 'do not resend the urgent reduction on each tick');
    assert.deepEqual(send('grid-live-second', null, 2).warnings, []);
    assert.equal(context.get('gridLiveSeconds').current.rows[0][9], 1, 'the recorder marks the active hold');
});

test('repeated sensor values refresh their timestamp without running a second control decision', () => {
    const { send, tick, context } = controller();
    tick(0);
    const writes = [];
    const set = context.set;
    context.set = (key, value) => { writes.push(key); set(key, value); };
    assert.equal(send('grid-power', 4600, 8).result, null);
    assert.equal(send('ac-load-power', 3600, 8).result, null);
    assert.deepEqual(writes, ['gridInputArrivals', 'gridInputArrivals']);
    assert.equal(context.get('gridInputArrivals').gridPowerW, Date.parse('2026-12-04T18:57:08+01:00'));
    assert.equal(context.get('gridPowerW'), 4600);
    assert.equal(tick(12)[7].tick.decision.forceChargeTierGuard, null, 'unchanged reports keep telemetry fresh');
    assert.equal(send('grid-power', 6700, 13).result[10].payload, 0, 'a real step still acts immediately');
});

test('load alone trips the hold at the seasonal tier; recovery requires fresh headroom', () => {
    const { send, tick, flow } = controller('2026-07-04T18:57:00+02:00');
    send('grid-power', 1800);
    send('ac-load-power', 900);
    assert.ok(tick(0)[7].tick.decision.finalChargeCurrent > 0);
    send('ac-load-power', 2000, 1);
    assert.equal(tick(1)[7].tick.decision.forceChargeTierGuard, null);
    send('ac-load-power', 2001, 2);
    assert.equal(tick(2)[10]?.payload, 0);
    assert.equal(tick(13)[7].tick.decision.finalChargeCurrent, 0, 'stale telemetry cannot clear a hold');
    for (const time of [14, 24]) {
        send('grid-power', 1500, time);
        send('ac-load-power', 900, time);
        assert.equal(tick(time)[7].tick.decision.finalChargeCurrent, 0,
            'headroom must accommodate charging, not just the load while charging is suspended');
    }
    for (const time of [25, 34, 35]) {
        send('grid-power', 200, time);
        send('ac-load-power', 200, time);
        const decision = tick(time)[7].tick.decision;
        if (time < 35) assert.equal(decision.finalChargeCurrent, 0);
        else {
            assert.ok(decision.finalChargeCurrent > 0);
            assert.equal(flow.get('gridFlexibleLoadAtRisk'), false);
        }
    }
    const retrip = send('grid-power', 2100, 36).result[7].tick.decision;
    assert.equal(retrip.finalChargeCurrent, 0, 'a new spike still trips immediately');
});

test('a night target above the tier is lowered immediately while its read-back is pending', () => {
    const { send, tick } = controller('2026-12-04T22:57:00+01:00');
    send('ac-load-power', 4600);
    const initial = tick(0);
    assert.ok(initial[1].payload > 5000);
    const outputs = send('grid-power', 6700, 1).result;
    assert.equal(outputs[1], null);
    assert.deepEqual(outputs[11], { topic: 'grid-setpoint', payload: 4950 });
    assert.equal(outputs[7].tick.decision.finalChargeCurrent, 0);
    send('ac-load-power', 1000, 3);
    const later = tick(3);
    assert.ok(later[7].tick.decision.finalGridSetpoint < 4950);
    assert.equal(later[1], null);
    assert.equal(later[11], null, 'further below-tier refinements use the normal ESS cadence');
});
