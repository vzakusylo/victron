const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { virtualInputCompatibility } = require('../tools/test-gx/palette-compatibility');

test('wired virtual inputs require a palette with virtual input support', () => {
    const flows = [
        { id: 'source', wires: [['temperature']] },
        { id: 'temperature', type: 'victron-virtual' }
    ];
    assert.match(virtualInputCompatibility(flows, '1.6.31'), /require 1\.6\.65\+.*1\.6\.31/);
    assert.match(virtualInputCompatibility(flows, '1.6.64'), /cannot be validated/);
    assert.match(virtualInputCompatibility(flows, undefined), /unknown/);
    assert.equal(virtualInputCompatibility(flows, '1.6.65'), null);
    assert.equal(virtualInputCompatibility(flows, '1.7.0'), null);
    assert.equal(virtualInputCompatibility([{ id: 'standalone', type: 'victron-virtual' }], '1.6.31'), null);
});

test('the inventory CLI flags the production flow with an explicit incompatible version', () => {
    const cli = path.join(__dirname, '..', 'tools', 'test-gx', 'palette-compatibility.js');
    const result = spawnSync(process.execPath, [cli, '1.6.31'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /DIFF live GX.*1\.6\.31/);
    const compatible = spawnSync(process.execPath, [cli, '1.6.65'], { encoding: 'utf8' });
    assert.equal(compatible.status, 0);
    assert.match(compatible.stdout, /OK live GX palette 1\.6\.65/);
});
