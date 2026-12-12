'use strict';

const { readFileSync } = require('node:fs');

const NODE = 'Battery + Grid Controller';
const BASELINE = Object.freeze({ callsPerSecond: 6.8, msPerCall: 7.9, functionCorePct: 6.8 * 7.9 / 10 });

function compare(snapshots, from, to) {
    if (![from, to].every(Number.isSafeInteger) || from >= to) throw new Error('Specify an ordered UTC comparison window');
    const window = snapshots.filter(row => row.at >= from && row.at <= to).sort((a, b) => a.at - b.at);
    if (window.length < 2) throw new Error('Need at least two perf snapshots inside the window');
    const first = window[0], last = window.at(-1);
    const valid = n => Number.isFinite(n) && n >= 0;
    const counts = window.map(row => {
        if (!Number.isSafeInteger(row.since) || row.since !== first.since || row.since > row.at) {
            throw new Error('Perf counter epoch changed inside the window');
        }
        const matches = row.nodes?.filter(node => node.name === NODE);
        if (matches?.length !== 1 || !Number.isSafeInteger(matches[0].calls) ||
            !valid(matches[0].calls) || !valid(matches[0].totalMs)) {
            throw new Error(`Missing or invalid ${NODE} counters in a snapshot`);
        }
        return matches[0];
    });
    for (let i = 1; i < counts.length; i++) {
        if (window[i].at <= window[i - 1].at || counts[i].calls < counts[i - 1].calls ||
            counts[i].totalMs < counts[i - 1].totalMs) {
            throw new Error('Duplicate, unordered or reset perf counters inside the window');
        }
        if (window[i].at - window[i - 1].at > 15 * 60000) throw new Error('Perf snapshot gap exceeds 15 minutes');
    }
    const durationMs = last.at - first.at;
    const calls = counts.at(-1).calls - counts[0].calls;
    const totalMs = counts.at(-1).totalMs - counts[0].totalMs;
    if (!calls) throw new Error(`No ${NODE} calls in the measured interval`);
    const measured = { callsPerSecond: 1000 * calls / durationMs, msPerCall: totalMs / calls,
        functionCorePct: 100 * totalMs / durationMs };
    if (counts.some(({ syncMs }, i) => syncMs !== undefined &&
        (!valid(syncMs) || syncMs < counts[i - 1]?.syncMs))) {
        throw new Error('Invalid or reset sync counters inside the window');
    }
    const sync = counts.every(count => count.syncMs !== undefined) ? counts.at(-1).syncMs - counts[0].syncMs : undefined;
    const delta = Object.fromEntries(Object.entries(measured).map(([key, value]) => [key, value - BASELINE[key]]));
    return { from: new Date(first.at).toISOString(), to: new Date(last.at).toISOString(),
        samples: window.length, calls, totalMs, baseline: BASELINE, measured, delta,
        sync: sync === undefined ? undefined : { totalMs: sync, msPerCall: sync / calls, coreTimePct: 100 * sync / durationMs } };
}

function instant(value) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN;
    return Date.parse(value);
}

if (require.main === module) {
    try {
        const [, , from, to, ...files] = process.argv;
        if (!files.length) throw new Error('Usage: nr1-call-rate.js FROM_UTC TO_UTC PERF_FILE.jsonl [PERF_FILE.jsonl ...]');
        const snapshots = files.flatMap(file => readFileSync(file, 'utf8').split(/\r?\n/).flatMap((line, i) => {
            if (!line.trim()) return [];
            const row = JSON.parse(line);
            if (!Number.isSafeInteger(row?.at) || !Array.isArray(row.nodes)) throw new Error(`Invalid perf snapshot at line ${i + 1}`);
            return [row];
        }));
        console.log(JSON.stringify(compare(snapshots, instant(from), instant(to)), null, 2));
    } catch (error) {
        console.error(`NR1 call-rate comparison failed: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { compare };
