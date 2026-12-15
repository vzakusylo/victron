'use strict';

const assert = require('node:assert/strict');
const { readRegistry } = require('../tools/flags-check');

const registry = readRegistry();
const flagIds = Object.keys(registry);

async function assertFlagOffMatchesMaster(id, golden, replay) {
    assert.ok(Object.hasOwn(registry, id), `Unregistered flag: ${id}`);
    for (const [label, flags] of [['unset', undefined], ['OFF', { [id]: { enabled: false } }]]) {
        const actual = await replay(flags);
        assert.equal(JSON.stringify(actual), JSON.stringify(golden), `${id} ${label} differs from master`);
    }
}

function preloadFlagsOn(global) {
    global.set('featureFlags', Object.fromEntries(flagIds.map(id => [id, { enabled: true }])));
}

function assertAllFlagsOff(global, report) {
    assert.deepEqual(report.flags.map(flag => flag.id).sort(), [...flagIds].sort());
    for (const flag of report.flags) {
        assert.equal(flag.state.enabled, false, `${flag.id} is still reported ON`);
        assert.notEqual(global.get('featureFlags')?.[flag.id]?.enabled, true, `${flag.id} is still ON at runtime`);
    }
}

module.exports = { registry, assertFlagOffMatchesMaster, preloadFlagsOn, assertAllFlagsOff };
