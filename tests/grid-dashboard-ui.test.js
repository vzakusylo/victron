'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readSource } = require('./harness');
const flows = require('../flows.json');
const pages = require('../tools/test-gx/ui/pages.json');

function dashboard() {
    const watchers = new Map();
    const scope = { $watch: (key, fn) => watchers.set(key, fn), $on() {}, send() {} };
    const template = readSource('65 Grid control status.html');
    new Function('scope', 'setInterval', template.match(/<script>([\s\S]+)<\/script>/)[1])(scope, () => {});
    return { scope, update: (key, value) => watchers.get(key)(value) };
}

test('Grid follows the main dashboard and keeps recording selection wired; Protection is HV only', () => {
    const grid = flows.find(node => node.type === 'ui_tab' && node.name === 'Grid');
    assert.equal(pages.find(page => page.id === 'ui-tab-analytics-01').route, '#!/0');
    assert.equal(pages.find(page => page.id === grid.id).route, '#!/1');
    const widget = flows.find(node => node.id === 'grid-control-status-01');
    assert.equal(flows.find(node => node.id === widget.group).tab, grid.id);
    const select = flows.find(node => node.id === 'grid-live-select-01');
    assert.ok(widget.wires.flat().includes(select.id));
    assert.ok(select.wires.flat().some(id => flows.find(node => node.id === id)?.wires?.flat().includes(widget.id)));
    const protectionGroups = new Set(flows.filter(node => node.tab === 'ui-tab-hv-protection-01').map(node => node.id));
    assert.deepEqual(flows.filter(node => protectionGroups.has(node.group)).map(node => node.name),
        ['High-voltage settings editor']);
});

test('live graph breaks paths at gaps and nulls, clips positive fill, and uses Oslo and kW ticks', () => {
    const { scope, update } = dashboard();
    const start = Date.UTC(2026, 11, 5, 14);
    const row = (offset, loadW, setpointW = 2000) => ({
        at: start + offset, gridW: 1000, loadW, setpointW, batteryW: 500, tierW: 3000
    });
    update('msg.payload.gridLive', { start, end: start + 600000, seconds: [],
        points: [row(0, 0), row(30000, 2000), row(90000, 2000), row(180000, 2000),
            row(210000, null, null), row(240000, 0), row(270000, 0)] });
    const [grid, load, battery, ess] = scope.live.lines;
    assert.match(grid.path, /L137\.40,131\.67 M214\.80,131\.67/);
    for (const line of [load, ess]) assert.match(line.path, /M214\.80,[\d.]+\s+M266\.40,/);
    assert.match(battery.path, /M214\.80,161\.33/);
    assert.equal(scope.live.shaved, 'M72.90,131.67L85.80,131.67L85.80,72.33L72.90,131.67Z M85.80,131.67L137.40,131.67L137.40,72.33L85.80,72.33Z');
    assert.deepEqual(scope.live.wattTicks.map(tick => tick.watts), [0, 1000, 2000, 3000]);
    assert.deepEqual(scope.live.timeTicks.map(tick => tick.label), ['15:00', '15:10']);
});

test('recording reads appended plan, written and measured columns without bridging absent samples', () => {
    const { scope, update } = dashboard();
    scope.requestRecording('live');
    update('msg', { topic: 'grid-live-selection', requestId: 1, payload: {
        rows: [[0, 1000, 2000, 3000, 1], [1, 8000, 2000, 3000, 0, 3500, 3200, null],
            [2, 8000, 2000, 3000, 0, 3400, 3100, 4200]]
    } });
    const [, , written, measured, planned] = scope.recordingPlot.lines;
    assert.equal(scope.recordingPlot.high, 5000);
    assert.equal(scope.recordingPlot.hasBudget, true);
    assert.match(written.path, /M60\.15,[\d.]+h\.01 L60\.30,/);
    assert.match(measured.path, /M60\.00,[\d.]+h\.01\s+M60\.30,/);
    assert.match(planned.path, /M60\.15,[\d.]+h\.01 L60\.30,/);
    assert.ok(scope.recordingPlot.hold);
});
