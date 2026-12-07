'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const scenarioDir = 'tools/test-gx/scenarios/';
const gridScenarios = /^(grid-|charging(?:-|\.yml)|force-charge-|bms-)/;
const heatingScenarios = /^(heat-pump-|heating-|dhw-|defrost-)/;

const gridSource = '01 Battery + Grid Controller.js';
const heatingSource = '40 Heat pump automations.js';
const roomsSource = '71 Rooms model.js';
const roomsPage = '72 Rooms page.html';
const knownNodes = {
    e4766632305fb432: gridSource,
    'hpa-fn-01': heatingSource,
    'rooms-model': roomsSource,
    'rooms-page': roomsPage
};

function flowSources(before, after) {
    if (before.length !== after.length) return null;
    const sources = [];
    for (const [index, old] of before.entries()) {
        const next = after[index];
        if (isDeepStrictEqual(old, next)) continue;
        if (old.type === 'tab' && isDeepStrictEqual(
            { ...old, label: old.label.replace(/^d#\d+\b/, 'd#') },
            { ...next, label: next.label?.replace(/^d#\d+\b/, 'd#') })) continue;
        const source = Object.hasOwn(knownNodes, old.id) ? knownNodes[old.id] : null;
        const metadata = ({ func, initialize, finalize, format, ...node }) => node;
        if (!source || !isDeepStrictEqual(metadata(old), metadata(next))) return null;
        sources.push(source);
    }
    return sources;
}

function selectScenarios(event, paths, files, flowChanges = null) {
    if (event !== 'pull_request' || !paths) return files;
    const selected = new Set();
    for (const file of paths.flatMap(file => file === 'flows.json' && flowChanges ? flowChanges : [file])) {
        if (file.startsWith(scenarioDir)) {
            const name = file.slice(scenarioDir.length);
            if (files.includes(name)) selected.add(name);
            else return files; // A deletion or unknown scenario may affect coverage.
        } else if (/^(?:01 Battery \+ Grid Controller(?:\.init)?\.js$|lib\/grid\/)/.test(file)) {
            files.filter(name => gridScenarios.test(name)).forEach(name => selected.add(name));
        } else if (/^(?:40 Heat pump automations(?:\.init)?\.js$|lib\/heat-pump\/)/.test(file)) {
            files.filter(name => heatingScenarios.test(name)).forEach(name => selected.add(name));
        } else if (file === roomsSource || file === roomsPage) {
            files.filter(name => /^(?:rooms\.yml|stua-)/.test(name)).forEach(name => selected.add(name));
        } else if (file === 'flows.json' || /\.(?:js|html)$/.test(file) && !file.includes('/') ||
            /^(?:lib\/|tools\/|scripts\/gx-|\.github\/workflows\/test-gx\.yml$)/.test(file)) {
            return files;
        }
    }
    return files.filter(file => selected.has(file));
}

if (require.main === module) {
    const files = fs.readdirSync(path.join(__dirname, 'scenarios')).filter(name => /\.ya?ml$/.test(name)).sort();
    const paths = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8').split('\0').filter(Boolean) : null;
    let flowChanges = null;
    if (paths?.includes('flows.json')) {
        const old = execFileSync('git', ['show', `${process.argv[3]}:flows.json`], { maxBuffer: 16 * 1024 * 1024 });
        flowChanges = flowSources(JSON.parse(old), JSON.parse(fs.readFileSync('flows.json')));
    }
    const selected = selectScenarios(process.env.EVENT, paths, files, flowChanges);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `relevant=${selected.length !== 0}\nfull=${selected.length === files.length}\nfiles=${selected.join(',')}\n`);
}

module.exports = { flowSources, selectScenarios };
