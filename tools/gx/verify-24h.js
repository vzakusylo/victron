'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { logTime, redactDiagnostic } = require('./post-deploy-health');
const knownLogErrors = require('./verify-log-config');
const schema = require('./evidence-schema');
const root = path.join(__dirname, '..', '..');
const source = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
const { featureRegistry, parseFeatureFlagJournal } = vm.runInNewContext([
    fs.readFileSync(path.join(root, 'lib', 'feature-flags.js'), 'utf8'),
    fs.readFileSync(path.join(root, 'lib', 'feature-flag-storage.js'), 'utf8'),
    '({ featureRegistry, parseFeatureFlagJournal })'
].join('\n'));

const sha = value => /^[a-f0-9]{40}$/.test(value || '');
const knownFile = /^(?:node-red\/(?:current|@[0-9a-f]{24}\.[su])|feature-flags\.jsonl|post-deploy-health\.json|perf-\d{4}-\d{2}-\d{2}\.jsonl|grid\/\d{4}-\d{2}-\d{2}-\d{2}\+[12]\.csv(?:\.gz)?|grid-summary\/\d{4}-\d{2}-\d{2}\.jsonl(?:\.gz)?|automations\/\d{4}-\d{2}-\d{2}\.jsonl)$/;
const { fresh, nonnegative, positive, signed } = schema;
const LOG_AGE = 15 * 60000;
const ROTATION_MANIFEST_MAX_AGE = LOG_AGE + 2 * 60000;
const SETPOINT_AGE = 30 * 1000;
const ROTATION_NAME = /^@[0-9a-f]{24}\.[su]$/;
const filesOf = capture => Object.fromEntries(Object.entries(capture.files).map(([name, text]) => {
    if (!knownFile.test(name) || typeof text !== 'string') throw new Error('Invalid capture file');
    return [name, Buffer.from(text, 'base64')];
}));
const text = (files, name) => files[name]?.toString('utf8');
function makeRotationManifest(capture, files, at) {
    const observedRotations = Object.keys(files).filter(name => name.startsWith('node-red/@'));
    const capturedFiles = observedRotations.map(name => name.slice('node-red/'.length)).sort();
    const listed = capture.rotationManifest === undefined ? observedRotations.map(name => name.slice('node-red/'.length)) :
        capture.rotationManifest;
    const namesValid = Array.isArray(listed) &&
        listed.every(name => typeof name === 'string' && ROTATION_NAME.test(name)) &&
        new Set(listed).size === listed.length;
    const complete = capture.rotationManifestComplete !== false &&
        (capture.rotationManifest !== undefined || observedRotations.length === 0) &&
        namesValid && listed.length === capturedFiles.length &&
        capturedFiles.every(name => listed.includes(name));
    return { at, valid: complete,
        files: namesValid ? [...listed].sort() : [], capturedFiles };
}
function validPreviousManifest(manifest, at) {
    return validRotationInventory(manifest) && manifest.at < at &&
        fresh(manifest.at, at, ROTATION_MANIFEST_MAX_AGE);
}
function validRotationInventory(inventory) {
    return inventory?.valid === true && schema.count(inventory.at) && Array.isArray(inventory.files) &&
        Array.isArray(inventory.capturedFiles) &&
        inventory.files.every(name => typeof name === 'string' && ROTATION_NAME.test(name)) &&
        inventory.files.every((name, index, files) => index === 0 || files[index - 1] < name) &&
        inventory.capturedFiles.length === inventory.files.length &&
        inventory.capturedFiles.every((name, index) => name === inventory.files[index]);
}
function validPreviousCurrentEvidence(evidence, at) {
    return evidence?.verified === true && schema.count(evidence.at) && evidence.at < at &&
        fresh(evidence.at, at, ROTATION_MANIFEST_MAX_AGE) && Array.isArray(evidence.hashes) &&
        evidence.hashes.length > 0 && evidence.hashes.length <= 128 &&
        evidence.hashes.every(hash => /^[a-f0-9]{64}$/.test(hash)) &&
        new Set(evidence.hashes).size === evidence.hashes.length;
}
function provesFromPreviousCurrent(file, next, current, previousInventory, previousCurrent, at) {
    if (!current.valid || !validRotationInventory(previousInventory) ||
        !validPreviousCurrentEvidence(previousCurrent, at)) return false;
    const currentHashes = new Set(previousCurrent.hashes);
    const rowsMatch = rows => rows.some(row =>
        currentHashes.has(createHash('sha256').update(row.line).digest('hex')));
    const name = file.name.slice('node-red/'.length);
    if (next.name === 'node-red/current') {
        return current.files.at(-1) === name && rowsMatch(file.rows);
    }
    const nextName = next.name.slice('node-red/'.length);
    const previousIndex = previousInventory.files.indexOf(name);
    const currentIndex = current.files.indexOf(name);
    return previousIndex === previousInventory.files.length - 1 &&
        currentIndex >= 0 && current.files[currentIndex + 1] === nextName &&
        !previousInventory.files.includes(nextName) && rowsMatch(next.rows);
}
function currentLogEvidence(at, rows, verified) {
    const hashes = [...new Set(rows.slice(-128).map(row =>
        createHash('sha256').update(row.line).digest('hex')))];
    return { at, verified, hashes };
}
function rotationTime(name) {
    const match = /^@([0-9a-f]{24})\.[su]$/.exec(name);
    return match ? logTime(`@${match[1]} `) : null;
}
function rotationInScope(name, start) {
    const rotatedAt = rotationTime(name);
    return rotatedAt === null || rotatedAt >= start;
}
function validRotationGaps(gaps) {
    return Array.isArray(gaps) && gaps.every(gap => gap && ROTATION_NAME.test(gap.name) &&
        (gap.before === null || ROTATION_NAME.test(gap.before)) &&
        (gap.after === null || ROTATION_NAME.test(gap.after)) && schema.count(gap.detectedAt));
}
function manifestProvesBoundary(file, next, current, previous, at, logStart) {
    if (!current.valid || !validPreviousManifest(previous, at) ||
        previous.files.some(name => !current.files.includes(name) && rotationInScope(name, logStart))) return false;
    const name = file.slice('node-red/'.length);
    const currentIndex = current.files.indexOf(name);
    const previousIndex = previous.files.indexOf(name);
    if (currentIndex < 0 || previousIndex < 0 ||
        !current.capturedFiles.includes(name) || !previous.capturedFiles.includes(name)) return false;
    if (next === 'node-red/current') {
        return previous.files.at(-1) === name && current.files.at(-1) === name;
    }
    const nextName = next.slice('node-red/'.length);
    return previous.files[previousIndex + 1] === nextName &&
        previousIndex + 1 < previous.files.length &&
        current.files[currentIndex + 1] === nextName;
}
const parsePerf = content => schema.parseRecords(content, row => nonnegative(row?.at) && schema.perf(row));
const jsonl = value => {
    if (!value) return [];
    const parsed = schema.parseRecords(value, row => row !== null && typeof row === 'object' && !Array.isArray(row));
    if (parsed.malformed) throw new Error('Invalid JSONL record');
    return parsed.rows;
};

function captureFailure(error) {
    if (error.code === 'ETIMEDOUT') return 'GX_TIMEOUT';
    if (error.code === 'ENOBUFS') return 'GX_SIZE_LIMIT';
    if (error.status !== 255) return 'GX_COMMAND';
    const stderr = String(error.stderr ?? '');
    if (/host key|identification has changed|permission denied|authentication failed/i.test(stderr)) return 'GX_SSH_AUTH';
    if (/timed out|not responding|connection reset|broken pipe|connection closed|closed by remote host|no route to host|network is unreachable/i.test(stderr)) {
        return 'GX_DISCONNECTED';
    }
    return 'GX_SSH';
}

function captureGX(host, archive, run = execFileSync) {
    if (!/^(?:[\w.-]+@)?[\w.:%[\]-]+$/.test(host || '') || host.startsWith('-')) throw new Error('Invalid GX SSH alias');
    const script = source('admin-api.js') + '\n' + source('verify-remote.js');
    const args = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=4',
        '--', host, archive ? 'node - archive' : 'node -'];
    // A failed stream is discarded. Keep both attempts inside the monitor's capture budget.
    // A daily capture transfers several days of evidence. Stay below the 180 s clock check.
    const deadline = performance.now() + (archive ? 165000 : 90000);
    let retry;
    for (;;) {
        let output;
        try {
            output = run('ssh', args, {
                input: Buffer.from(script), timeout: Math.max(1, Math.floor(deadline - performance.now())),
                maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe']
            });
        } catch (error) {
            const code = captureFailure(error);
            if (!retry && code === 'GX_DISCONNECTED' && deadline - performance.now() >= 15000) {
                retry = code;
                continue;
            }
            // Never forward the SSH command, stderr or partial telemetry into reports.
            throw Object.assign(new Error('GX capture failed'), { code });
        }
        const capture = JSON.parse(gunzipSync(output, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8'));
        if (retry) capture.transportRetry = retry;
        return capture;
    }
}

function latestGridSummary(files, now) {
    let newest = null;
    for (const [name, buffer] of Object.entries(files)) {
        if (!name.startsWith('grid-summary/')) continue;
        let content;
        try { content = (name.endsWith('.gz') ? gunzipSync(buffer, { maxOutputLength: 8 * 1024 * 1024 }) : buffer).toString('utf8'); }
        catch { return null; }
        const parsed = schema.parseRecords(content, row => nonnegative(row?.at) && schema.grid(row));
        if (parsed.malformed) return null;
        for (const row of parsed.rows) if (row.at <= now) newest = Math.max(newest ?? 0, row.at);
    }
    return newest;
}

function nodeLogPatterns(patterns) {
    if (patterns === undefined || patterns === null) return [];
    if (!Array.isArray(patterns) || patterns.length > 20) throw new Error('Invalid nodeLogIgnore pattern');
    return patterns.map(source => {
        if (typeof source !== 'string' || !source || source.length > 200) throw new Error('Invalid nodeLogIgnore pattern');
        try { return new RegExp(source); } catch { throw new Error('Invalid nodeLogIgnore pattern'); }
    });
}

function quickReport(capture, deploy, options = {}) {
    const ignore = nodeLogPatterns(options.nodeLogIgnore);
    const { at, runtime: r } = capture;
    const files = filesOf(capture);
    const registry = featureRegistry();
    const checks = [];
    const add = (id, level, detail, reason) => checks.push({ id, level, detail,
        ...(reason === undefined ? {} : { reason }) });
    const check = (id, success, good, bad, severity = 'FAIL') => add(id, success ? 'PASS' : severity, success ? good : bad);
    const label = typeof r.identity?.label === 'string' ? r.identity.label : '';
    const applied = { sha: r.identity?.sha ?? null, d: /^d#\d+/.exec(label)?.[0] ?? null,
        i: /\[(i#\d+)\]/.exec(label)?.[1] ?? null };
    const validDeploy = sha(deploy?.sha) && schema.dated(deploy?.at, at) &&
        /^d#\d+$/.test(deploy?.d || '') && /^i#\d+$/.test(deploy?.i || '');
    if (!validDeploy) add('revision', 'WARN', 'Latest apply unknown or invalid');
    else check('revision', applied.sha === deploy.sha && applied.d === deploy.d && applied.i === deploy.i,
        `${applied.d} · ${applied.i} ${applied.sha}`, 'Applied stamp does not match the successful apply artifact');
    check('node-red', r.identity?.disabled === false, 'Admin API reachable; grid controller loaded', 'Admin API or active controller unavailable');
    const rotationManifest = makeRotationManifest(capture, files, at);
    const parsedLog = name => (text(files, name) ?? '').split('\n')
        .map(line => ({ at: logTime(line), line })).filter(row => row.at !== null && row.at <= at);
    const logFiles = ['node-red/current', ...Object.keys(files).filter(name => name.startsWith('node-red/@'))]
        .filter(name => files[name] !== undefined).map(name => ({ name, rows: parsedLog(name) }));
    const current = logFiles.find(file => file.name === 'node-red/current')?.rows ?? [];
    const byLine = new Map();
    for (const file of logFiles) for (const row of file.rows) {
        if (!byLine.has(row.line)) byLine.set(row.line, new Map());
        const occurrences = byLine.get(row.line);
        if (!occurrences.has(file.name)) occurrences.set(file.name, []);
        occurrences.get(file.name).push(row);
    }
    let duplicateLogLines = 0;
    const logs = [];
    for (const occurrences of byLine.values()) {
        const sources = [...occurrences.values()];
        const representative = sources.sort((a, b) => b.length - a.length)[0];
        const retained = representative.length;
        duplicateLogLines += sources.reduce((sum, rows) => sum + rows.length, 0) - retained;
        logs.push(...representative);
    }
    logs.sort((a, b) => a.at - b.at);
    const logCaptureFailures = capture.unavailable.filter(name => /^(?:node-red\/|node-red-venus:)/.test(name));
    const logStart = validDeploy ? deploy.at - LOG_AGE : at - LOG_AGE;
    const gapScopeStart = validDeploy ? logStart : Number.NEGATIVE_INFINITY;
    const invalidPreviousGaps = options.previousRotationGaps !== undefined &&
        !validRotationGaps(options.previousRotationGaps);
    let rotationGaps = validRotationGaps(options.previousRotationGaps) ?
        options.previousRotationGaps.filter(gap => rotationInScope(gap.name, gapScopeStart)) : [];
    const previousManifest = options.previousRotationManifest;
    const inventoryCandidate = options.previousRotationInventory ?? previousManifest;
    const previousInventory = validRotationInventory(inventoryCandidate) && inventoryCandidate.at < at ?
        inventoryCandidate : null;
    if (rotationManifest.valid && previousInventory) {
        previousInventory.files.forEach((name, index, names) => {
            if (rotationManifest.files.includes(name) || !rotationInScope(name, gapScopeStart)) return;
            rotationGaps.push({ name, before: names[index - 1] ?? null, after: names[index + 1] ?? null, detectedAt: at });
        });
    }
    rotationGaps = [...new Map(rotationGaps.map(gap => [`${gap.name}:${gap.before}:${gap.after}`, gap])).values()];
    const rotationInventory = rotationManifest.valid ? rotationManifest : previousInventory;
    const continuityFiles = logFiles.map(file => ({
        ...file, rows: file.rows.filter(row => row.at >= logStart)
    })).filter(file => file.rows.length).sort((a, b) => {
        if (a.name === 'node-red/current') return 1;
        if (b.name === 'node-red/current') return -1;
        return rotationManifest.files.indexOf(a.name.slice('node-red/'.length)) -
            rotationManifest.files.indexOf(b.name.slice('node-red/'.length));
    });
    let rotationContinuity = true;
    for (let i = 0; i + 1 < continuityFiles.length; i++) {
        const file = continuityFiles[i], next = continuityFiles[i + 1];
        const nextLines = new Set(next.rows.map(row => row.line));
        if (file.rows.some(row => nextLines.has(row.line))) continue;
        if (!manifestProvesBoundary(file.name, next.name, rotationManifest, previousManifest, at, gapScopeStart) &&
            !provesFromPreviousCurrent(file, next, rotationManifest, previousInventory,
                options.previousCurrentLogEvidence, at)) {
            rotationContinuity = false;
        }
    }
    const inScopeFiles = new Set(continuityFiles.map(file => file.name.slice('node-red/'.length)));
    const restoredGap = gap => {
        const sequence = [gap.before, gap.name, gap.after].filter(Boolean);
        if (!rotationManifest.valid || !rotationContinuity ||
            sequence.some(name => !inScopeFiles.has(name) || !rotationManifest.capturedFiles.includes(name))) return false;
        const indexes = sequence.map(name => rotationManifest.files.indexOf(name));
        return indexes.every((index, i) => index >= 0 && (i === 0 || index === indexes[i - 1] + 1));
    };
    rotationGaps = rotationGaps.filter(gap => !restoredGap(gap));
    if (rotationGaps.length || invalidPreviousGaps) rotationContinuity = false;
    const currentLog = currentLogEvidence(at, current.filter(row => row.at >= logStart),
        rotationManifest.valid && rotationContinuity && logCaptureFailures.length === 0);
    const logSegments = continuityFiles.map(file => file.rows
        .map(row => row.at).sort((a, b) => a - b))
        .filter(times => times.length).map(times => ({ start: times[0], end: times.at(-1) }))
        .sort((a, b) => a.start - b.start);
    let largestLogGap = 0, coveredLogEnd = null;
    for (const segment of logSegments) {
        if (coveredLogEnd !== null && segment.start > coveredLogEnd) {
            largestLogGap = Math.max(largestLogGap, segment.start - coveredLogEnd);
        }
        coveredLogEnd = Math.max(coveredLogEnd ?? 0, segment.end);
    }
    const logGap = largestLogGap >= 60000 ?
        `${Math.floor(largestLogGap / 60000)} minute gap between retained log files` : null;
    const applyMarker = validDeploy && logs.some(row => row.at >= deploy.at - LOG_AGE && row.at <= deploy.at + LOG_AGE &&
        /Started (?:modified nodes|flows)/i.test(row.line));
    const covered = validDeploy && applyMarker &&
        current.some(row => fresh(row.at, at, LOG_AGE)) &&
        logCaptureFailures.length === 0 && rotationContinuity;
    const since = validDeploy ? logs.filter(row => row.at >= deploy.at) :
        logs.filter(row => fresh(row.at, at, LOG_AGE));
    const errors = new Map(), known = new Map();
    let ignored = 0;
    for (const { line } of since) {
        const match = /\[(error|fatal)\]\s*(?:\[([^\]]+)\]\s*)?(.*)/.exec(line);
        if (!match) continue;
        const [, severity, source, message] = match;
        const rule = severity === 'error' && knownLogErrors.find(rule =>
            rule.source.test(source ?? '') && rule.matches(message.trim()));
        if (!rule && ignore.some(pattern => pattern.test(line))) {
            ignored++;
            continue;
        }
        const counts = rule ? known : errors;
        const key = rule ? rule.reason : redactDiagnostic(message) || '(no message)';
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const warns = since.filter(row => /\[warn\]/.test(row.line)).length;
    const totalErrors = [...errors.values()].reduce((sum, count) => sum + count, 0);
    const top = [...errors].sort((a, b) => b[1] - a[1]).slice(0, 3);
    const details = [...known, ...top].map(([message, count]) => `${count}× ${message}`);
    add('node-log', totalErrors ? 'FAIL' : warns || known.size || ignored || !covered ? 'WARN' : 'PASS',
        [`${totalErrors} errors, ${ignored ? `${ignored} ignored errors, ` : ''}${warns} warnings; ${covered ? 'deploy coverage present' : 'coverage unknown'}`,
            ...(duplicateLogLines ? [`${duplicateLogLines} duplicate log lines removed`] : []),
            ...(logCaptureFailures.length ? [`${logCaptureFailures.length} log capture failures`] : []),
            ...(!rotationContinuity && logGap ? [logGap] : []),
            ...(rotationGaps.length ? [`${rotationGaps.length} previously missing rotations remain in scope`] : []),
            ...(!rotationContinuity ? ['rotation continuity unproven'] : []),
            ...details].join('; '), !covered ? 'coverage-unknown' : totalErrors ? 'observed-errors' : undefined);
    const flags = {};
    try {
        if (!schema.faultFree(r.journalPending) || !files['feature-flags.jsonl'] || r.journalHealth !== 'healthy') throw new Error('unhealthy');
        const state = parseFeatureFlagJournal(text(files, 'feature-flags.jsonl'), registry);
        for (const id of Object.keys(registry)) {
            if (!state[id] || !schema.dated(state[id].deployedAt, at) ||
                (state[id].changedAt !== undefined && !schema.dated(state[id].changedAt, at)) ||
                state[id].enabled !== r.flags?.[id]) throw new Error('state mismatch');
            flags[id] = Object.fromEntries(Object.entries(state[id]).filter(([key]) =>
                ['enabled', 'deployedAt', 'changedAt', 'changedBy'].includes(key)));
        }
        add('flags', 'PASS', Object.entries(flags).map(([id, value]) => `${id}=${value.enabled ? 'ON' : 'OFF'}`).join(', '));
    } catch { add('flags', 'FAIL', 'Journal unavailable, unhealthy or inconsistent with runtime'); }
    const silent = r.loop?.silent === true || nonnegative(r.loop?.ageMs) && r.loop.ageMs > 10000;
    check('cadence', r.loop?.silent === false && nonnegative(r.loop.ageMs) && !silent &&
        schema.cadence(r.loop.intervalP95Ms),
        `Decision p95 ${r.loop?.intervalP95Ms} ms`, 'No fresh decision heartbeat or interval samples', silent ? 'FAIL' : 'WARN');
    const write = r.write;
    const mismatch = signed(write?.value) && signed(r.setpoint) && write.value !== r.setpoint;
    const sentAt = nonnegative(write?.sent) && fresh(write.sent, r.monotonicMs, SETPOINT_AGE) && fresh(r.monotonicAt, at, SETPOINT_AGE) ?
        r.monotonicAt - (r.monotonicMs - write.sent) : null;
    const fault = schema.knownFault(write?.fault) || write?.phase === 'failed';
    // These codes are persisted in quick reports; unavailable groups missing context and read-back evidence.
    const reason = fault ? ['controller-fault', 'controller fault'] :
        r.writeChanged ? ['superseded', 'write changed during read-back'] :
        r.writeRecheckUnavailable ? ['unavailable', 'feedback recheck unavailable'] :
        write === undefined ? ['unavailable', 'feedback context unavailable'] :
        write === null || write.sent === undefined ? ['unavailable', 'not-published'] :
        !schema.faultFree(write.fault) || !signed(write.value) ? ['invalid-feedback', 'invalid feedback'] :
        write.phase !== 'verified' ? ['pending', 'pending verification'] :
        !signed(r.setpoint) || !nonnegative(r.sampledAt?.setpoint) ? ['unavailable', 'read-back unavailable'] :
        sentAt === null || !fresh(r.sampledAt.setpoint, at, SETPOINT_AGE) ? ['stale', 'stale'] :
        !validDeploy ? ['apply-time-unknown', 'apply time unknown'] :
        sentAt <= deploy.at ? ['pre-apply', 'pre-apply'] :
        r.sampledAt.setpoint < sentAt ? ['predates-write', 'read-back predates write'] :
        mismatch ? ['mismatched', 'mismatched'] : null;
    const reasonCode = reason?.[0] ?? null;
    add('setpoint', reasonCode === null ? 'PASS' :
        ['controller-fault', 'mismatched'].includes(reasonCode) ? 'FAIL' : 'WARN',
    reason === null ? `Setpoint read-back verified (${write?.value} W)` : `Setpoint read-back: ${reason[1]}`, reasonCode);
    check('bms-driver', r.bms?.status === 'ok' && fresh(Date.parse(r.bms.checkedAt), r.sampledAt?.bms, 120000) &&
        Array.isArray(r.connected) && r.connected.length > 0 && r.connected.every(value => value === 1),
    'Watchdog fresh; SerialBattery connected', 'Watchdog stale or SerialBattery disconnected');
    for (const [id, key] of [['dbus-grid', 'gridPowerW'], ['dbus-load', 'acLoadPowerW']]) {
        const stamp = r.inputs?.[key], now = r.sampledAt?.inputs;
        check(id, fresh(stamp, now, 10000), 'Input fresh', 'Input missing or stale',
            nonnegative(stamp) && nonnegative(now) && now - stamp > 10000 ? 'FAIL' : 'WARN');
    }
    const mqttFresh = (r.mqtt?.connected === undefined || r.mqtt.connected === true) &&
        fresh(r.mqtt?.receivedAt, r.sampledAt?.mqtt, 120000);
    if (r.mqttConfigured === false) add('mqtt', 'INFO', 'SolarAssistant not configured; skipped');
    else if (mqttFresh) add('mqtt', 'PASS', 'SolarAssistant telemetry fresh');
    else if (r.mqttConfigured === true) add('mqtt', 'WARN', 'SolarAssistant telemetry missing or stale');
    else add('mqtt', 'INFO', 'configuration unknown: evidence missing or unreadable');
    const newestPerf = [...Object.keys(files).filter(name => name.startsWith('perf-')),
        ...capture.unavailable.map(item => /^(perf-\d{4}-\d{2}-\d{2}\.jsonl):/.exec(item)?.[1])
        .filter(Boolean)].sort().at(-1);
    const parsedPerf = files[newestPerf] && parsePerf(text(files, newestPerf));
    const malformedPerf = parsedPerf?.malformed || capture.unavailable.some(item =>
        /^perf[/:]/.test(item) || newestPerf && item.startsWith(`${newestPerf}:`));
    if (malformedPerf) add('perf-format', 'WARN', 'Malformed performance log');
    const rows = malformedPerf ? [] : (parsedPerf?.rows ?? []).filter(row => row.at <= at);
    const last = rows.sort((a, b) => a.at - b.at).at(-1);
    const rss = fresh(last?.at, at, 15 * 60000) ? last.memoryUsage?.rss : null;
    check('rss', positive(rss), `Node-RED RSS ${positive(rss) ? Math.round(rss / 1048576) : '?'} MiB`, 'Fresh RSS unavailable', 'WARN');
    const loadAvailable = nonnegative(r.loadPerCore);
    const loadLevel = !loadAvailable || r.loadPerCore >= 1 ? 'WARN' : 'PASS';
    add('cpu-load', loadLevel, !loadAvailable ? 'One-minute load per core unavailable' :
        `One-minute load per core ${r.loadPerCore.toFixed(2)}${r.loadPerCore >= 1 ? ' (elevated)' : ''}`,
    !loadAvailable ? 'unavailable' : r.loadPerCore >= 1 ? 'elevated' : undefined);
    const cpuRow = last?.cpu;
    const cpuDiagnostic = last?.cpuDiagnostic;
    const cpuDiagnosticFresh = schema.count(cpuDiagnostic?.at) && cpuDiagnostic.at <= at &&
        fresh(cpuDiagnostic.at, at, LOG_AGE) && ['baseline', 'duplicate', 'gap', 'pending', 'reset', 'stale', 'unavailable']
            .includes(cpuDiagnostic.reason);
    const cpuDiagnosticReason = cpuDiagnosticFresh ? cpuDiagnostic.reason : null;
    const cpuAt = nonnegative(cpuRow?.at) ? cpuRow.at : null;
    const cpuStale = cpuDiagnosticReason === 'stale' || cpuAt !== null && cpuAt < at - 15 * 60000;
    const cpuFuture = cpuAt !== null && cpuAt > at;
    const idle = !cpuStale && !cpuFuture && cpuAt !== null ? cpuRow.idlePct : null;
    const cpuAvailable = schema.percent(idle);
    const cpuLevel = !cpuAvailable || idle < 10 ? 'WARN' : 'PASS';
    const cpuDetail = cpuStale ? 'CPU counters stale' : !cpuAvailable ? 'CPU counters unavailable' :
        `GX CPU busy ${(100 - idle).toFixed(1)}%${idle < 10 ? ' (elevated)' : ''}`;
    add('cpu', cpuLevel, !cpuAvailable && cpuDiagnosticReason && !['baseline', 'pending', 'unavailable'].includes(cpuDiagnosticReason) ?
        `${cpuDetail} (${cpuDiagnosticReason})` : cpuDetail,
    cpuStale ? 'stale' : !cpuAvailable ? 'unavailable' : idle < 10 ? 'elevated' : undefined);
    check('disk', schema.fraction(r.disk?.fraction) && r.disk.fraction >= 0.1 &&
        schema.count(r.disk?.bytes) && r.disk.bytes >= 100 * 1048576,
        `${schema.count(r.disk?.bytes) ? Math.floor(r.disk.bytes / 1048576) : '?'} MiB free`,
        'Less than 10% or 100 MiB free, or disk data unavailable', 'WARN');
    check('perf-log', capture.perfPresent === true && fresh(last?.at, at, 15 * 60000),
        'Performance snapshots are fresh', 'Performance snapshots missing, stale or age unknown', 'WARN');
    check('grid-log', !capture.unavailable.some(name => /^grid-(?:summary|live)(?:[/:])/.test(name)) &&
        fresh(latestGridSummary(files, at), at, LOG_AGE),
        'Grid summary log is fresh', 'Grid summary log missing, stale or age unknown', 'WARN');
    let deployHealth = deploy?.healthStatus === 'FAIL' ? 'FAIL' : 'WARN';
    try {
        const history = JSON.parse(text(files, 'post-deploy-health.json'));
        const entries = validDeploy && Array.isArray(history?.deploys) ? history.deploys.filter(entry =>
            entry?.commit === deploy.sha && entry.startedAt === deploy.at) : [];
        const inApply = sample => schema.count(sample?.at) && sample.at >= deploy.at && sample.at <= at;
        if (entries.some(entry => entry.status === 'FAIL' || Array.isArray(entry.samples) &&
            entry.samples.some(sample => inApply(sample) && (sample.status === 'FAIL' ||
            Array.isArray(sample.checks) && sample.checks.some(check => check?.level === 'FAIL'))))) deployHealth = 'FAIL';
        else if (deployHealth !== 'FAIL' && deploy?.healthStatus !== 'WARN' && !entries.some(entry => entry.status === 'WARN') &&
            entries.some(entry => schema.count(entry.finishedAt) && entry.finishedAt <= at &&
            Array.isArray(entry.samples) &&
            entry.samples.some(sample => inApply(sample) && sample.at <= entry.finishedAt && sample.status === 'OK'))) deployHealth = 'PASS';
    } catch { /* Missing or malformed history is reported as WARN below. */ }
    add('deploy-health', deployHealth, deployHealth === 'PASS' ? 'Post-deploy health history covers this apply' :
        deployHealth === 'FAIL' ? 'Post-deploy health recorded a failure for this apply' :
            'Post-deploy health recorded a warning or has no valid successful sample for this apply');
    const status = checks.some(row => row.level === 'FAIL') ? 'FAIL' : checks.some(row => row.level === 'WARN') ? 'WARN' : 'PASS';
    return { at, deploy, applied, status, checks, flags, cadenceP95Ms: r.loop?.intervalP95Ms ?? null,
        rotationManifest, rotationInventory, rotationGaps, currentLogEvidence: currentLog };
}

module.exports = { captureGX, quickReport, nodeLogPatterns, filesOf, jsonl, text, featureRegistry, sha, parsePerf };
