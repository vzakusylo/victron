'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadNode } = require('./harness');

test('analytics forecast publishes all 24 hours and the same solar routing totals', () => {
    const analytics = loadNode('02 Build analytics tab model.js');
    const now = new Date(2026, 10, 22, 8).getTime();
    analytics.flow.set('dailySummary', { dateKey: '2026-11-22', hours: [
        { hour: '07:00', acWh: 300, solarWh: 100 }
    ] });
    analytics.flow.set('solarForecastAdjusted', { adjustedResult: {
        '2026-11-22T09': 500, '2026-11-22T10': 100, '2026-11-23T09': 900
    } });
    assert.equal(analytics.run({ topic: 'refresh' }, { now }).result, null);
    const opened = analytics.run({ payload: 'change', name: 'Analytics', socketid: 'viewer-1' }, { now }).result;
    const [kpi, , forecast] = analytics.run({ topic: 'refresh' }, { now }).result;
    assert.deepEqual(opened, analytics.run({ topic: 'refresh' }, { now }).result);
    const [chart] = forecast.payload;
    assert.equal(forecast.topic, 'analytics-forecast-solar');
    assert.deepEqual(chart.labels, Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, '0')}:00`));
    const [solar, load, surplus] = chart.data;
    assert.equal(solar[9], 500);
    assert.equal(solar[10], 100);
    assert.equal(solar[11], 0);
    assert.equal(load[9], 300);
    assert.deepEqual(surplus.slice(9, 12), [200, 0, 0]);
    assert.equal(kpi.payload.pvToLoadKWh, 'Act 0.10 | Fc 0.40');
    assert.equal(kpi.payload.pvToBatteryKWh, 'Act 0.00 | Fc 0.20');
});

test('analytics keeps the latest trace while unwatched and stops after the last viewer leaves', () => {
    const analytics = loadNode('02 Build analytics tab model.js');
    const now = Date.UTC(2026, 11, 6);
    const run = msg => analytics.run(msg, { now }).result;
    const view = (socketid, name, payload = 'change') => run({ socketid, name, payload });
    assert.equal(run({ topic: 'controller-trace', payload: { window: 'DAY' } }), null);
    assert.equal(view('a', 'Analytics')[3].payload.activeWindow, 'DAY');
    view('b', 'Analytics');
    assert.equal(view('a', 'Health'), null);
    assert.equal(run({ topic: 'refresh' })[3].payload.activeWindow, 'DAY');
    assert.equal(view('b', undefined, 'lost'), null);
    assert.equal(run({ topic: 'refresh' }), null);
});
