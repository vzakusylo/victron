'use strict';
process.env.TZ = 'Europe/Oslo';

const assert = require('node:assert/strict');
const test = require('node:test');
const { readSource } = require('./harness');

const { advanceGridTracking, gridTrackingEss, getHourStartTs, getHourKey, getBillingFactor, getConstants } = new Function(
    `${readSource('lib/grid/constants.js')}\n${readSource('lib/grid/helpers.js')}\n${readSource('lib/grid/tracking.js')}
    return { advanceGridTracking, gridTrackingEss, getHourStartTs, getHourKey, getBillingFactor, getConstants };`)();

function simulation(start = Date.parse('2026-11-16T13:00:00+01:00')) {
    let state, next = 0;
    const events = [];
    return {
        through(seconds, options = {}) {
            for (; next <= seconds; next += 2) {
                const now = start + next * 1000;
                const date = new Date(now);
                const result = advanceGridTracking(state, {
                    now, hourStart: getHourStartTs(date), gridW: 5700, sampleAt: now,
                    targets: [4950, 0, 23.5], ready: true,
                    factor: getBillingFactor(date.getHours(), getConstants()), tierW: 5000,
                    ...options
                });
                state = result.state;
                events.push(...result.events.map(event => ({ ...event, second: next })));
            }
            return state;
        },
        events
    };
}

test('requires a full settled window and five continuous minutes beyond either margin', () => {
    for (const [target, boundary, beyond, direction] of [
        [2000, 2350, 2351, 'over'], [4950, 5346, 5347, 'over'], [4950, 4554, 4553, 'under']
    ]) {
        const sim = simulation();
        sim.through(600, { targets: [target, 0, 23.5], gridW: boundary });
        assert.deepEqual(sim.events, []);
        const breach = simulation();
        breach.through(478, { targets: [target, 0, 23.5], gridW: beyond });
        assert.deepEqual(breach.events, []);
        breach.through(480, { targets: [target, 0, 23.5], gridW: beyond });
        assert.deepEqual(breach.events.map(e => [e.phase, e.direction, e.second]), [['start', direction, 480]]);
    }
});

test('transients, stale CT, unverified ESS and protection cannot accumulate persistence', () => {
    const sim = simulation();
    sim.through(240);
    sim.through(450, { gridW: 4950 });
    sim.through(700, { sampleAt: 0 });
    sim.through(950, { ready: false });
    const protectedState = sim.through(1500, { constraint: 'HV limit' });
    assert.ok(protectedState.segments.length);
    assert.deepEqual(sim.events, []);
    sim.through(1980, { targets: [4700, 0, 23.5] });
    assert.deepEqual(sim.events, []);
    sim.through(1982, { targets: [4700, 0, 23.5] });
    assert.equal(sim.events[0].phase, 'start');
    sim.through(1984, { targets: [4700, 0, 23.5], constraint: 'export guard' });
    assert.equal(sim.events[1].reason, 'export guard');
});

test('night billing discounts import and the repeated Oslo hour starts a new energy budget', () => {
    const start = Date.parse('2026-10-25T02:00:00+02:00');
    const sim = simulation(start);
    const before = sim.through(3598);
    assert.ok(before.hourWh > 5600);
    assert.ok(Math.abs(before.projectedW - 3990) < 0.001);
    assert.equal(sim.events[0].metrics.tierRisk, false);
    const repeated = sim.through(3600);
    assert.notEqual(getHourKey(new Date(before.now)), getHourKey(new Date(repeated.now)));
    assert.equal(repeated.hourWh, 0);
    assert.equal(repeated.active, 'over');
    assert.ok(Math.abs(repeated.projectedW - 3990) < 0.001);
    const gap = sim.through(3620, { sampleAt: 0 });
    assert.equal(gap.projectedW, null);
    assert.equal(sim.through(3800).hourKnown, false);
});

test('small ESS and DVCC changes preserve settling until cumulative movement crosses the anchor', () => {
    const sim = simulation();
    sim.through(250);
    sim.through(350, { targets: [5050, 0.5, 23.5] });
    sim.through(480, { targets: [5149, 0.9, 23.5] });
    assert.equal(sim.events[0].phase, 'start');
    const state = sim.through(482, { targets: [5150, 0.9, 23.5] });
    assert.equal(state.settleUntil, state.now + 60000);
    assert.equal(sim.events[1].reason, 'settling');
});

test('ESS readiness survives a refresh but not a material change or mismatched read', () => {
    const initial = gridTrackingEss(null, null, { phase: 'pending', value: 4950 }, 4950);
    assert.equal(initial.ready, false);
    const reading = { phase: 'reading', value: 4950, reading: { value: 4950 } };
    const refresh = gridTrackingEss(initial.verified, reading, { phase: 'pending', value: 4950 }, 4950);
    assert.deepEqual(refresh, { verified: 4950, ready: true });
    assert.equal(gridTrackingEss(refresh.verified, null, { phase: 'reading', value: 5050 }, 5050).ready, true);
    assert.equal(gridTrackingEss(refresh.verified, null, { phase: 'pending', value: 5150 }, 5150).ready, false);
    const retry = gridTrackingEss(refresh.verified, { ...reading, reading: { value: 4800 } },
        { phase: 'pending', value: 4950, retried: true }, 4950);
    assert.deepEqual(retry, { verified: null, ready: false });
    assert.deepEqual(gridTrackingEss(4950, null, { phase: 'pending', value: 4950, retried: true }, 4950),
        { verified: null, ready: false });
    assert.equal(gridTrackingEss(retry.verified, reading, { phase: 'verified', value: 4950 }, 4950).ready, true);
});

test('a non-finite target prevents tracking even with fresh CT and verified ESS', () => {
    const sim = simulation();
    const state = sim.through(600, { targets: [5000, NaN, 23.5] });
    assert.equal(state.eligible, false);
    assert.equal(state.anchor, null);
    assert.deepEqual(sim.events, []);
});
