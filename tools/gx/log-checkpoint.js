'use strict';

const crypto = require('node:crypto');

const VERSION = 1;
const MAX_FILES = 256;
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const deploymentKey = deployment => `${deployment.sha}/${deployment.d}/${deployment.i}`;
const knownLogErrors = require('./verify-log-config');
const reasons = new Set(['capture-failed', 'checkpoint-invalid', 'checkpoint-missing', 'cursor-mismatch',
    'deploy-marker-missing', 'file-limit', 'log-capture-incomplete', 'missing-file', 'revision-change',
    'truncated-or-replaced']);

function orderedLogs(capture) {
    return Object.keys(capture.files).filter(name => /^node-red\/(?:@[0-9a-f]{24}\.[su]|current)$/.test(name))
        .filter(name => name !== 'node-red/current').sort().concat(
            Object.hasOwn(capture.files, 'node-red/current') ? ['node-red/current'] : []);
}

function snapshot(capture, names) {
    const files = [];
    for (const name of names) {
        const meta = capture.logFiles?.[name];
        const data = Buffer.from(capture.files[name], 'base64');
        if (!meta || typeof meta.identity !== 'string' || !meta.identity || meta.identity.length > 160 ||
            !Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size !== data.length ||
            !Number.isSafeInteger(meta.completeSize) || meta.completeSize < 0 || meta.completeSize > data.length ||
            meta.stable !== true) throw new Error('log-file-unavailable');
        files.push({ name, identity: meta.identity, data, completeSize: meta.completeSize });
    }
    if (!files.length || files.at(-1).name !== 'node-red/current') throw new Error('current-log-unavailable');
    if (new Set(files.map(file => file.identity)).size !== files.length) throw new Error('duplicate-log-identity');
    return files;
}

function recordAt(file, recordStart, offset) {
    if (!Number.isSafeInteger(recordStart) || !Number.isSafeInteger(offset) || recordStart < 0 || offset <= recordStart ||
        offset > file.completeSize || file.data[offset - 1] !== 10) return false;
    return sha256(file.data.subarray(recordStart, offset));
}

function lastRecord(file, end = file.completeSize) {
    if (end <= 0 || file.data[end - 1] !== 10) return null;
    const start = file.data.lastIndexOf(10, end - 2) + 1;
    return { recordStart: start, offset: end, recordHash: recordAt(file, start, end) };
}

function validCheckpoint(checkpoint, key) {
    const record = row => row && typeof row.identity === 'string' && row.identity.length <= 160 &&
        Number.isSafeInteger(row.recordStart) && row.recordStart >= 0 && Number.isSafeInteger(row.offset) &&
        row.offset > row.recordStart && /^[a-f0-9]{64}$/.test(row.recordHash || '');
    const onlyKeys = (row, keys) => row && Object.keys(row).every(name => keys.includes(name));
    const recordKeys = ['identity', 'recordStart', 'offset', 'recordHash'];
    const validAnchor = row => onlyKeys(row, ['identity', 'offset', 'recordHash']) &&
        typeof row.identity === 'string' && row.identity.length <= 160 && Number.isSafeInteger(row.offset) && row.offset > 0 &&
        /^[a-f0-9]{64}$/.test(row.recordHash || '');
    return checkpoint && checkpoint.version === VERSION && checkpoint.stream === 'node-red' &&
        onlyKeys(checkpoint, ['version', 'stream', 'deployment', 'broken', 'anchored', 'observing', 'cursor', 'files', 'counts', 'anchor']) &&
        checkpoint.deployment === key && (checkpoint.broken === null || reasons.has(checkpoint.broken)) &&
        typeof checkpoint.anchored === 'boolean' && (checkpoint.observing === undefined || typeof checkpoint.observing === 'boolean') &&
        Array.isArray(checkpoint.files) && checkpoint.files.length <= MAX_FILES &&
        checkpoint.files.every(file => onlyKeys(file, [...recordKeys, 'name']) && record(file) && typeof file.name === 'string' &&
            /^node-red\/(?:@[0-9a-f]{24}\.[su]|current)$/.test(file.name)) &&
        checkpoint.counts && onlyKeys(checkpoint.counts, ['records', 'errors', 'warnings', 'ignored', 'known']) &&
        ['records', 'errors', 'warnings', 'ignored', 'known'].every(name =>
            Number.isSafeInteger(checkpoint.counts[name]) && checkpoint.counts[name] >= 0) &&
        (checkpoint.cursor === null || record(checkpoint.cursor) && onlyKeys(checkpoint.cursor, recordKeys)) &&
        (!checkpoint.observing || checkpoint.cursor === null || checkpoint.files.some(file =>
            file.identity === checkpoint.cursor.identity && file.offset === checkpoint.cursor.offset &&
            file.recordHash === checkpoint.cursor.recordHash)) &&
        (!checkpoint.anchored || checkpoint.cursor !== null && checkpoint.files.length > 0 &&
            checkpoint.files.some(file => file.identity === checkpoint.cursor.identity &&
                file.offset === checkpoint.cursor.offset && file.recordHash === checkpoint.cursor.recordHash) && validAnchor(checkpoint.anchor)) &&
        (checkpoint.anchor === undefined || validAnchor(checkpoint.anchor));
}

function matchesCheckpoint(checkpoint, files, key) {
    if (!validCheckpoint(checkpoint, key) || !checkpoint.cursor) return 'checkpoint-invalid';
    const byIdentity = new Map(files.map(file => [file.identity, file]));
    for (const saved of checkpoint.files) {
        const file = byIdentity.get(saved.identity);
        if (!file) return 'missing-file';
        if (file.completeSize < saved.offset || recordAt(file, saved.recordStart, saved.offset) !== saved.recordHash) {
            return 'truncated-or-replaced';
        }
    }
    const active = byIdentity.get(checkpoint.cursor.identity);
    if (!active || active.completeSize < checkpoint.cursor.offset ||
        recordAt(active, checkpoint.cursor.recordStart, checkpoint.cursor.offset) !== checkpoint.cursor.recordHash) {
        return 'cursor-mismatch';
    }
    return null;
}

function emptyCheckpoint(key, broken = null) {
    return { version: VERSION, stream: 'node-red', deployment: key, broken, anchored: false,
        cursor: null, files: [], counts: { records: 0, errors: 0, warnings: 0, ignored: 0, known: 0 } };
}

function completedRecords(file, from, to) {
    const records = [];
    let start = from;
    for (let offset = from; offset < to; offset++) {
        if (file.data[offset] !== 10) continue;
        const bytes = file.data.subarray(start, offset + 1);
        records.push({ line: bytes.toString('utf8').replace(/\n$/, '').replace(/\r$/, ''),
            recordStart: start, offset: offset + 1, recordHash: sha256(bytes) });
        start = offset + 1;
    }
    return records;
}

function markerRecord(files, deploymentAt) {
    const min = deploymentAt - 15 * 60000, max = deploymentAt + 15 * 60000;
    for (let i = 0; i < files.length; i++) {
        for (const record of completedRecords(files[i], 0, files[i].completeSize)) {
            const time = require('./post-deploy-health').logTime(record.line);
            if (time !== null && time >= min && time <= max && /Started (?:modified nodes|flows)/i.test(record.line)) {
                return { fileIndex: i, ...record };
            }
        }
    }
    return null;
}

function advanceLogCheckpoint(capture, deployment, applied, previous, options = {}) {
    const reasons = [];
    const records = [];
    const validDeployment = /^[a-f0-9]{40}$/.test(deployment?.sha || '') && /^d#\d+$/.test(deployment?.d || '') &&
        /^i#\d+$/.test(deployment?.i || '') && Number.isSafeInteger(deployment?.at);
    if (!validDeployment) return { checkpoint: null, records, reasons: ['revision-change'], complete: false };
    const key = deploymentKey(deployment);
    if (previous && !options.invalidCheckpoint && previous.deployment === key && !validCheckpoint(previous, key)) {
        options = { ...options, invalidCheckpoint: 'checkpoint-invalid' };
    }
    let files;
    try {
        if (capture.unavailable?.some(name => /^(?:node-red\/|node-red-venus:)/.test(name))) throw new Error();
        files = snapshot(capture, orderedLogs(capture));
    }
    catch { reasons.push('log-capture-incomplete'); }

    let checkpoint = previous;
    const trustedApply = applied?.sha === deployment.sha && applied?.d === deployment.d && applied?.i === deployment.i;
    if (options.invalidCheckpoint) {
        checkpoint = emptyCheckpoint(key, options.invalidCheckpoint);
        reasons.push(options.invalidCheckpoint);
    } else if (checkpoint && checkpoint.deployment !== key) {
        if (trustedApply) checkpoint = null;
        else {
            checkpoint = emptyCheckpoint(key, 'revision-change');
            reasons.push('revision-change');
        }
    } else if (checkpoint?.broken) {
        reasons.push(checkpoint.broken);
    }

    if (!files) {
        checkpoint = checkpoint ?? emptyCheckpoint(key);
        checkpoint.broken = checkpoint.broken || reasons[0];
        return { checkpoint, records, reasons: [...new Set(reasons)], complete: false };
    }

    if (checkpoint?.anchored) {
        if (!trustedApply) reasons.push('revision-change');
        else {
            const broken = matchesCheckpoint(checkpoint, files, key);
            if (broken) reasons.push(broken);
            const cursorIndex = files.findIndex(file => file.identity === checkpoint.cursor.identity);
            const cursorFile = files[cursorIndex];
            if (cursorFile && recordAt(cursorFile, checkpoint.cursor.recordStart, checkpoint.cursor.offset) === checkpoint.cursor.recordHash) {
                for (let index = cursorIndex; index < files.length; index++) {
                    const file = files[index];
                    const from = index === cursorIndex ? checkpoint.cursor.offset : 0;
                    records.push(...completedRecords(file, from, file.completeSize).map(record => ({ ...record, identity: file.identity })));
                }
                checkpoint.files = files.map(file => ({ identity: file.identity, name: file.name,
                    ...lastRecord(file) })).filter(file => file.recordHash);
            }
        }
    } else if (checkpoint?.observing && checkpoint.cursor) {
        const cursorIndex = files.findIndex(file => file.identity === checkpoint.cursor.identity);
        const cursorFile = files[cursorIndex];
        if (cursorFile && recordAt(cursorFile, checkpoint.cursor.recordStart, checkpoint.cursor.offset) === checkpoint.cursor.recordHash) {
            for (let index = cursorIndex; index < files.length; index++) {
                const file = files[index];
                const from = index === cursorIndex ? checkpoint.cursor.offset : 0;
                records.push(...completedRecords(file, from, file.completeSize).map(record => ({ ...record, identity: file.identity })));
            }
        }
    } else if (!checkpoint?.broken && trustedApply) {
        const marker = markerRecord(files, deployment.at);
        if (marker) {
            const startFile = files[marker.fileIndex];
            for (let index = marker.fileIndex; index < files.length; index++) {
                const file = files[index];
                const from = index === marker.fileIndex ? marker.offset : 0;
                records.push(...completedRecords(file, from, file.completeSize).map(record => ({ ...record, identity: file.identity })));
            }
            checkpoint = emptyCheckpoint(key);
            checkpoint.anchored = true;
            checkpoint.anchor = { identity: startFile.identity, offset: marker.offset, recordHash: marker.recordHash };
            checkpoint.files = files.slice(marker.fileIndex).map(file => ({ identity: file.identity, name: file.name,
                ...lastRecord(file) })).filter(file => file.recordHash);
        } else reasons.push('deploy-marker-missing');
    } else if (!trustedApply) reasons.push('revision-change');

    if (reasons.length) {
        checkpoint = checkpoint ?? emptyCheckpoint(key);
        checkpoint.broken = checkpoint.broken || reasons[0];
    }

    for (const { line } of records) {
        if (!line) continue;
        checkpoint.counts.records++;
        const match = /\[(error|fatal)\]\s*(?:\[([^\]]+)\]\s*)?(.*)/i.exec(line);
        if (match) {
            const [, severity, source, message] = match;
            const rule = severity.toLowerCase() === 'error' && knownLogErrors.find(item =>
                item.source.test(source ?? '') && item.matches(message.trim()));
            const ignored = !rule && (options.ignorePatterns || []).some(pattern => pattern.test(line));
            if (rule) checkpoint.counts.known++;
            else if (ignored) checkpoint.counts.ignored++;
            else checkpoint.counts.errors++;
        }
        if (/\[warn\]/i.test(line)) checkpoint.counts.warnings++;
    }
    const current = files.at(-1);
    const currentLast = lastRecord(current);
    if (checkpoint.anchored && currentLast) checkpoint.cursor = { identity: current.identity, ...currentLast };
    if (checkpoint.broken && !checkpoint.anchored && !checkpoint.observing) {
        checkpoint.observing = true;
        checkpoint.files = files.map(file => ({ identity: file.identity, name: file.name,
            ...lastRecord(file) })).filter(file => file.recordHash);
        if (currentLast) checkpoint.cursor = { identity: current.identity, ...currentLast };
    } else if (checkpoint.observing && currentLast) {
        checkpoint.files = files.map(file => ({ identity: file.identity, name: file.name,
            ...lastRecord(file) })).filter(file => file.recordHash);
        checkpoint.cursor = { identity: current.identity, ...currentLast };
    }
    if (checkpoint.files.length > MAX_FILES) {
        checkpoint.files = checkpoint.files.slice(-MAX_FILES);
        checkpoint.broken = checkpoint.broken || 'file-limit';
        reasons.push('file-limit');
    }
    const uniqueReasons = [...new Set(reasons)];
    return { checkpoint, records, reasons: uniqueReasons,
        complete: checkpoint.anchored && !checkpoint.broken && uniqueReasons.length === 0 };
}

function breakLogCheckpoint(checkpoint, reason, deployment) {
    const broken = checkpoint && typeof checkpoint === 'object' ? { ...checkpoint } : null;
    if (broken) broken.broken = broken.broken || reason;
    else if (/^[a-f0-9]{40}$/.test(deployment?.sha || '') && /^d#\d+$/.test(deployment?.d || '') && /^i#\d+$/.test(deployment?.i || '')) {
        return emptyCheckpoint(deploymentKey(deployment), reason);
    }
    return broken;
}

module.exports = { advanceLogCheckpoint, breakLogCheckpoint, VERSION, MAX_FILES };
