'use strict';

const fs = require('node:fs');
const path = require('node:path');

const VICTRON = '@victronenergy/node-red-contrib-victron';
const MINIMUM_VIRTUAL_INPUT = '1.6.65';

function virtualInputCompatibility(flows, version) {
    const virtual = new Set(flows.filter(node => node.type === 'victron-virtual').map(node => node.id));
    if (!flows.some(node => node.wires?.some(output => output.some(id => virtual.has(id))))) return null;
    const actual = /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : null;
    const minimum = MINIMUM_VIRTUAL_INPUT.split('.').map(Number);
    const difference = actual && (actual[0] - minimum[0] || actual[1] - minimum[1] || actual[2] - minimum[2]);
    return actual && difference >= 0 ? null :
        `wired victron-virtual inputs require ${MINIMUM_VIRTUAL_INPUT}+; palette ${version || 'unknown'} cannot be validated`;
}

if (require.main === module) {
    const flows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'flows.json'), 'utf8'));
    const version = process.argv[2] ?? require('./fixture-versions.json').palette[VICTRON];
    const issue = virtualInputCompatibility(flows, version);
    if (issue) {
        console.error(`DIFF live GX: ${issue}`);
        process.exitCode = 1;
    } else {
        console.log(`OK live GX palette ${version}`);
    }
}

module.exports = { VICTRON, MINIMUM_VIRTUAL_INPUT, virtualInputCompatibility };
