'use strict';

const fs = require('node:fs');

const MIB = 1024 ** 2;
const MINUTE = 60 * 1000;
const MINIMUM_TREND_MS = 60 * MINUTE;
const COMPONENTS = ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers', 'nativeOther'];
const COUNTERS = ['calls', 'totalMs', 'syncMs'];

function readJsonl(file) {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).flatMap((line, i) => {
        if (!line.trim()) return [];
        try { return [JSON.parse(line)]; }
        catch (error) { throw new Error(`${file}:${i + 1}: ${error.message}`); }
    });
}

function validNumber(value) {
    return Number.isFinite(value) && value >= 0;
}

function counterValues(row) {
    const values = new Map();
    for (const node of row.nodes ?? []) {
        if (!node || typeof node.name !== 'string') continue;
        for (const key of COUNTERS) {
            if (validNumber(node[key])) values.set(`nodes/${node.name}/${key}`, node[key]);
        }
    }
    function collect(value, path) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return;
        for (const [key, child] of Object.entries(value)) {
            const childPath = `${path}/${key}`;
            if (COUNTERS.includes(key) && validNumber(child)) values.set(childPath, child);
            else if (child && typeof child === 'object') collect(child, childPath);
        }
    }
    collect(row.gridBlocks, 'gridBlocks');
    return values;
}

function hasCounterReset(previous, current) {
    const before = counterValues(previous);
    for (const [key, value] of counterValues(current)) {
        if (before.has(key) && value < before.get(key)) return true;
    }
    return false;
}

function memoryValues(row) {
    const memory = row.memoryUsage ?? {};
    const values = {
        rss: validNumber(memory.rss) ? memory.rss / MIB : null,
        heapTotal: validNumber(memory.heapTotal) ? memory.heapTotal / MIB : null,
        heapUsed: validNumber(memory.heapUsed) ? memory.heapUsed / MIB : null,
        external: validNumber(memory.external) ? memory.external / MIB : null,
        arrayBuffers: validNumber(memory.arrayBuffers) ? memory.arrayBuffers / MIB : null,
        nativeOther: null
    };
    if (validNumber(memory.rss) && validNumber(memory.heapTotal) && validNumber(memory.external)) {
        values.nativeOther = (memory.rss - memory.heapTotal - memory.external) / MIB;
    }
    return values;
}

function slope(points) {
    if (points.length < 2) return null;
    const origin = points[0].at;
    const xs = points.map(point => (point.at - origin) / 3600000);
    const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
    const meanY = points.reduce((sum, point) => sum + point.value, 0) / points.length;
    let covariance = 0, variance = 0;
    for (let i = 0; i < points.length; i++) {
        const x = xs[i] - meanX;
        covariance += x * (points[i].value - meanY);
        variance += x * x;
    }
    return variance ? covariance / variance : null;
}

function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)];
}

function analyzeSegment(rows, { warmupMs, warmupFrom, startReason, fromAt, toAt }, index, pid, since) {
    rows = rows.filter(row => row.at >= fromAt && row.at <= toAt);
    if (!rows.length) return null;
    const eligible = rows.filter(row => row.at >= warmupFrom + warmupMs);
    const first = rows[0], last = rows.at(-1);
    const start = eligible[0], end = eligible.at(-1);
    const quarterSpan = start && end ? (end.at - start.at) / 4 : 0;
    const valuesByRow = new Map(eligible.map(row => [row, memoryValues(row)]));
    const series = Object.fromEntries(COMPONENTS.map(name => [name, eligible.flatMap(row => {
        const value = valuesByRow.get(row)[name];
        return Number.isFinite(value) ? [{ at: row.at, value }] : [];
    })]));
    const quarters = Array.from({ length: 4 }, (_, i) => {
        const quarterStart = start ? start.at + i * quarterSpan : null;
        const quarterEnd = start ? start.at + (i + 1) * quarterSpan : null;
        const quarterRows = start ? eligible.filter(row => row.at >= quarterStart && row.at <= quarterEnd) : [];
        return {
            quarter: i + 1,
            startUtc: quarterStart === null ? null : new Date(quarterStart).toISOString(),
            endUtc: quarterEnd === null ? null : new Date(quarterEnd).toISOString(),
            components: Object.fromEntries(COMPONENTS.map(name => {
                const values = quarterRows.map(row => valuesByRow.get(row)[name]).filter(Number.isFinite);
                return [name, {
                    count: values.length,
                    medianMiB: median(values),
                    minMiB: values.length ? values.reduce((min, value) => Math.min(min, value), Infinity) : null
                }];
            }))
        };
    });
    const rssFirst = quarters[0].components.rss.medianMiB;
    const rssThird = quarters[2].components.rss.medianMiB;
    const rssFourth = quarters[3].components.rss.medianMiB;
    const meetsMinimumDuration = start && end && end.at - start.at >= MINIMUM_TREND_MS;
    const selectedRssQuarter = meetsMinimumDuration && Number.isFinite(rssThird) && Number.isFinite(rssFourth) ?
        (rssThird <= rssFourth ? 3 : 4) : null;
    const selectedRssMedian = selectedRssQuarter === null ? null : quarters[selectedRssQuarter - 1].components.rss.medianMiB;
    const rssRise = rssFirst > 0 && selectedRssMedian > 0 ? Math.max(0, selectedRssMedian - rssFirst) : null;
    const components = Object.fromEntries(COMPONENTS.map(name => {
        const points = series[name];
        const firstMedian = quarters[0].components[name].medianMiB;
        const selectedMedian = selectedRssQuarter === null ? null : quarters[selectedRssQuarter - 1].components[name].medianMiB;
        const quarterRise = Number.isFinite(firstMedian) && Number.isFinite(selectedMedian) ? selectedMedian - firstMedian : null;
        return [name, {
            count: points.length,
            slopeMiBPerHour: slope(points),
            firstQuarterMedianMiB: firstMedian,
            selectedQuarterMedianMiB: selectedMedian,
            selectedQuarterRiseMiB: quarterRise,
            shareOfRssRisePct: rssRise > 0 && quarterRise !== null ? 100 * quarterRise / rssRise : null
        }];
    }));
    return {
        pid, sinceUtc: new Date(since).toISOString(), segment: index, startReason,
        observed: { startUtc: new Date(first.at).toISOString(), endUtc: new Date(last.at).toISOString(), count: rows.length },
        warmupUntilUtc: new Date(warmupFrom + warmupMs).toISOString(),
        warmupDroppedCount: rows.length - eligible.length,
        analysis: {
            startUtc: start ? new Date(start.at).toISOString() : null,
            endUtc: end ? new Date(end.at).toISOString() : null,
            count: eligible.length,
            quarters, components, selectedRssQuarter,
            rssQuarterRiseMiB: rssRise
        }
    };
}

function analyze(records, options = {}) {
    const warmupMinutes = options.warmupMinutes ?? 60;
    const maxGapMinutes = options.maxGapMinutes ?? 20;
    const fromAt = options.fromUtc === undefined ? -Infinity : Date.parse(options.fromUtc);
    const toAt = options.toUtc === undefined ? Infinity : Date.parse(options.toUtc);
    if (!Number.isFinite(warmupMinutes) || warmupMinutes < 0 ||
        !Number.isFinite(maxGapMinutes) || maxGapMinutes <= 0 ||
        Number.isNaN(fromAt) || Number.isNaN(toAt) || fromAt > toAt) {
        throw new Error('Expected nonnegative warmup, positive max gap, and an ordered valid time range');
    }
    const warmupMs = warmupMinutes * MINUTE;
    const maxGapMs = maxGapMinutes * MINUTE;
    const ordered = records.map((row, index) => ({ row, index })).sort((a, b) =>
        a.row?.at - b.row?.at || a.index - b.index).map(entry => entry.row);
    const unique = ordered.filter((row, i) => i === 0 || row.at !== ordered[i - 1].at ||
        row.pid !== ordered[i - 1].pid || row.since !== ordered[i - 1].since);
    if (!unique.length || unique.some(row => !validNumber(row?.at) || !validNumber(row?.since) ||
        !validNumber(row?.pid) || row.pid === 0)) throw new Error('Expected snapshots with valid at, since, and pid');

    const segments = [];
    let rows = [], pid, since, warmupFrom, startReason;
    function flush() {
        if (rows.length) segments.push({ rows, pid, since, warmupFrom, startReason });
        rows = [];
    }
    for (const row of unique) {
        if (!rows.length) {
            pid = row.pid; since = row.since; warmupFrom = row.since; startReason = 'process-start';
            rows.push(row);
            continue;
        }
        const previous = rows.at(-1);
        if (row.pid !== pid || row.since !== since) {
            flush();
            pid = row.pid; since = row.since; warmupFrom = row.since; startReason = 'process-change';
        } else if (hasCounterReset(previous, row)) {
            flush();
            warmupFrom = row.at; startReason = 'counter-reset';
        } else if (row.at - previous.at > maxGapMs) {
            flush();
            warmupFrom = Math.max(since, warmupFrom); startReason = 'sampling-gap';
        }
        rows.push(row);
    }
    flush();
    const resultSegments = segments.map((segment, i) => analyzeSegment(segment.rows,
        { warmupMs, warmupFrom: segment.warmupFrom, startReason: segment.startReason, fromAt, toAt }, i + 1,
        segment.pid, segment.since)).filter(Boolean);
    return {
        options: { warmupMinutes, maxGapMinutes,
            ...(options.fromUtc === undefined ? {} : { fromUtc: options.fromUtc }),
            ...(options.toUtc === undefined ? {} : { toUtc: options.toUtc }) },
        segmentCount: resultSegments.length,
        segments: resultSegments
    };
}

if (require.main === module) {
    try {
        const args = process.argv.slice(2), files = [];
        const options = {};
        for (let i = 0; i < args.length; i++) {
            if (['--warmup-minutes', '--max-gap-minutes', '--from-utc', '--to-utc'].includes(args[i])) {
                const option = args[i];
                const value = args[++i];
                if (value === undefined || (option.endsWith('minutes') && !Number.isFinite(Number(value)))) {
                    throw new Error(`Invalid value for ${option}`);
                }
                const key = { '--warmup-minutes': 'warmupMinutes', '--max-gap-minutes': 'maxGapMinutes',
                    '--from-utc': 'fromUtc', '--to-utc': 'toUtc' }[option];
                options[key] = option.endsWith('minutes') ? Number(value) : value;
            } else if (args[i].startsWith('--')) throw new Error(`Unknown option: ${args[i]}`);
            else files.push(args[i]);
        }
        if (!files.length) throw new Error('Usage: node tools/gx/memory-components.js [--warmup-minutes N] [--max-gap-minutes N] [--from-utc ISO] [--to-utc ISO] perf-*.jsonl [...]');
        console.log(JSON.stringify(analyze(files.flatMap(readJsonl), options), null, 2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { analyze };
