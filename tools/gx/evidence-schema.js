'use strict';

const signed = Number.isFinite;
const nonnegative = n => signed(n) && n >= 0;
const count = n => Number.isSafeInteger(n) && n >= 0;
const dated = (n, until) => count(n) && n >= Date.UTC(2026, 0, 1) && count(until) && n <= until;
const positive = n => signed(n) && n > 0;
const fraction = n => nonnegative(n) && n <= 1;
const percent = n => nonnegative(n) && n <= 100;
const cadence = n => positive(n) && n <= 10000;
const fresh = (at, now, max) => nonnegative(at) && nonnegative(now) && now - at >= 0 && now - at <= max;
const faultFree = value => value === undefined || value === false; // The producer deletes fault after a verified read-back.
const knownFault = value => value === true || typeof value === 'string' && value.length > 0;
const optional = (value, validate) => value === undefined || validate(value);
const counters = row => count(row?.calls) && nonnegative(row?.syncMs) && optional(row.totalMs, nonnegative);
const powerFields = ['gridW', 'loadW', 'maxGridW', 'maxLoadW', 'batteryW', 'setpointW'];
const grid = row => positive(row?.tierW) && powerFields.some(key => signed(row[key])) &&
    powerFields.every(key => row[key] === null || optional(row[key], signed));
const cpu = row => nonnegative(row?.at) && percent(row?.idlePct) &&
    count(row.samples) && row.samples >= 1 && count(row.low) && row.low <= row.samples &&
    (row.idlePct >= 10 || row.low > 0) && (row.idlePct <= 10 || row.low < row.samples) &&
    optional(row.top, top => Array.isArray(top) && top.every(entry => percent(entry?.pct)));
const cpuDiagnostic = row => count(row?.at) &&
    (row.sampleAt === null || count(row.sampleAt) && row.sampleAt <= row.at) &&
    (row.rejectionAt === null || count(row.rejectionAt) && row.rejectionAt <= row.at) &&
    typeof row.pending === 'boolean' &&
    [null, 'baseline', 'duplicate', 'gap', 'pending', 'reset', 'stale', 'unavailable'].includes(row.reason);
const memory = row => !!row && ['heapTotal', 'heapUsed', 'external', 'arrayBuffers'].every(key => optional(row[key], count));
const perf = row => count(row?.pid) && row.pid > 0 && nonnegative(row.since) && row.since <= row.at &&
    count(row.memoryUsage?.rss) && positive(row.memoryUsage.rss) && memory(row.memoryUsage) &&
    optional(row.maxRSSKiB, count) && optional(row.stallCount, count) &&
    optional(row.heapHistory, rows => Array.isArray(rows) && rows.every(item => nonnegative(item?.at) && memory(item))) &&
    optional(row.contextSizes, rows => Array.isArray(rows) && rows.every(item => count(item?.approxChars))) &&
    optional(row.cpu, value => value === null || cpu(value)) &&
    optional(row.cpuDiagnostic, value => cpuDiagnostic(value) && value.at <= row.at) &&
    Array.isArray(row.nodes) && row.nodes.every(counters) &&
    optional(row.gridBlocks, value => !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.values(value).every(counters));

function parseRecords(content, validate) {
    const rows = [];
    let malformed = false;
    for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try {
            const row = JSON.parse(line);
            if (validate(row)) rows.push(row);
            else malformed = true;
        } catch { malformed = true; }
    }
    return { rows, malformed };
}

module.exports = { signed, nonnegative, count, dated, positive, fraction, percent, cadence, fresh, faultFree, knownFault,
    counters, grid, cpu, perf, parseRecords };
