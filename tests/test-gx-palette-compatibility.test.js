const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const { VICTRON, virtualInputCompatibility } = require('../tools/test-gx/palette-compatibility');
const { palette } = require('../tools/test-gx/fixture-versions.json');
const flows = require('../flows.json');

test('a passing emulator does not validate wired virtual inputs on the recorded live palette', () => {
    assert.match(virtualInputCompatibility(flows, palette[VICTRON]), /require 1\.6\.65\+.*1\.6\.31/);
    assert.match(virtualInputCompatibility(flows, '1.6.64'), /cannot be validated/);
    assert.match(virtualInputCompatibility(flows, undefined), /unknown/);
    assert.equal(virtualInputCompatibility(flows, '1.6.65'), null);
    assert.equal(virtualInputCompatibility(flows, '1.7.0'), null);
    assert.equal(virtualInputCompatibility([{ id: 'standalone', type: 'victron-virtual' }], '1.6.31'), null);
    const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'tools', 'test-gx', 'palette-compatibility.js')],
        { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /DIFF live GX/);
});
