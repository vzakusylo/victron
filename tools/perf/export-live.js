#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { TextDecoder } = require('node:util');
const { parseCaptureJson } = require('./compare-live');

const MAX_INPUT_BYTES = 16 * 1024 * 1024;
const MAX_ROWS = 100000;
const MAX_GAP_MS = 15 * 60 * 1000;
const CONTROLLER_NAME = 'Battery + Grid Controller';
const ATTESTATION_KEYS = new Set([
    'revision', 'revisionVerified', 'revisionSamples', 'flagsVerified', 'flagSamples', 'flags',
    'expectedSampleIntervalSeconds', 'workloadFrom', 'workloadTo', 'viewerSeconds', 'hourBudgetMode',
    'overTierSeconds', 'overTierCoverageSeconds', 'interveningRevisions', 'confounders'
]);

function fail(message) { throw new Error(message); }

function timestamp(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && new Date(ms).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'))
        ? ms : null;
}

function readUtf8File(file, budget) {
    let descriptor;
    try { descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)); }
    catch { fail('Could not read input file'); }
    try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile()) fail('Input must be a regular file');
        if (stat.size > MAX_INPUT_BYTES || budget.bytes + stat.size > MAX_INPUT_BYTES) fail('Input files exceed 16 MiB');
        const buffer = Buffer.alloc(MAX_INPUT_BYTES - budget.bytes + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
            const count = fs.readSync(descriptor, buffer, bytesRead, buffer.length - bytesRead, null);
            if (!count) break;
            bytesRead += count;
        }
        if (bytesRead > MAX_INPUT_BYTES - budget.bytes) fail('Input files exceed 16 MiB');
        budget.bytes += bytesRead;
        try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)); }
        catch { fail('Input file is not valid UTF-8'); }
    } finally { fs.closeSync(descriptor); }
}

function readInputs(files, budget = { bytes: 0 }) {
    const records = [];
    for (const file of files) {
        const content = readUtf8File(file, budget);
        for (const line of content.split(/\r?\n/)) {
            if (line.trim()) records.push(line);
            if (records.length > MAX_ROWS) fail('Input exceeds 100,000 performance rows');
        }
    }
    if (!records.length) fail('Input contains no performance rows');
    const rows = parseCaptureJson(`[${records.join(',')}]`);
    if (!Array.isArray(rows) || rows.length !== records.length || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        fail('Invalid performance JSONL record');
    }
    return rows;
}

function snapshotTime(value, label) {
    if (!Number.isSafeInteger(value) || value <= 0 || !Number.isFinite(new Date(value).getTime())) fail(`Invalid ${label} timestamp`);
    return new Date(value).toISOString();
}

function snapshotRows(rows) {
    const seen = new Set();
    for (const row of rows) {
        if (!Number.isSafeInteger(row.at) || row.at <= 0 || !Number.isSafeInteger(row.since) || row.since <= 0 ||
            !Number.isSafeInteger(row.pid) || row.pid <= 0 || !Number.isSafeInteger(row.memoryUsage?.rss) || row.memoryUsage.rss <= 0) {
            fail('Invalid performance snapshot identity or memoryUsage.rss');
        }
        snapshotTime(row.at, 'snapshot');
        snapshotTime(row.since, 'process start');
        if (row.at < row.since || seen.has(row.at)) fail('Duplicate timestamp or invalid process epoch in input');
        seen.add(row.at);
        if (row.stalls !== undefined && (!Array.isArray(row.stalls) || row.stalls.some(stall =>
            !stall || typeof stall !== 'object' || Array.isArray(stall) ||
            !(Number.isSafeInteger(stall.at) && stall.at > 0 || typeof stall.at === 'string' && timestamp(stall.at) !== null) ||
            !Number.isFinite(stall.delayMs) || stall.delayMs < 0 ||
            (typeof stall.at === 'number' ? stall.at : timestamp(stall.at)) > row.at))) fail('Invalid rolling stall event');
    }
    return [...rows].sort((a, b) => a.at - b.at);
}

function splitEpochs(rows) {
    const groups = [], breaks = [];
    for (const row of rows) {
        const group = groups.at(-1), previous = group?.rows.at(-1);
        const reason = !previous ? null : row.at - previous.at > MAX_GAP_MS ? 'gap exceeds 15 minutes' :
            row.pid !== previous.pid ? 'PID changed' : row.since !== previous.since ? 'process start changed' : null;
        if (reason) breaks.push({ from: new Date(previous.at).toISOString(), to: new Date(row.at).toISOString(), reason });
        if (!group || reason) groups.push({ pid: row.pid, since: row.since, rows: [row] });
        else group.rows.push(row);
    }
    return { groups, breaks };
}

function lowerBound(candidates, at, key = 'from') {
    let low = 0, high = candidates.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (candidates[middle][key] < at) low = middle + 1;
        else high = middle;
    }
    return low;
}

function candidateWindows(group, groupIndex) {
    const candidates = [], rows = group.rows, starts = [];
    let previousHour = null;
    for (let index = 0; index < rows.length; index++) {
        const hour = Math.floor(rows[index].at / 3600000);
        if (hour !== previousHour) { starts.push(index); previousHour = hour; }
    }
    for (const start of starts) {
        for (let hours = 1; hours <= 24; hours++) {
            const from = rows[start].at, to = from + hours * 60 * 60 * 1000;
            if (to > rows.at(-1).at + MAX_GAP_MS) break;
            const end = lowerBound(rows, to + 1, 'at') - 1;
            if (end <= start || to - rows[end].at > MAX_GAP_MS) continue;
            candidates.push({ from, to, durationMs: hours * 60 * 60 * 1000, pid: group.pid, since: group.since,
                samples: end - start + 1, groupIndex });
        }
    }
    return candidates;
}

function suggest(files) {
    const rows = snapshotRows(readInputs(files));
    const { groups, breaks } = splitEpochs(rows);
    const candidates = groups.flatMap((group, index) => candidateWindows(group, index));
    const durationGroups = new Map();
    for (const candidate of candidates) {
        const key = JSON.stringify([candidate.durationMs, candidate.pid, candidate.since]);
        if (!durationGroups.has(key)) durationGroups.set(key, []);
        durationGroups.get(key).push(candidate);
    }
    const matched = [], matchedGroups = new Set();
    let candidatePairCount = 0;
    for (const windows of durationGroups.values()) {
        const durationMs = windows[0].durationMs;
        windows.sort((a, b) => a.from - b.from);
        let representative = null;
        for (const after of windows) if (after.from >= windows[0].to) matchedGroups.add(after.groupIndex);
        for (const before of windows) {
            const firstAfter = lowerBound(windows, before.to);
            if (firstAfter === windows.length) continue;
            candidatePairCount += windows.length - firstAfter;
            const after = windows.at(-1);
            matchedGroups.add(before.groupIndex);
            const pair = { durationMinutes: durationMs / 60000,
                before: { from: new Date(before.from).toISOString(), to: new Date(before.to).toISOString(), samples: before.samples },
                after: { from: new Date(after.from).toISOString(), to: new Date(after.to).toISOString(), samples: after.samples } };
            if (!representative || Number(pair.before.from.slice(0, 10) !== pair.after.from.slice(0, 10)) >
                Number(representative.before.from.slice(0, 10) !== representative.after.from.slice(0, 10)) ||
                pair.after.from > representative.after.from) representative = pair;
        }
        if (representative) matched.push(representative);
    }
    matched.sort((a, b) => Number(b.before.from.slice(0, 10) !== b.after.from.slice(0, 10)) -
        Number(a.before.from.slice(0, 10) !== a.after.from.slice(0, 10)) || b.durationMinutes - a.durationMinutes);
    return { candidates: matched.slice(0, 50), candidatePairCount, listedCandidatePairCount: Math.min(matched.length, 50),
        omittedCandidatePairCount: Math.max(0, candidatePairCount - Math.min(matched.length, 50)),
        rejected: [...groups.flatMap((group, index) => group.rows.at(-1).at - group.rows[0].at < 3600000 || !matchedGroups.has(index)
            ? [{ from: new Date(group.rows[0].at).toISOString(), to: new Date(group.rows.at(-1).at).toISOString(),
                reason: group.rows.at(-1).at - group.rows[0].at < 3600000 ? 'epoch is shorter than 60 minutes' :
                    'no equal-length non-overlapping window with matching PID and process start' }] : []), ...breaks] };
}

function exactCounter(value, key, integer) {
    const counter = value?.[key];
    return counter !== undefined && (integer ? Number.isSafeInteger(counter) && counter >= 0 : Number.isFinite(counter) && counter >= 0)
        ? counter : undefined;
}

function buildSamples(selected) {
    const controllerRows = selected.map(row => {
        const matches = Array.isArray(row.nodes) ? row.nodes.filter(node => node?.name === CONTROLLER_NAME) : [];
        if (matches.length > 1) fail('Ambiguous controller counters in performance snapshot');
        return matches[0];
    });
    const controller = controllerRows.every(row => exactCounter(row, 'calls', true) !== undefined && exactCounter(row, 'syncMs', false) !== undefined);
    const encoderRows = selected.map(row => row.gridBlocks?.gridLiveHighResolution);
    const encoder = encoderRows.every(row => exactCounter(row, 'calls', true) !== undefined && exactCounter(row, 'syncMs', false) !== undefined);
    const stallsPresent = selected.every(row => Array.isArray(row.stalls));
    const stallCountPresent = selected.every(row => Number.isSafeInteger(row.stallCount) && row.stallCount >= 0);
    if (stallsPresent && selected.reduce((sum, row) => sum + row.stalls.length, 0) > 250000) {
        fail('Input exceeds 250,000 rolling stall observations');
    }
    const samples = selected.map((row, index) => {
        const sample = { at: snapshotTime(row.at, 'snapshot'), since: snapshotTime(row.since, 'process start'),
            pid: row.pid, rssBytes: row.memoryUsage.rss };
        if (controller) sample.controller = { calls: controllerRows[index].calls, syncMs: controllerRows[index].syncMs };
        if (encoder) sample.encoder = { publications: encoderRows[index].calls, syncMs: encoderRows[index].syncMs };
        if (stallCountPresent) sample.stallCount = row.stallCount;
        if (stallsPresent) sample.stalls = row.stalls.map(stall => ({ at: typeof stall.at === 'number'
            ? snapshotTime(stall.at, 'stall event') : new Date(timestamp(stall.at)).toISOString(), delayMs: stall.delayMs }));
        return sample;
    });
    return { samples, omitted: [!controller && 'controller counters', !encoder && 'encoder counters',
        !stallCountPresent && 'stallCount', !stallsPresent && 'rolling stall events'].filter(Boolean) };
}

function readAttestation(file, budget) {
    if (!file) return {};
    const parsed = parseCaptureJson(readUtf8File(file, budget));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('Attestation must be a JSON object');
    for (const key of Object.keys(parsed)) if (!ATTESTATION_KEYS.has(key)) fail(`Unsupported attestation field: ${key}`);
    if (parsed.revision !== undefined) {
        if (!parsed.revision || typeof parsed.revision !== 'object' || Array.isArray(parsed.revision) ||
            Object.keys(parsed.revision).some(key => !['sha', 'd', 'i', 'verified', 'post298Verified', 'post298EvidenceSha'].includes(key))) {
            fail('Invalid revision attestation');
        }
    }
    if (parsed.flags !== undefined && (!parsed.flags || typeof parsed.flags !== 'object' || Array.isArray(parsed.flags) ||
        Object.values(parsed.flags).some(value => typeof value !== 'boolean'))) fail('Invalid flags attestation');
    return parsed;
}

function createCapture({ rows, from, to, attestation = {} }) {
    const start = timestamp(from), end = timestamp(to);
    if (start === null || end === null || end <= start) fail('Invalid --from/--to UTC timestamps');
    const ordered = snapshotRows(rows), selected = ordered.filter(row => row.at >= start && row.at <= end);
    if (selected.length < 2) fail('Window needs at least two performance snapshots');
    for (let index = 1; index < selected.length; index++) {
        const previous = selected[index - 1], current = selected[index];
        if (current.pid !== previous.pid || current.since !== previous.since) fail('Window crosses a PID or process-start change; split it');
        if (current.at - previous.at > MAX_GAP_MS) fail('Window contains a sample gap over 15 minutes; split it');
    }
    if (selected[0].at - start > MAX_GAP_MS || end - selected.at(-1).at > MAX_GAP_MS) fail('Window edge gap exceeds 15 minutes');
    const { samples, omitted } = buildSamples(selected);
    return { capture: { schemaVersion: 1, window: { from: new Date(start).toISOString(), to: new Date(end).toISOString(), ...attestation }, samples },
        summary: { samples: samples.length, maximumGapSeconds: Math.max(...selected.slice(1).map((row, index) =>
            (row.at - selected[index].at) / 1000)), edgeGapSeconds: [(selected[0].at - start) / 1000,
            (end - selected.at(-1).at) / 1000], omitted } };
}

function parseArgs(args) {
    const options = { inputs: [] };
    for (let index = 0; index < args.length; index++) {
        const flag = args[index];
        if (flag === '--suggest') { if (options.suggest) fail('Duplicate --suggest'); options.suggest = true; continue; }
        if (flag === '--in') {
            let count = 0;
            while (args[index + 1] && !args[index + 1].startsWith('--')) { options.inputs.push(args[++index]); count++; }
            if (!count) fail('--in requires one or more JSONL files');
            continue;
        }
        if (['--from', '--to', '--attest', '--out'].includes(flag)) {
            if (options[flag.slice(2)] !== undefined || !args[index + 1] || args[index + 1].startsWith('--')) fail(`Missing or duplicate ${flag}`);
            options[flag.slice(2)] = args[++index];
            continue;
        }
        fail(`Unknown argument: ${flag}`);
    }
    if (!options.inputs.length) fail('Usage: node tools/perf/export-live.js --in <jsonl...> --from <UTC> --to <UTC> [--attest <json>] --out <file> | --suggest --in <jsonl...>');
    if (options.suggest ? ['from', 'to', 'attest', 'out'].some(key => options[key] !== undefined) :
        !options.from || !options.to || !options.out) fail('Use --suggest alone, or provide --from, --to and --out');
    return options;
}

function main(args) {
    const options = parseArgs(args);
    if (options.suggest) { console.log(JSON.stringify(suggest(options.inputs), null, 2)); return; }
    const budget = { bytes: 0 };
    const rows = snapshotRows(readInputs(options.inputs, budget));
    const attestation = readAttestation(options.attest, budget);
    const { capture, summary } = createCapture({ rows, from: options.from, to: options.to, attestation });
    const serialized = JSON.stringify(capture, null, 2) + '\n';
    if (Buffer.byteLength(serialized, 'utf8') > MAX_INPUT_BYTES) fail('Export exceeds 16 MiB');
    fs.writeFileSync(options.out, serialized, { flag: 'wx' });
    console.error(`Exported ${summary.samples} sanitized samples; maximum inter-sample gap ${summary.maximumGapSeconds}s; edge gaps ${summary.edgeGapSeconds.join('s, ')}s.`);
    console.error(`Unattested window evidence omitted: ${summary.omitted.length ? summary.omitted.join(', ') : 'none'}. Revision, flags, cadence and workload metadata require --attest.`);
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.error(`Live performance export failed: ${error.message}`); process.exitCode = 1; }
}

module.exports = { createCapture, parseArgs, readInputs, snapshotRows, splitEpochs, suggest };
