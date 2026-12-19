#!/usr/bin/env node
// Sync the numbered sources into flows.json and check the flow file.
//
//   node tools/flows.js sync            sync every source, bump d#<n> once if anything changed
//   node tools/flows.js sync 01 40      sync only the sources with these numbers
//   node tools/flows.js sync --no-bump  sync without touching the tab version
//   node tools/flows.js bump            bump d#<n> (after a manual edit of flows.json)
//   node tools/flows.js check           verify sync, syntax, wiring, secrets (exit 1 on a problem)
//   node tools/flows.js version         print both repository versions
//
// Source -> node mapping (no table to maintain):
//   "NN Name.js"       -> function node "Name", property `func`
//   "NN Name.init.js"  -> function node "Name", property `initialize` (On Start)
//   "NN Name.stop.js"  -> function node "Name", property `finalize` (On Stop)
//   "NN Name.html"     -> ui_template "Name" (or "Name" without a trailing " page"), property `format`
// A leading `// #libs <JSON array>` in "NN Name.js" sets `libs` on every Function
// node matched by that source name, just like `func`, without changing its code.
// `// #no-template-replay <JSON array of names>` opts directly wired templates out of replay.
// `// #bypass-exec ["name"]` removes an obsolete read-only exec feeding this function.
// `// #replace-exec true` converts a same-named exec with only stdout wired to a Function.
// `// #replace-file true` converts a same-named file sink with no downstream wires to a Function.
// Sources are embedded with LF line endings and without trailing blank lines, whatever the
// checkout uses, so the same source always gives the same flows.json.
'use strict';
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('node:util');
const { expand, includesOf } = require('./includes');
const { wrapNode, perfLib } = require('./perf/wrap-node');

const ROOT = path.resolve(__dirname, '..');
const FLOWS = path.join(ROOT, 'flows.json');
const SOURCE_RE = /^(\d\d) (.+?)(\.init\.js|\.stop\.js|\.js|\.html)$/;
const SOURCE_PROPERTIES = { '.js': 'func', '.init.js': 'initialize', '.stop.js': 'finalize', '.html': 'format' };
// Disabled inputs count too: enabling them would still leave them unwired.
const INPUT_TYPE = /^(?:inject|.+ in|victron-input-.+)$/;
const UNWIRED_INPUTS = new Map([
    ['2f42837904c91d73', {
        type: 'link in',
        reason: 'Retain the unused branch of the exported Solar forecast subflow; NR6 does not change that subflow.'
    }]
]);

function normalize(text) {
    return String(text).replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

function listSources() {
    return fs.readdirSync(ROOT).map((file) => {
        const m = file.match(SOURCE_RE);
        if (!m) return null;
        const kind = m[3];
        let text = normalize(fs.readFileSync(path.join(ROOT, file), 'utf8'));
        let libs;
        let noReplay = [];
        let bypassExec = [];
        let replaceExec = false;
        let replaceFile = false;
        let declaration;
        const seen = new Set();
        while (kind !== '.html' && (declaration = /^\/\/ #(libs|no-template-replay|bypass-exec|replace-exec|replace-file)\b([^\n]*)\n?/.exec(text))) {
            const [, key, json] = declaration;
            if (seen.has(key)) throw new Error(file + ': repeated #' + key + ' declaration.');
            seen.add(key);
            let value;
            try { value = JSON.parse(json); }
            catch (error) { throw new Error(file + ': invalid #' + key + ' JSON: ' + error.message, { cause: error }); }
            const flag = key.startsWith('replace-');
            if (flag ? value !== true : !Array.isArray(value)) {
                throw new Error(file + ': #' + key + (flag ? ' must be true.' : ' must be a JSON array.'));
            }
            if (key === 'libs') libs = value;
            else if (key === 'no-template-replay') noReplay = value;
            else if (key === 'bypass-exec') bypassExec = value;
            else if (key === 'replace-exec') replaceExec = true;
            else replaceFile = true;
            text = text.slice(declaration[0].length);
        }
        const expanded = expand(text, ROOT);
        return {
            file,
            number: m[1],
            name: m[2],
            type: kind === '.html' ? 'ui_template' : 'function',
            prop: SOURCE_PROPERTIES[kind],
            // `// #include lib/…js` lines are replaced by the file's text (tools/includes.js)
            text: normalize(kind === '.js' ? wrapNode(expanded, m[2]) : expanded),
            libs,
            noReplay,
            bypassExec,
            replaceExec,
            replaceFile
        };
    }).filter(Boolean).sort((a, b) => a.file.localeCompare(b.file));
}

function nodesFor(flows, source) {
    const names = source.type === 'ui_template'
        ? [source.name, source.name.replace(/ page$/, '')]
        : [source.name];
    for (const name of names) {
        const found = flows.filter((n) => n.type === source.type && n.name === name);
        if (found.length) return found;
    }

    return [];
}

function sourceLibs(source, node) {
    if (source.prop !== 'func') return source.libs;
    return [...(source.libs ?? node.libs ?? []).filter(lib => lib.var !== perfLib.var && lib.var !== '__perfV8'), perfLib];
}

const GRID_TELEMETRY_CACHE = 'grid-telemetry-cache-01';

function gridLiveWiring(flows, check = false) {
    let changed = 0;
    function reconcile(source, properties) {
        if (!source) return;
        const { g, ...node } = source;
        const wanted = { ...node, ...properties };
        const index = flows.findIndex(node => node.id === wanted.id);
        if (isDeepStrictEqual(flows[index], wanted)) return;
        changed++;
        if (!check) {
            if (index < 0) flows.push(wanted);
            else flows[index] = wanted;
        }
    }
    const path = '/Dc/0/Current';
    reconcile(flows.find(node => node.id === '07c74490cafdc55a'), {
        id: 'grid-live-current-01', path, name: 'Grid live battery current', x: 235, y: 172,
        pathObj: { path, type: 'float', name: 'Battery current (A)' }, roundValues: '2', wires: [[GRID_TELEMETRY_CACHE]]
    });
    reconcile(flows.find(node => node.id === 'grid-cadence-inject-01'), {
        id: 'grid-live-second-01', topic: 'grid-live-second', name: 'Grid live every 1 s',
        repeat: '1', x: 730, y: 117
    });
    const writer = flows.find(node => node.id === '66951950bfa6d862');
    const gridInput = flows.find(node => node.id === '751d13b6d943e5e5');
    const voltagePath = '/Ac/ActiveIn/L1/V';
    if (writer) reconcile(gridInput, {
        id: 'grid-line-voltage-01', type: 'victron-input-vebus', name: 'Grid L1 voltage',
        service: writer.service, serviceObj: writer.serviceObj, path: voltagePath,
        pathObj: { path: voltagePath, type: 'float', name: 'Active AC input L1 voltage (V)' },
        roundValues: '1', y: 256, wires: [[GRID_TELEMETRY_CACHE]]
    });
    const dashboard = flows.find(node => node.id === 'grid-control-status-01');
    reconcile(dashboard && {
        type: 'change', z: dashboard.z, name: 'Grid recording requests',
        rules: [{ t: 'set', p: 'topic', pt: 'msg', to: 'grid-live-select', tot: 'str' }],
        x: 470, y: 116, wires: [['e4766632305fb432']]
    }, { id: 'grid-live-select-01' });
    const dashboardWires = [['grid-live-select-01']];
    if (dashboard && (!isDeepStrictEqual(dashboard.wires, dashboardWires) || dashboard.fwdInMessages !== false)) {
        changed++;
        if (!check) {
            dashboard.wires = dashboardWires;
            dashboard.fwdInMessages = false;
        }
    }
    return changed;
}

function gridTelemetryWiring(flows, check = false) {
    const controller = flows.find(node => node.id === 'e4766632305fb432');
    if (!controller) return 0;
    const cache = flows.find(node => node.id === GRID_TELEMETRY_CACHE);
    const ids = new Set(['07c74490cafdc55a', '0ee582b64b26e2e7', 'dc7f2a1c3e8b09c4', 'pv-charger-input-01']);
    let changed = Number(!cache);
    if (!cache && !check) flows.push({
        id: GRID_TELEMETRY_CACHE, type: 'function', z: controller.z, name: 'Grid telemetry cache',
        func: '', outputs: 0, x: 510, y: 256, wires: []
    });
    for (const node of flows.filter(node => ids.has(node.id))) {
        const wires = node.wires.map(row => row.map(id => id === controller.id ? GRID_TELEMETRY_CACHE : id));
        if (isDeepStrictEqual(node.wires, wires)) continue;
        changed++;
        if (!check) node.wires = wires;
    }
    return changed;
}

function gridTierGuardWiring(flows, check = false) {
    const controller = flows.find(node => node.id === 'e4766632305fb432');
    if (!controller) return 0;
    const wires = [...controller.wires.slice(0, 10), ['902ee92400d4d4af'], ['b85e512d33d6a7cc']];
    if (controller.outputs === wires.length && isDeepStrictEqual(controller.wires, wires)) return 0;
    if (!check) {
        controller.outputs = wires.length;
        controller.wires = wires;
    }
    return 1;
}

function healthWiring(flows, check = false) {
    const page = flows.find(node => node.id === 'health-page-01');
    const poll = flows.find(node => node.id === 'health-poll-01');
    const wires = [['health-read-01']];
    const obsolete = new Set(['health-file-01', 'health-file-error-01']);
    const changed = [page, poll].some(node => node && !isDeepStrictEqual(node.wires, wires)) ||
        flows.some(node => obsolete.has(node.id));
    if (changed && !check) {
        for (const node of [page, poll]) if (node) node.wires = wires;
        for (let i = flows.length - 1; i >= 0; i--) {
            if (obsolete.has(flows[i].id)) flows.splice(i, 1);
            else if (flows[i].nodes) flows[i].nodes = flows[i].nodes.filter(id => !obsolete.has(id));
        }
    }
    return Number(changed);
}

function analyticsViewerWiring(flows, check = false) {
    const events = flows.find(node => node.id === 'hp-dashboard-viewers-01');
    const analytics = flows.find(node => node.name === 'Build analytics tab model');
    if (!events || !analytics || events.wires[0].includes(analytics.id)) return 0;
    if (!check) events.wires[0].push(analytics.id);
    return 1;
}

function meterPollWiring(flows, check = false) {
    const poll = flows.find(node => node.id === 'hp-poll-inject-01');
    const state = flows.find(node => node.id === 'hp-state-fn-01');
    const meter = flows.find(node => node.id === 'hp-tuya-meter-01');
    if (!poll || !state || !meter) return 0;
    const route = {
        id: 'hp-meter-poll-01', type: 'change', z: poll.z, name: 'Gate SA1 power meter poll',
        rules: [{ t: 'set', p: 'topic', pt: 'msg', to: 'meter-poll', tot: 'str' }],
        x: poll.x, y: poll.y + 40, wires: [[state.id]]
    };
    const index = flows.findIndex(node => node.id === route.id);
    const destinations = poll.wires[0].filter(id => id !== meter.id && id !== route.id).concat(route.id);
    const changed = !isDeepStrictEqual(flows[index], route) || !isDeepStrictEqual(poll.wires[0], destinations) ||
        !isDeepStrictEqual(state.wires[1], [meter.id]) || meter.retryTimeout !== 30000;
    if (changed && !check) {
        if (index < 0) flows.push(route);
        else flows[index] = route;
        poll.wires[0] = destinations;
        state.wires[1] = [meter.id];
        meter.retryTimeout = 30000;
    }
    return Number(changed);
}

function tuyaRetryWiring(flows, check = false) {
    const scope = ['hp-tuya-pump-01', 'hp-tuya-valve-01', 'hp-tuya-bypass-01', 'rooms-tuya-01', 'stua-tuya-01'];
    const devices = scope.map(id => flows.find(node => node.id === id && node.type === 'tuya-smart-device'));
    if (devices.some(node => !node)) return 0;
    const z = devices[0].z;
    const handler = { id: 'tuya-retry-fn', type: 'function', z, name: 'Back off Tuya reconnects',
        outputs: scope.length, x: 570, y: 4780, wires: scope.map(id => [id]) };
    const listener = { id: 'tuya-retry-status', type: 'status', z, name: 'Tuya connection status',
        scope, x: 340, y: 4780, wires: [[handler.id]] };
    let changed = 0;
    for (const desired of [listener, handler]) {
        const existing = flows.find(node => node.id === desired.id);
        if (existing && Object.entries(desired).every(([key, value]) => isDeepStrictEqual(existing[key], value))) continue;
        changed++;
        if (!check) {
            if (existing) Object.assign(existing, desired);
            else flows.push(desired);
        }
    }
    return changed;
}

function heatPumpLocalSensorFlagWiring(flows, check = false) {
    const exec = flows.find(node => node.id === 'hpls-exec-01' && node.type === 'exec');
    if (!exec || exec.addpay === 'payload') return 0;
    if (!check) exec.addpay = 'payload';
    return 1;
}

function readFlows() {
    const raw = fs.readFileSync(FLOWS, 'utf8');
    return { raw, flows: JSON.parse(raw), eol: raw.includes('\r\n') ? '\r\n' : '\n' };
}

function replayTemplates(flows, node, source) {
    const destinations = new Set((node.wires || []).flat());
    return source.noReplay.map(name => {
        const matches = flows.filter(n => n.type === 'ui_template' && n.name === name && destinations.has(n.id));
        if (matches.length !== 1) throw new Error(source.file + ': expected one directly wired template named ' + JSON.stringify(name));
        return matches[0];
    });
}

function bypassExecs(flows, node, source, checkOnly = false) {
    let removed = 0;
    for (const name of source.bypassExec) {
        const index = flows.findIndex(n => n.type === 'exec' && n.name === name);
        if (index < 0) continue;
        if (checkOnly) return true;
        const exec = flows[index];
        if (exec.wires.flat().some(id => id !== node.id) || !exec.wires[0].includes(node.id)) {
            throw new Error(source.file + ': cannot bypass ' + name + ' with other destinations');
        }
        for (const n of flows) {
            n.wires?.forEach((out, i) => {
                if (out.includes(exec.id)) n.wires[i] = [...new Set(out.flatMap(id => id !== exec.id ? [id] : n.id === node.id ? [] : [node.id]))];
            });
            if (n.nodes?.includes(exec.id)) n.nodes = n.nodes.filter(id => id !== exec.id);
        }
        flows.splice(index, 1);
        removed++;
        console.log('SYNCED    ' + source.file + ' -> bypass ' + name);
    }
    return removed;
}

function serialize(flows, eol) {
    const text = JSON.stringify(flows, null, 2);
    return eol === '\n' ? text : text.replace(/\n/g, eol);
}

function versionTab(flows) {
    return flows.find((n) => n.type === 'tab' && /d#\d+/.test(n.label || ''));
}

function bump(flows) {
    const tab = versionTab(flows);
    if (!tab) throw new Error('no tab with a d#<n> label in flows.json');
    tab.label = tab.label.replace(/d#(\d+)/, (_, n) => 'd#' + (Number(n) + 1));
    return tab.label;
}

function cmdSync(args) {
    const { anenjiTopology, anenjiTopologyUpdates } = require('./anenji-topology');
    const noBump = args.includes('--no-bump');
    const only = args.filter((a) => /^\d\d$/.test(a));
    const { flows, eol } = readFlows();
    let changed = healthWiring(flows) + analyticsViewerWiring(flows) +
        gridLiveWiring(flows) + gridTelemetryWiring(flows) + gridTierGuardWiring(flows) + meterPollWiring(flows) +
        tuyaRetryWiring(flows) + heatPumpLocalSensorFlagWiring(flows);
    const installedSolax = args.includes('--install-solax') ?
        require('./solax-topology').installSolax(flows, versionTab(flows).id) : 0;
    changed += installedSolax;
    const installAnenji = args.includes('--install-anenji');
    let installedAnenji = false;
    for (const node of installAnenji ? anenjiTopology(versionTab(flows).id) : []) {
        const existing = flows.find(item => item.id === node.id);
        if (existing) {
            const fields = (anenjiTopologyUpdates[node.id] || [])
                .filter(key => !isDeepStrictEqual(existing[key], node[key]));
            if (!fields.length) continue;
            if (existing.type !== node.type) throw Error('Unexpected Anenji node type: ' + node.id);
            for (const key of fields) existing[key] = node[key];
        } else flows.push(node);
        installedAnenji = true;
        changed++;
    }
    const installedRooms = args.includes('--install-rooms') ?
        require('./rooms-topology').installRooms(flows, versionTab(flows).id) : 0;
    changed += installedRooms;
    const installedStua = args.includes('--install-stua') ?
        require('./rooms-topology').installStua(flows, versionTab(flows).id) : 0;
    changed += installedStua;
    changed += require('./rooms-topology').stuaAvailability(flows);
    const installedVirtualDevices = args.includes('--install-virtual-devices') ?
        require('./virtual-devices-topology').installVirtualDevices(flows, versionTab(flows).id) : 0;
    changed += installedVirtualDevices;
    const installedInfluxWriter = args.includes('--install-influx-writer') ?
        require('./influx-topology').installInfluxWriter(flows, versionTab(flows).id) : 0;
    changed += installedInfluxWriter;
    const installedFeatureFlags = args.includes('--install-feature-flags') ?
        require('./feature-flags-topology').installFeatureFlags(flows, versionTab(flows).id) : 0;
    changed += installedFeatureFlags;
    for (const source of listSources()) {
        if (only.length && !only.includes(source.number) &&
            !(installedRooms && ['71', '72'].includes(source.number)) &&
            !(installedStua && ['59', '73'].includes(source.number)) &&
            !(installedVirtualDevices && source.number === '74') &&
            !(installedInfluxWriter && ['74', '75'].includes(source.number)) &&
            !(installedFeatureFlags && ['79', '80'].includes(source.number)) &&
            !(installedAnenji && ['69', '70'].includes(source.number)) &&
            !(installedSolax && ['77', '78'].includes(source.number))) continue;
        const nodes = nodesFor(flows, source);
        if (source.replaceFile && !nodes.length) {
            const matches = flows.filter(n => n.type === 'file' && n.name === source.name);
            if (matches.length !== 1 || matches[0].wires.some(out => out.length)) {
                throw new Error(source.file + ': expected one same-named append sink');
            }
            const old = matches[0];
            const { id, z, g, name, x, y, wires } = old;
            const replacement = { id, z, g, name, x, y, wires, type: 'function', outputs: 1, initialize: '', finalize: '', libs: [] };
            flows[flows.indexOf(old)] = replacement;
            nodes.push(replacement);
        }
        if (source.replaceExec && !nodes.length) {
            const matches = flows.filter(n => n.type === 'exec' && n.name === source.name);
            if (matches.length !== 1 || matches[0].wires.slice(1).some(out => out.length)) {
                throw new Error(source.file + ': expected one same-named exec with only stdout wired');
            }
            const old = matches[0];
            const { command, addpay, append, useSpawn, timer, oldrc, ...layout } = old;
            const replacement = { ...layout, type: 'function', outputs: 1, wires: [old.wires[0]] };
            flows[flows.indexOf(old)] = replacement;
            nodes.push(replacement);
        }
        if (!nodes.length) {
            console.error('NO NODE   ' + source.file + ' (expected ' + source.type + ' "' + source.name + '")');
            process.exitCode = 1;
            continue;
        }
        for (const node of nodes) {
            changed += bypassExecs(flows, node, source);
            for (const template of replayTemplates(flows, node, source)) {
                if (template.storeOutMessages === false && template.resendOnRefresh === false) continue;
                template.storeOutMessages = false;
                template.resendOnRefresh = false;
                changed++;
                console.log('SYNCED    ' + source.file + ' -> ' + template.name + ' (dashboard replay)');
            }
            const codeChanged = node[source.prop] !== source.text;
            const libs = sourceLibs(source, node);
            const libsChanged = libs !== undefined && !isDeepStrictEqual(node.libs, libs);
            if (!codeChanged && !libsChanged) continue;
            if (codeChanged) node[source.prop] = source.text;
            if (libsChanged) node.libs = libs;
            changed++;
            const fields = [codeChanged && source.prop, libsChanged && 'libs'].filter(Boolean).join(', ');
            console.log('SYNCED    ' + source.file + ' -> ' + node.name + ' (' + fields + ')');
        }
    }
    if (!changed) {
        console.log('Nothing to sync. ' + versionTab(flows).label);
        return;
    }
    if (!noBump) console.log('Tab -> ' + bump(flows));
    fs.writeFileSync(FLOWS, serialize(flows, eol));
    console.log('DONE - ' + changed + ' node(s) updated.');
}

function cmdBump() {
    const { flows, eol } = readFlows();
    console.log('Tab -> ' + bump(flows));
    fs.writeFileSync(FLOWS, serialize(flows, eol));
}

function compiles(code, what, problems, async = true) {
    try {
        // Node-RED wraps On Stop in a synchronous function.
        new Function('return (' + (async ? 'async ' : '') + 'function (msg, node, context, flow, global, env, RED) {\n' + code + '\n})');
    } catch (e) {
        problems.push(what + ': syntax error: ' + e.message);
    }
}

function cmdCheck() {
    const problems = [];
    const { raw, flows, eol } = readFlows();
    const ids = new Set(flows.map((n) => n.id));

    if (serialize(flows, eol) !== raw) problems.push('flows.json is not in canonical form (JSON.stringify, 2 spaces, no trailing newline)');
    if (ids.size !== flows.length) problems.push('duplicate node ids');
    const tabs = flows.filter((n) => n.type === 'tab');
    if (!versionTab(flows)) problems.push('no tab label with d#<n>');
    if (healthWiring(flows, true)) problems.push('Health wiring differs - run: node tools/flows.js sync');
    if (analyticsViewerWiring(flows, true)) problems.push('Analytics viewer wiring differs - run: node tools/flows.js sync');
    if (meterPollWiring(flows, true)) problems.push('SA1 meter poll wiring differs - run: node tools/flows.js sync');
    if (require('./rooms-topology').stuaAvailability(flows, true)) problems.push('Stua availability differs - run: node tools/flows.js sync');
    if (tuyaRetryWiring(flows, true)) problems.push('Tuya retry wiring differs - run: node tools/flows.js sync');
    if (heatPumpLocalSensorFlagWiring(flows, true)) problems.push('Heat-pump local sensor flag wiring differs - run: node tools/flows.js sync');
    if (gridLiveWiring(flows, true)) problems.push('Grid live current wiring differs - run: node tools/flows.js sync');
    if (gridTelemetryWiring(flows, true)) problems.push('Grid telemetry wiring differs - run: node tools/flows.js sync');
    if (gridTierGuardWiring(flows, true)) problems.push('Grid tier guard wiring differs - run: node tools/flows.js sync');

    for (const source of listSources()) {
        const nodes = nodesFor(flows, source);
        if (!nodes.length) problems.push(source.file + ': no ' + source.type + ' node named "' + source.name + '"');
        for (const node of nodes) {
            if (bypassExecs(flows, node, source, true)) problems.push(source.file + ': obsolete read exec still present - run: node tools/flows.js sync');
            for (const template of replayTemplates(flows, node, source)) {
                if (template.storeOutMessages !== false || template.resendOnRefresh !== false) {
                    problems.push(source.file + ': dashboard replay enabled on "' + template.name + '" - run: node tools/flows.js sync');
                }
            }
            if (node[source.prop] !== source.text) problems.push(source.file + ': differs from node "' + node.name + '" (' + source.prop + ') - run: node tools/flows.js sync');
            const libs = sourceLibs(source, node);
            if (libs !== undefined && !isDeepStrictEqual(node.libs, libs)) {
                problems.push(source.file + ': differs from node "' + node.name + '" (libs) - run: node tools/flows.js sync');
            }
        }
    }

    // Shared libraries must opt in explicitly; all libraries must be included.
    const libDir = path.join(ROOT, 'lib');
    const libFiles = [];
    (function walk(dir) {
        if (!fs.existsSync(dir)) return;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full);
            else if (e.name.endsWith('.js')) libFiles.push(path.relative(ROOT, full).split(path.sep).join('/'));
        }
    })(libDir);
    const users = {};
    for (const f of fs.readdirSync(ROOT).filter((x) => SOURCE_RE.test(x))) {
        for (const inc of includesOf(fs.readFileSync(path.join(ROOT, f), 'utf8'))) (users[inc] = users[inc] || []).push(f);
    }
    for (const lib of libFiles) {
        const u = users[lib] || [];
        const shared = u.length > 1 && /^\uFEFF?\/\/! @shared\r?$/m.test(fs.readFileSync(path.join(ROOT, lib), 'utf8').split('\n', 1)[0]);
        if (u.length !== 1 && !shared) problems.push(lib + ': included by ' + (u.length ? u.join(', ') : 'no numbered source') + ' (must be exactly one unless marked @shared)');
    }

    const sourced = new Set(listSources().filter((s) => s.type === 'function').map((s) => s.name));
    for (const n of flows) {
        if (n.z && !ids.has(n.z)) problems.push((n.name || n.id) + ': unknown tab / subflow ' + n.z);
        const exception = UNWIRED_INPUTS.get(n.id);
        if (INPUT_TYPE.test(n.type) && !n.wires?.some(out => out.length > 0) &&
            !(exception?.type === n.type && exception.reason.trim())) {
            problems.push(`${n.id} (${n.type}${n.name ? ': ' + n.name : ''}): unwired input; connect it, remove it, or document an exception.`);
        }
        (n.wires || []).forEach((out) => out.forEach((id) => {
            if (!ids.has(id)) problems.push((n.name || n.id) + ': wire to missing node ' + id);
        }));
        if (n.type === 'function') {
            if (!sourced.has(n.name)) problems.push('function node "' + n.name + '" has no numbered source file');
            if ((n.wires || []).length !== n.outputs) problems.push('function node "' + n.name + '": outputs ' + n.outputs + ' but ' + (n.wires || []).length + ' wire lists');
            compiles(n.func || '', 'function node "' + n.name + '"', problems);
            if (n.initialize) compiles(n.initialize, 'function node "' + n.name + '" (On Start)', problems);
            if (n.finalize) compiles(n.finalize, 'function node "' + n.name + '" (On Stop)', problems, false);
        }
        if (n.type === 'tuya-smart-device') {
            if (n.deviceId || n.deviceKey) problems.push('Tuya node "' + (n.deviceName || n.name || n.id) + '": deviceId / deviceKey must stay empty in the repository');
            if (n.storeAsCreds !== true) problems.push('Tuya node "' + (n.deviceName || n.name || n.id) + '": storeAsCreds must be true');
        }
    }

    if (problems.length) {
        problems.forEach((p) => console.error('FAIL  ' + p));
        console.error(problems.length + ' problem(s).');
        process.exit(1);
    }
    console.log('OK  ' + tabs.map((t) => t.label).join(', ') + ' - ' + flows.length + ' nodes, ' + listSources().length + ' sources in sync.');
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
case 'sync': cmdSync(args); break;
case 'bump': cmdBump(); break;
case 'check': cmdCheck(); break;
case 'version': {
    const { d, i } = require('./infra-version').versions(ROOT);
    console.log(`${d} · ${i}`);
    break;
}
default:
    console.error('usage: node tools/flows.js sync [NN ...] [--no-bump] [--install-anenji] [--install-solax] [--install-rooms] | bump | check | version');
    process.exit(2);
}
