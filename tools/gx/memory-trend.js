'use strict';

const fs = require('node:fs');
const HOUR = 3600;
const MIB = 1024 ** 2;
const GROWTH_LIMIT = 2;
const nonnegative = n => Number.isFinite(n) && n >= 0;

function readJsonl(file) {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap((line, i) => {
        if (!line.trim()) return [];
        try { return [JSON.parse(line)]; }
        catch (error) { throw new Error(`${file}:${i + 1}: ${error.message}`); }
    });
}

function slope(points) {
    if (points.length < 2) return null;
    const origin = points[0].atS;
    const xs = points.map(p => (p.atS - origin) / HOUR);
    const meanX = xs.reduce((a, b) => a + b, 0) / points.length;
    const meanY = points.reduce((sum, p) => sum + p.value, 0) / points.length;
    let covariance = 0;
    let variance = 0;
    for (let i = 0; i < points.length; i++) {
        const x = xs[i] - meanX;
        covariance += x * (points[i].value - meanY);
        variance += x * x;
    }
    return variance ? covariance / variance : null;
}

function series(points) {
    const start = points[0];
    const end = points.at(-1);
    const slopePerHour = slope(points);
    return { count: points.length, start: start?.value ?? null, end: end?.value ?? null,
        change: start ? end.value - start.value : null, slopePerHour,
        growth: slopePerHour === null ? null : slopePerHour > GROWTH_LIMIT };
}

function memory(samples, cutoff, end, read) {
    const points = samples.flatMap(p => nonnegative(read(p)) ? [{ atS: p.atS, value: read(p) / 1024 }] : []);
    const minima = new Map();
    for (const p of points) {
        const bucket = Math.floor((end - p.atS) / (HOUR / 2));
        if (end - (bucket + 1) * (HOUR / 2) < cutoff) continue;
        if (!minima.has(bucket) || minima.get(bucket).value > p.value) minima.set(bucket, p);
    }
    const baseline = [...minima.values()];
    return { ...series(points), baseline, baselineTrend: series(baseline) };
}

function grouped(samples, entries, divisor, flagGrowth = true) {
    const groups = new Map();
    for (const p of samples) {
        for (const [name, value] of entries(p)) {
            if (!nonnegative(value)) throw new Error(`Invalid size for ${name} at ${p.atS}`);
            if (!groups.has(name)) groups.set(name, []);
            groups.get(name).push({ atS: p.atS, value: value / divisor });
        }
    }
    return Object.fromEntries([...groups].map(([name, points]) => {
        const { growth, ...trend } = series(points);
        return [name, flagGrowth ? { ...trend, growth } : trend];
    }));
}

function largestContextByScope(snapshot) {
    const scopes = new Map();
    for (const { scope, approxChars } of snapshot.contextSizes ?? []) {
        scopes.set(scope, Math.max(scopes.get(scope) ?? 0, approxChars));
    }
    return scopes.entries();
}

function analyze(records, snapshots = []) {
    const [header, ...samples] = records;
    if (!Number.isSafeInteger(header?.hz) || header.hz <= 0 || !samples.length) {
        throw new Error('Expected sampler header with positive hz and at least one sample');
    }
    let previous;
    let segmentStart;
    let restarts = 0;
    for (const p of samples) {
        if (!p || ![p.atS, p.rssKiB, p.cpuTicks, p.adminTtfbMs].every(nonnegative) ||
            (previous && p.atS <= previous.atS)) throw new Error('Invalid or out-of-order sampler record');
        if (!previous || p.cpuTicks < previous.cpuTicks) {
            if (previous) restarts++;
            segmentStart = p.atS;
        }
        previous = p;
    }
    const cutoff = Math.max(previous.atS - 12 * HOUR, segmentStart + HOUR);
    const window = samples.filter(p => p.atS >= cutoff);
    const first = window[0];
    const last = window.at(-1);
    const latencies = window.map(p => p.adminTtfbMs).sort((a, b) => a - b);
    const percentile = q => latencies[Math.ceil(q * latencies.length) - 1] ?? null;
    const result = {
        observedHours: (previous.atS - samples[0].atS) / HOUR,
        expectedHours: header.durationS === undefined ? null : header.durationS / HOUR,
        restarts, windowStartS: first?.atS ?? null, windowEndS: last?.atS ?? null,
        rssMiB: memory(window, cutoff, previous.atS, p => p.rssKiB),
        rssAnonMiB: memory(window, cutoff, previous.atS, p => p.memoryKiB?.RssAnon),
        stateMiBByFile: grouped(window, p => Object.entries(p.stateBytes ?? {}), MIB),
        cpuPctOfOneCore: window.length > 1 ? 100 * (last.cpuTicks - first.cpuTicks) / header.hz / (last.atS - first.atS) : null,
        adminTtfbMs: { p50: percentile(0.5), p95: percentile(0.95) },
        growthLimitMiBPerHour: GROWTH_LIMIT
    };
    if (snapshots.length) {
        if (snapshots.some(p => !nonnegative(p?.at))) throw new Error('Invalid perf snapshot timestamp');
        const ordered = snapshots.map(p => ({ ...p, atS: p.at / 1000 })).sort((a, b) => a.atS - b.atS);
        // Sampler times are elapsed seconds; F6 snapshots have independent wall-clock timestamps.
        const perfEnd = ordered.at(-1).atS;
        const recent = ordered.filter(p => p.atS >= Math.max(perfEnd - 12 * HOUR, ordered[0].atS + HOUR));
        result.perf = {
            count: recent.length,
            windowStartUtc: recent.length ? new Date(recent[0].at).toISOString() : null,
            windowEndUtc: recent.length ? new Date(recent.at(-1).at).toISOString() : null,
            memoryMiB: grouped(recent, p => Object.entries(p.memoryUsage ?? {}), MIB),
            largestContextCharsByScope: grouped(recent, largestContextByScope, 1, false),
            latestTopNodes: recent.at(-1)?.nodes ?? []
        };
    }
    return result;
}

if (require.main === module) {
    try {
        const [sampleFile, ...perfFiles] = process.argv.slice(2);
        if (!sampleFile) throw new Error('Usage: node tools\\gx\\memory-trend.js samples.jsonl [perf-*.jsonl ...]');
        console.log(JSON.stringify(analyze(readJsonl(sampleFile), perfFiles.flatMap(readJsonl)), null, 2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { analyze };
