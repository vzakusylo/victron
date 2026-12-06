'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { flowSources, selectScenarios } = require('../tools/test-gx/select-scenarios');

const files = ['bms-watchdog.yml', 'charging.yml', 'dhw-schedule.yml', 'grid-hour-budget.yml',
    'grid-hour-budget-late.yml', 'heating-kick.yml', 'trivial.yml'];

test('PR scenario selection maps scoped changes and unions independent files', () => {
    assert.deepEqual(selectScenarios('pull_request', ['lib/grid/hour-budget.js',
        'tools/test-gx/scenarios/heating-kick.yml'], files),
    ['bms-watchdog.yml', 'charging.yml', 'grid-hour-budget.yml', 'grid-hour-budget-late.yml', 'heating-kick.yml']);
    assert.deepEqual(selectScenarios('pull_request', ['lib/heat-pump/kick.js'], files),
        ['dhw-schedule.yml', 'heating-kick.yml']);
    assert.deepEqual(selectScenarios('pull_request', ['BACKLOG.md'], files), []);
    assert.deepEqual(selectScenarios('pull_request', ['tools/test-gx/scenarios/trivial.yml'], files), ['trivial.yml']);
});

test('master pushes, unknown bases, and shared or deleted inputs keep full coverage', () => {
    assert.deepEqual(selectScenarios('push', ['BACKLOG.md'], files), files);
    assert.deepEqual(selectScenarios('workflow_dispatch', [], files), files);
    assert.deepEqual(selectScenarios('pull_request', null, files), files);
    for (const input of ['tools/test-gx/emulator/start.sh', 'tools/test-gx/scenarios/deleted.yml',
        'scripts/gx-deploy.ps1', 'flows.json']) {
        assert.deepEqual(selectScenarios('pull_request', [input], files), files, input);
    }
});

test('editing one split scenario selects only that file; master still selects every split', () => {
    const shards = ['grid-reaction.yml', 'grid-reaction-peak.yml', 'grid-reaction-tracking.yml'];
    const changes = ['tools/test-gx/scenarios/grid-reaction-tracking.yml'];
    assert.deepEqual(selectScenarios('pull_request', changes, shards), ['grid-reaction-tracking.yml']);
    assert.deepEqual(selectScenarios('push', changes, shards), shards);
});

test('Rooms-only source and body changes select the Rooms fixture without narrowing a wire change', () => {
    const fixtureFiles = ['grid-reaction.yml', 'rooms.yml', 'stua-cold.yml', 'trivial.yml'];
    const before = [{ id: 'rooms-model', type: 'function', func: 'before', wires: [['rooms-page']] }];
    const after = [{ ...before[0], func: 'after' }];
    assert.deepEqual(selectScenarios('pull_request', ['flows.json', '72 Rooms page.html'],
        fixtureFiles, flowSources(before, after)), ['rooms.yml', 'stua-cold.yml']);
    assert.equal(flowSources(before, [{ ...after[0], wires: [[]] }]), null);
});

test('generated flow changes narrow selection only for a known function body and version bump', () => {
    const before = [{ type: 'tab', label: 'd#288 Test' },
        { id: 'e4766632305fb432', type: 'function', func: 'old', wires: [[]] }];
    const after = [{ ...before[0], label: 'd#289 Test' }, { ...before[1], func: 'new' }];
    const sources = flowSources(before, after);
    assert.deepEqual(selectScenarios('pull_request', ['flows.json'], files, sources),
        ['bms-watchdog.yml', 'charging.yml', 'grid-hour-budget.yml', 'grid-hour-budget-late.yml']);
    assert.equal(flowSources(before, [after[0], { ...after[1], wires: [['other']] }]), null);
});
