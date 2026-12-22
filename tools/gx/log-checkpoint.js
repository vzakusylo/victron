'use strict';

const crypto = require('node:crypto');

const VERSION = 5;
const MAX_FILES = 256;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const deploymentKey = deployment => `${deployment.sha}/${deployment.d}/${deployment.i}/${deployment.id}/${deployment.at}`;
const knownLogErrors = require('./verify-log-config');
const reasons = new Set(['capture-failed', 'checkpoint-corrupt', 'checkpoint-missing', 'deploy-marker-missing',
    'duplicate-log-identity', 'file-limit', 'log-capture-incomplete', 'missing-file', 'revision-change', 'truncated-or-replaced',
    'unobserved-rotation']);
const logTime = line => require('./post-deploy-health').logTime(line);
const logName = /^node-red\/(?:@[0-9a-f]{24}\.[su]|current)$/;
const rotatedName = /^node-red\/@[0-9a-f]{24}\.[su]$/;

function orderedLogs(capture) {
    return Object.keys(capture.files).filter(name => logName.test(name))
        .filter(name => name !== 'node-red/current').sort().concat(
            Object.hasOwn(capture.files, 'node-red/current') ? ['node-red/current'] : []);
}

function snapshot(capture, names) {
    const files = [];
    let incomplete = false;
    const unreadableIdentities = new Set();
    for (const name of names) {
        const meta = capture.logFiles?.[name];
        const identityValid = typeof meta?.identity === 'string' && meta.identity.length > 0 && meta.identity.length <= 160;
        let data;
        try {
            if (typeof capture.files[name] !== 'string') throw new Error('missing-log-data');
            data = Buffer.from(capture.files[name], 'base64');
        } catch {
            incomplete = true;
            if (identityValid) unreadableIdentities.add(meta.identity);
            continue;
        }
        const completeSize = data.lastIndexOf(10) + 1;
        if (!meta || !identityValid ||
            !Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size !== data.length ||
            !Number.isSafeInteger(meta.completeSize) || meta.completeSize !== completeSize || meta.stable !== true) {
            incomplete = true;
            if (identityValid) unreadableIdentities.add(meta.identity);
            continue;
        }
        files.push({ name, identity: meta.identity, data, completeSize });
    }
    return { files, duplicateIdentity: new Set(files.map(file => file.identity)).size !== files.length,
        incomplete, unreadableIdentities };
}

function observedFile(file) {
    return { identity: file.identity, name: file.name, observedSize: file.data.length,
        prefixHash: sha256(file.data), scanOffset: file.completeSize };
}

function recordAt(file, recordStart, offset) {
    if (!Number.isSafeInteger(recordStart) || !Number.isSafeInteger(offset) || recordStart < 0 || offset <= recordStart ||
        offset > file.completeSize || file.data[offset - 1] !== 10) return false;
    return sha256(file.data.subarray(recordStart, offset));
}

function lastRecord(file, end = file.completeSize) {
    if (end <= 0 || file.data[end - 1] !== 10) return null;
    const start = file.data.lastIndexOf(10, end - 2) + 1;
    return { identity: file.identity, recordStart: start, offset: end, recordHash: recordAt(file, start, end) };
}

function validCheckpoint(checkpoint, key) {
    const onlyKeys = (row, keys) => row && typeof row === 'object' && !Array.isArray(row) &&
        Object.keys(row).every(name => keys.includes(name));
    const digest = value => /^[a-f0-9]{64}$/.test(value || '');
    const observation = row => onlyKeys(row, ['identity', 'name', 'observedSize', 'prefixHash', 'scanOffset']) &&
        typeof row.identity === 'string' && row.identity.length > 0 && row.identity.length <= 160 &&
        typeof row.name === 'string' && logName.test(row.name) && Number.isSafeInteger(row.observedSize) && row.observedSize >= 0 &&
        digest(row.prefixHash) && Number.isSafeInteger(row.scanOffset) && row.scanOffset >= 0 && row.scanOffset <= row.observedSize;
    const cursor = row => onlyKeys(row, ['identity', 'recordStart', 'offset', 'recordHash']) &&
        typeof row.identity === 'string' && row.identity.length > 0 && row.identity.length <= 160 &&
        Number.isSafeInteger(row.recordStart) && row.recordStart >= 0 && Number.isSafeInteger(row.offset) &&
        row.offset > row.recordStart && digest(row.recordHash);
    const anchor = row => onlyKeys(row, ['identity', 'name', 'offset', 'recordHash']) &&
        (row.identity === null || typeof row.identity === 'string' && row.identity.length > 0 && row.identity.length <= 160) &&
        typeof row.name === 'string' && logName.test(row.name) &&
        Number.isSafeInteger(row.offset) && row.offset > 0 && digest(row.recordHash);
    const validKey = value => typeof value === 'string' && /^[a-f0-9]{40}\/d#\d+\/i#\d+\/[1-9]\d*\/[1-9]\d*$/.test(value);
    const checkpointKeys = ['version', 'stream', 'deployment', 'broken', 'anchored', 'frontier', 'observed', 'counts', 'cursor', 'anchor'];
    const legacy = checkpoint?.version === VERSION - 1;
    const expectedKeys = legacy ? checkpointKeys : [...checkpointKeys, 'transition'];
    const transition = row => onlyKeys(row, ['runtime', 'boundary', 'blocked']) &&
        onlyKeys(row.runtime, ['sha', 'd', 'i']) && /^[a-f0-9]{40}$/.test(row.runtime.sha || '') &&
        /^d#\d+$/.test(row.runtime.d || '') && /^i#\d+$/.test(row.runtime.i || '') &&
        onlyKeys(row.boundary, ['observed', 'frontier']) && Array.isArray(row.boundary.observed) &&
        row.boundary.observed.length <= MAX_FILES && row.boundary.observed.every(observation) &&
        new Set(row.boundary.observed.map(file => file.identity)).size === row.boundary.observed.length &&
        observation(row.boundary.frontier) && row.boundary.observed.some(file =>
            file.identity === row.boundary.frontier.identity && file.name === row.boundary.frontier.name &&
            file.observedSize === row.boundary.frontier.observedSize && file.prefixHash === row.boundary.frontier.prefixHash) &&
        (row.blocked === null || reasons.has(row.blocked));
    if (!checkpoint || !onlyKeys(checkpoint, expectedKeys) || ![VERSION, VERSION - 1].includes(checkpoint.version) ||
        checkpoint.stream !== 'node-red' || !validKey(checkpoint.deployment) || (key && checkpoint.deployment !== key) ||
        !(checkpoint.broken === null || reasons.has(checkpoint.broken)) || typeof checkpoint.anchored !== 'boolean' ||
        !Array.isArray(checkpoint.observed) || checkpoint.observed.length > MAX_FILES ||
        !checkpoint.observed.every(observation) || new Set(checkpoint.observed.map(file => file.identity)).size !== checkpoint.observed.length ||
        !checkpoint.counts || !onlyKeys(checkpoint.counts, ['records', 'errors', 'warnings', 'ignored', 'known']) ||
        !['records', 'errors', 'warnings', 'ignored', 'known'].every(name =>
            Number.isSafeInteger(checkpoint.counts[name]) && checkpoint.counts[name] >= 0) ||
        !(checkpoint.cursor === null || cursor(checkpoint.cursor)) ||
        !(checkpoint.frontier === null || observation(checkpoint.frontier)) ||
        !(checkpoint.anchor === undefined || anchor(checkpoint.anchor)) ||
        !(legacy || checkpoint.transition === null || transition(checkpoint.transition))) return false;
    if (checkpoint.frontier && !checkpoint.observed.some(file => file.identity === checkpoint.frontier.identity &&
        file.name === checkpoint.frontier.name && file.observedSize === checkpoint.frontier.observedSize &&
        file.prefixHash === checkpoint.frontier.prefixHash)) return false;
    if (checkpoint.cursor && !checkpoint.observed.some(file => file.identity === checkpoint.cursor.identity &&
        file.scanOffset >= checkpoint.cursor.offset)) return false;
    return !checkpoint.anchored || checkpoint.frontier !== null && checkpoint.anchor !== undefined;
}

function completedRecords(file, from, to = file.completeSize) {
    const records = [];
    let start = from;
    for (let offset = from; offset < to; offset++) {
        if (file.data[offset] !== 10) continue;
        const bytes = file.data.subarray(start, offset + 1);
        records.push({ line: bytes.toString('utf8').replace(/\n$/, '').replace(/\r$/, ''),
            identity: file.identity, recordStart: start, offset: offset + 1, recordHash: sha256(bytes) });
        start = offset + 1;
    }
    return records;
}

function markerRecord(files, deploymentAt, previous, min = deploymentAt - 15 * 60000,
    max = deploymentAt + 15 * 60000) {
    let marker = null;
    for (let i = 0; i < files.length; i++) {
        for (const record of completedRecords(files[i], 0)) {
            const time = logTime(record.line);
            if (time !== null && time >= min && time <= max && /Started (?:modified nodes|flows)/i.test(record.line)) {
                const saved = previous?.observed.find(file => file.identity === record.identity);
                if (saved && (files[i].data.length < saved.observedSize ||
                    sha256(files[i].data.subarray(0, saved.observedSize)) !== saved.prefixHash ||
                    record.recordStart < Math.max(saved.observedSize,
                        previous.anchor?.identity === record.identity ? previous.anchor.offset : 0))) continue;
                if (!saved && previous?.anchor?.identity === record.identity &&
                    record.recordStart < previous.anchor.offset) continue;
                marker = { fileIndex: i, ...record };
            }
        }
    }
    return marker;
}

function emptyCheckpoint(key, broken = null) {
    return { version: VERSION, stream: 'node-red', deployment: key, broken, anchored: false,
        frontier: null, observed: [], cursor: null, transition: null,
        counts: { records: 0, errors: 0, warnings: 0, ignored: 0, known: 0 } };
}

function upgradeCheckpoint(checkpoint) {
    const upgraded = structuredClone(checkpoint);
    if (upgraded.version === VERSION - 1) {
        upgraded.version = VERSION;
        upgraded.transition = null;
    }
    return upgraded;
}

function revisionMatches(revision, applied) {
    return revision?.sha === applied?.sha && revision?.d === applied?.d && revision?.i === applied?.i;
}

function validRevision(revision) {
    return /^[a-f0-9]{40}$/.test(revision?.sha || '') && /^d#\d+$/.test(revision?.d || '') &&
        /^i#\d+$/.test(revision?.i || '');
}

function countFaults(checkpoint, record, deploymentAt, captureAt, ignorePatterns) {
    const time = logTime(record.line);
    if (time === null || time < deploymentAt || time > captureAt) return;
    checkpoint.counts.records++;
    const match = /\[(error|fatal)\]\s*(?:\[([^\]]+)\]\s*)?(.*)/i.exec(record.line);
    if (match) {
        const [, severity, source, message] = match;
        const rule = severity.toLowerCase() === 'error' && knownLogErrors.find(item =>
            item.source.test(source ?? '') && item.matches(message.trim()));
        const ignored = !rule && ignorePatterns.some(pattern => pattern.test(record.line));
        if (rule) checkpoint.counts.known++;
        else if (ignored) checkpoint.counts.ignored++;
        else checkpoint.counts.errors++;
    }
    if (/\[warn\]/i.test(record.line)) checkpoint.counts.warnings++;
}

function checkContinuity(checkpoint, files, chainStartIdentity) {
    if (!checkpoint.frontier) return 'missing-file';
    const previous = new Map(checkpoint.observed.map(file => [file.identity, file]));
    const current = new Map(files.map(file => [file.identity, file]));
    const frontier = current.get(checkpoint.frontier.identity);
    if (!frontier) return 'missing-file';
    for (const saved of checkpoint.observed) {
        const file = current.get(saved.identity);
        if (!file) continue;
        if (file.data.length < saved.observedSize || sha256(file.data.subarray(0, saved.observedSize)) !== saved.prefixHash) {
            return 'truncated-or-replaced';
        }
    }
    if (checkpoint.cursor) {
        const cursorFile = current.get(checkpoint.cursor.identity);
        if (cursorFile && recordAt(cursorFile, checkpoint.cursor.recordStart, checkpoint.cursor.offset) !== checkpoint.cursor.recordHash) {
            return 'truncated-or-replaced';
        }
    }
    if (checkpoint.anchor?.identity) {
        const anchorFile = current.get(checkpoint.anchor.identity);
        if (anchorFile) {
            const recordStart = anchorFile.data.lastIndexOf(10, checkpoint.anchor.offset - 2) + 1;
            if (recordAt(anchorFile, recordStart, checkpoint.anchor.offset) !== checkpoint.anchor.recordHash) {
                return 'truncated-or-replaced';
            }
        }
    }
    const unexpectedRotation = files.some(file => rotatedName.test(file.name) && !previous.has(file.identity));
    if (unexpectedRotation) return 'unobserved-rotation';
    if (chainStartIdentity) {
        const startIndex = Math.max(0, checkpoint.observed.findIndex(file => file.identity === chainStartIdentity));
        const positions = new Map(files.map((file, index) => [file.identity, index]));
        const retained = checkpoint.observed.map((file, index) => ({ index, position: positions.get(file.identity) }))
            .filter(item => item.index >= startIndex && item.position !== undefined);
        if (retained.length) {
            for (let index = retained[0].index; index <= retained.at(-1).index; index++) {
                if (!positions.has(checkpoint.observed[index].identity)) return 'missing-file';
            }
            for (let index = 1; index < retained.length; index++) {
                if (retained[index].position <= retained[index - 1].position) return 'truncated-or-replaced';
            }
        }
    }
    if (!['node-red/current'].includes(frontier.name) && !rotatedName.test(frontier.name)) return 'missing-file';
    return null;
}

function advanceLogCheckpoint(capture, deployment, applied, previous, options = {}) {
    const reasons = [];
    const records = [];
    const validDeployment = /^[a-f0-9]{40}$/.test(deployment?.sha || '') && /^d#\d+$/.test(deployment?.d || '') &&
        /^i#\d+$/.test(deployment?.i || '') && Number.isSafeInteger(deployment?.id) && deployment.id > 0 &&
        Number.isSafeInteger(deployment?.at) && deployment.at > 0;
    if (!validDeployment) return { checkpoint: null, records, reasons: ['revision-change'], complete: false };
    const key = deploymentKey(deployment);
    const trustedApply = applied?.sha === deployment.sha && applied?.d === deployment.d && applied?.i === deployment.i;
    let old = previous;
    let invalid = options.invalidCheckpoint;
    const hasPrevious = options.checkpointPresent === true || old !== undefined && old !== null;
    if (hasPrevious && !validCheckpoint(old)) invalid = 'checkpoint-corrupt';
    const preserveBrokenCheckpoint = invalid === 'capture-failed' && validCheckpoint(old, key);
    const previousForMarker = validCheckpoint(old) ? upgradeCheckpoint(old) : null;
    if (invalid && !preserveBrokenCheckpoint) old = null;
    const foreign = old && old.deployment !== key;
    if (foreign && !trustedApply) {
        old = null;
        invalid = 'revision-change';
    }
    const recoveryCandidate = foreign && trustedApply && old?.transition &&
        revisionMatches(old.transition.runtime, applied) ? old : null;
    if (foreign && trustedApply && !recoveryCandidate) old = null;

    let files = [];
    let duplicateIdentity = false;
    let snapshotIncomplete = false;
    let unreadableIdentities = new Set();
    try {
        const captured = snapshot(capture, orderedLogs(capture));
        files = captured.files;
        duplicateIdentity = captured.duplicateIdentity;
        snapshotIncomplete = captured.incomplete;
        unreadableIdentities = captured.unreadableIdentities;
    }
    catch { reasons.push('log-capture-incomplete'); }
    if (snapshotIncomplete && !reasons.includes('log-capture-incomplete')) reasons.push('log-capture-incomplete');
    if (duplicateIdentity) reasons.push('duplicate-log-identity');
    const unavailableLogCapture = capture.unavailable?.some(name => /^(?:node-red\/|node-red-venus:)/.test(name));
    const captureFailed = snapshotIncomplete || unavailableLogCapture || !files.some(file => file.name === 'node-red/current');
    if (captureFailed && !reasons.includes('log-capture-incomplete')) reasons.push('log-capture-incomplete');

    const current = files.find(file => file.name === 'node-red/current');
    const captureProblem = captureFailed ? 'log-capture-incomplete' : duplicateIdentity ? 'duplicate-log-identity' :
        files.length > MAX_FILES ? 'file-limit' : null;
    const sameDeployment = old?.deployment === key;
    let pendingTransition = null;
    const invalidTransitionReason = invalid === 'capture-failed' || invalid === 'revision-change' ? invalid : null;
    if (sameDeployment && old.transition && !revisionMatches(old.transition.runtime, applied) &&
        !trustedApply && validRevision(applied)) {
        const continuity = checkContinuity(old, files, old.frontier?.identity);
        pendingTransition = { runtime: { sha: applied.sha, d: applied.d, i: applied.i },
            boundary: { observed: old.observed, frontier: old.frontier }, blocked: captureProblem || continuity || invalidTransitionReason };
    } else if (sameDeployment && old.transition) {
        const continuity = checkContinuity(old, files, old.transition.boundary.frontier.identity);
        pendingTransition = { ...old.transition, blocked: old.transition.blocked || captureProblem || continuity ||
            invalidTransitionReason || (!revisionMatches(old.transition.runtime, applied) ? 'revision-change' : null) };
    } else if (sameDeployment && validRevision(applied) && old.frontier &&
        [null, 'checkpoint-missing', 'deploy-marker-missing', 'revision-change', 'unobserved-rotation'].includes(old.broken)) {
        const continuity = checkContinuity(old, files, old.frontier.identity);
        const freshMarker = trustedApply && markerRecord(files, capture.at,
            { observed: old.observed }, capture.at - 15 * 60000, capture.at);
        if (!trustedApply || freshMarker) pendingTransition = {
            runtime: { sha: applied.sha, d: applied.d, i: applied.i },
            boundary: { observed: old.observed, frontier: old.frontier },
            blocked: captureProblem || continuity || invalidTransitionReason
        };
    }

    let recoveryMarker = null;
    let recoveryFailure = null;
    let recoveredFromLatestBoundary = false;
    if (recoveryCandidate) {
        const continuity = checkContinuity(recoveryCandidate, files,
            recoveryCandidate.transition.boundary.frontier.identity);
        recoveryFailure = captureProblem || continuity ||
            (!revisionMatches(recoveryCandidate.transition.runtime, applied) ? 'revision-change' : null) ||
            recoveryCandidate.transition.blocked;
        if (!recoveryFailure) {
            recoveryMarker = markerRecord(files, deployment.at,
                { observed: recoveryCandidate.transition.boundary.observed }, deployment.at, deployment.at + 15 * 60000);
            if (!recoveryMarker) recoveryFailure = 'deploy-marker-missing';
        }
        const captureOnlyBlock = ['capture-failed', 'log-capture-incomplete']
            .includes(recoveryCandidate.transition.blocked);
        if (recoveryFailure && (!recoveryCandidate.transition.blocked || captureOnlyBlock) &&
            !invalid && !captureProblem && !continuity && current) {
            const freshMarker = markerRecord(files, deployment.at, previousForMarker,
                deployment.at, deployment.at + 15 * 60000);
            if (freshMarker && freshMarker.fileIndex >= files.length - 2) {
                recoveryMarker = freshMarker;
                recoveryFailure = null;
                recoveredFromLatestBoundary = true;
            }
        }
    }
    const recovered = Boolean(recoveryCandidate && !invalid && !recoveryFailure && recoveryMarker);
    if (recoveryCandidate && !recovered) reasons.push(recoveryFailure || 'revision-change');

    let checkpoint = sameDeployment ? upgradeCheckpoint(old) : emptyCheckpoint(key,
        recoveryCandidate && !recovered ? recoveryFailure || 'revision-change' : null);
    if (sameDeployment) checkpoint.transition = pendingTransition;
    if (recovered) {
        checkpoint = emptyCheckpoint(key);
        checkpoint.anchored = true;
        checkpoint.anchor = { identity: recoveryMarker.identity, name: files[recoveryMarker.fileIndex].name,
            offset: recoveryMarker.offset, recordHash: recoveryMarker.recordHash };
    }
    if (invalid) {
        if (invalid === 'capture-failed' && sameDeployment) {
            checkpoint.broken = checkpoint.broken || 'capture-failed';
            reasons.push('capture-failed');
        } else {
            checkpoint = emptyCheckpoint(key, invalid === 'checkpoint-invalid' ? 'checkpoint-corrupt' : invalid);
            reasons.push(checkpoint.broken);
        }
    } else if (sameDeployment && checkpoint.broken) {
        reasons.push(checkpoint.broken);
    }

    let marker = null;
    if (!recovered && !checkpoint.anchored && !checkpoint.broken && trustedApply && current) {
        marker = markerRecord(files, deployment.at, previousForMarker);
        if (!marker) reasons.push('deploy-marker-missing');
        else if (marker.fileIndex < files.length - 2) reasons.push('unobserved-rotation');
        else {
            checkpoint.anchored = true;
            checkpoint.anchor = { identity: marker.identity, name: files[marker.fileIndex].name,
                offset: marker.offset, recordHash: marker.recordHash };
        }
    } else if (!trustedApply) reasons.push('revision-change');

    if (sameDeployment && !pendingTransition && checkpoint.anchored && !checkpoint.broken) {
        const continuity = checkContinuity(checkpoint, files);
        if (continuity) reasons.push(continuity);
    }

    if (pendingTransition?.blocked) reasons.push(pendingTransition.blocked);
    const priorObservations = recovered && !recoveredFromLatestBoundary ?
        new Map(recoveryCandidate.transition.boundary.observed.map(file => [file.identity, file])) :
        sameDeployment ? new Map(old.observed.map(file => [file.identity, file])) : new Map();
    const seenRecords = new Set();
    for (const file of files) {
        const saved = priorObservations.get(file.identity);
        let from = saved?.scanOffset ?? 0;
        if (saved && (file.data.length < saved.observedSize ||
            sha256(file.data.subarray(0, saved.observedSize)) !== saved.prefixHash)) {
            from = 0;
            if (!reasons.includes('truncated-or-replaced')) reasons.push('truncated-or-replaced');
        }
        for (const record of completedRecords(file, from)) {
            const recordKey = `${record.identity}\0${record.offset}\0${record.recordHash}`;
            if (seenRecords.has(recordKey)) continue;
            seenRecords.add(recordKey);
            records.push(record);
            countFaults(checkpoint, record, deployment.at, capture.at, options.ignorePatterns || []);
        }
    }

    if (files.length > MAX_FILES) reasons.push('file-limit');
    const uniqueFiles = new Map();
    for (const file of files) {
        if (!uniqueFiles.has(file.identity) || file.name === 'node-red/current') uniqueFiles.set(file.identity, file);
    }
    const observed = [...uniqueFiles.values()].map(observedFile);
    const observedIdentities = new Set(observed.map(file => file.identity));
    const unavailableNames = new Set((capture.unavailable || [])
        .map(item => /^(node-red\/(?:@[0-9a-f]{24}\.[su]|current)):/i.exec(item)?.[1])
        .filter(Boolean));
    if (sameDeployment) for (const saved of old.observed) {
        if ((unreadableIdentities.has(saved.identity) || unavailableNames.has(saved.name) ||
            unavailableLogCapture) &&
            !observedIdentities.has(saved.identity)) {
            observed.push(saved);
            observedIdentities.add(saved.identity);
        }
    }
    if (!files.length && sameDeployment) for (const saved of old.observed) {
        if (!observedIdentities.has(saved.identity)) {
            observed.push(saved);
            observedIdentities.add(saved.identity);
        }
    }
    if (!current && checkpoint.frontier && !observed.some(file => file.identity === checkpoint.frontier.identity)) {
        const previousFrontier = sameDeployment && old.observed.find(file => file.identity === checkpoint.frontier.identity);
        if (previousFrontier) observed.push(previousFrontier);
    }
    checkpoint.observed = observed.slice(-MAX_FILES);
    checkpoint.frontier = current ? observedFile(current) : checkpoint.frontier;
    if (checkpoint.anchor?.identity && !captureFailed && !files.some(file => file.identity === checkpoint.anchor.identity)) {
        checkpoint.anchor = { ...checkpoint.anchor, identity: null };
    }
    const lastCaptured = [...files].reverse().map(file => lastRecord(file)).find(Boolean);
    if (lastCaptured && checkpoint.observed.some(file => file.identity === lastCaptured.identity)) checkpoint.cursor = lastCaptured;
    else if (files.length) checkpoint.cursor = null;
    if (reasons.length) checkpoint.broken = checkpoint.broken || reasons[0];
    const uniqueReasons = [...new Set(reasons)];
    return { checkpoint, records, reasons: uniqueReasons,
        complete: checkpoint.anchored && !checkpoint.broken && uniqueReasons.length === 0 };
}

function breakLogCheckpoint(checkpoint, reason, deployment, checkpointPresent = false) {
    const validDeployment = /^[a-f0-9]{40}$/.test(deployment?.sha || '') && /^d#\d+$/.test(deployment?.d || '') &&
        /^i#\d+$/.test(deployment?.i || '') && Number.isSafeInteger(deployment?.id) && deployment.id > 0 &&
        Number.isSafeInteger(deployment?.at) && deployment.at > 0;
    if (validCheckpoint(checkpoint)) {
        if (validDeployment && checkpoint.deployment !== deploymentKey(deployment)) {
            return emptyCheckpoint(deploymentKey(deployment), reason);
        }
        const transition = checkpoint.transition ? {
            transition: { ...checkpoint.transition, blocked: checkpoint.transition.blocked || reason }
        } : {};
        return { ...checkpoint, ...transition, broken: checkpoint.broken || reason };
    }
    if (validDeployment) {
        return emptyCheckpoint(deploymentKey(deployment), checkpointPresent || checkpoint ? 'checkpoint-corrupt' : reason);
    }
    return null;
}

module.exports = { advanceLogCheckpoint, breakLogCheckpoint, VERSION, MAX_FILES };
