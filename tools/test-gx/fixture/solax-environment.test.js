'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixtureFiles } = require('../build-fixture');

test('synthetic fixture configures the SolaX function with its emulator target', () => {
    const flows = JSON.parse(fixtureFiles().get('nodered/.node-red/flows.json').toString());
    const solax = flows.find(node => node.type === 'function' && node.id === 'solax-model');
    const tab = flows.find(node => node.type === 'tab' && node.id === solax.z);
    assert.deepEqual(tab.env.filter(entry => ['VICTRON_SOLAX_HOST', 'VICTRON_SOLAX_UNIT'].includes(entry.name)), [
        { name: 'VICTRON_SOLAX_HOST', type: 'str', value: 'venus' },
        { name: 'VICTRON_SOLAX_UNIT', type: 'num', value: 1 }
    ]);
});
