'use strict';

const { readFileSync } = require('node:fs');

const positiveInt = n => Number.isSafeInteger(n) && n > 0;
const nonnegative = n => Number.isFinite(n) && n >= 0;
const utc = at => new Date(at).toISOString();

function correlate([header, ...samples], snapshots) {
    if (!positiveInt(header?.hz) || samples.length < 2) throw new Error('Need GX sampler header and at least two samples');
    const pid = samples[0].pid;
    for (const [i, sample] of samples.entries()) {
        const prev = samples[i - 1];
        if (!positiveInt(sample.at) || !positiveInt(sample.pid)) {
            throw new Error('GX samples must include UTC timestamps and a PID; capture with the updated sampler');
        }
        if (sample.pid !== pid || ![sample.atS, sample.cpuTicks, sample.rssKiB].every(nonnegative) ||
            (prev && (sample.at <= prev.at || sample.atS <= prev.atS || sample.cpuTicks < prev.cpuTicks ||
                Math.abs(sample.at - prev.at - (sample.atS - prev.atS) * 1000) > 2000))) {
            throw new Error('Invalid GX sample or process/clock change');
        }
    }

    const windows = [];
    const ordered = [...snapshots].sort((a, b) => a.at - b.at);
    for (const [i, snapshot] of ordered.entries()) {
        if (!positiveInt(snapshot.at) || !positiveInt(snapshot.since) || snapshot.at < snapshot.since ||
            !Array.isArray(snapshot.nodes) || snapshot.at === ordered[i - 1]?.at) {
            throw new Error('Invalid or duplicate perf snapshot');
        }
    }
    let index = 0;
    for (let i = 1; i < ordered.length; i++) {
        const first = ordered[i - 1], last = ordered[i];
        if (last.at < samples[0].at || first.at > samples.at(-1).at) continue;
        const row = { from: utc(first.at), to: utc(last.at) };
        windows.push(row);
        while (samples[index]?.at < first.at) index++;
        const start = index;
        while (samples[index]?.at < last.at) index++;
        const covered = samples.slice(start, index + (samples[index]?.at === last.at ? 1 : 0));
        if (first.pid !== pid || last.pid !== pid || first.since !== last.since) {
            row.skipped = 'Perf epoch or process does not match; use same-process snapshots with sync counters';
            continue;
        }
        if (last.at - first.at > 15 * 60000 || covered.length < 2) {
            row.skipped = 'Perf snapshot gap exceeds 15 minutes or fewer than two GX samples overlap';
            continue;
        }
        const before = new Map(first.nodes.map(({ name, syncMs }) => [name, syncMs]));
        const after = new Map(last.nodes.map(({ name, syncMs }) => [name, syncMs]));
        if (!after.size || before.size !== first.nodes.length || after.size !== last.nodes.length ||
            [...before].some(([name, ms]) => !nonnegative(ms) || !nonnegative(after.get(name)) || after.get(name) < ms) ||
            [...after.values()].some(ms => !nonnegative(ms))) {
            row.skipped = 'Missing or reset per-node sync counters';
            continue;
        }
        const cpuPct = (a, b) => 100 * (b.cpuTicks - a.cpuTicks) / header.hz / (b.atS - a.atS);
        let cpuPeak = { pct: -1 }, rssPeak = covered[0];
        for (let j = 1; j < covered.length; j++) {
            const pct = cpuPct(covered[j - 1], covered[j]);
            if (pct > cpuPeak.pct) cpuPeak = { pct, from: utc(covered[j - 1].at), to: utc(covered[j].at) };
            if (covered[j].rssKiB > rssPeak.rssKiB) rssPeak = covered[j];
        }
        row.process = { samples: covered.length, from: utc(covered[0].at), to: utc(covered.at(-1).at),
            cpuPct: cpuPct(covered[0], covered.at(-1)), cpuPeak, rssPeak: { at: utc(rssPeak.at), kib: rssPeak.rssKiB },
            rssDeltaKiB: covered.at(-1).rssKiB - covered[0].rssKiB };
        row.nodes = [...after].map(([name, ms]) => ({ name, syncMs: Math.round((ms - (before.get(name) ?? 0)) * 1000) / 1000 }))
            .filter(node => node.syncMs > 0).sort((a, b) => b.syncMs - a.syncMs);
    }
    if (!windows.some(row => row.process)) throw new Error(windows[0]?.skipped || 'No overlapping perf snapshot intervals');
    return windows;
}

function readJsonl(file) {
    return readFileSync(file, 'utf8').split(/\r?\n/).flatMap((line, i) => {
        if (!line.trim()) return [];
        try { return [JSON.parse(line)]; }
        catch (error) { throw new Error(`${file}:${i + 1}: ${error.message}`); }
    });
}

if (require.main === module) {
    try {
        const [, , samples, ...snapshots] = process.argv;
        if (!snapshots.length) throw new Error('Usage: correlate.js GX_SAMPLES.jsonl PERF_FILE.jsonl [PERF_FILE.jsonl ...]');
        console.log(JSON.stringify(correlate(readJsonl(samples), snapshots.flatMap(readJsonl)), null, 2));
    } catch (error) {
        console.error(`Perf correlation failed: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { correlate };
