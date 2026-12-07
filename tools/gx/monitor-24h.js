'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readLog, sourceLabels } = require('./post-deploy-health');
const config = require('../../config/health-checks.json');
const flows = require('../../flows.json');

const HOUR = 3600000, DAY = 24 * HOUR;
const labels = new Map(sourceLabels(flows).flatMap(node => node.labels.map(label => [label, node.name])));
const nodes = new Set();
for (const { id, type, name } of flows) {
    if (type !== 'function' || !name) continue;
    nodes.add(name);
    for (const label of [id, `function:${id}`, `function:${name}`]) {
        if (!labels.has(label)) labels.set(label, name);
    }
}
const checks = new Map(config.checks.map(check => [check.id, check.name]));
const signature = /\b(EHOSTUNREACH|ENETUNREACH|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOENT|EACCES|ER03|TypeError|ReferenceError)\b|device not connected|connection timed out/i;
const logLine = /\[(trace|debug|info|warn|error|fatal)\]\s*(?:\[([^\]]+)\]\s*)?(.*)/;
const finite = value => Number.isFinite(value) && value >= 0;
const top = (map, limit = 5) => [...map].sort((a, b) => b[1] - a[1]).slice(0, limit);
const iso = at => new Date(at).toISOString();

function errorCounts(log, start, end) {
    const counts = new Map();
    for (const { at, line } of log) {
        if (at < start || at >= end) continue;
        const match = logLine.exec(line);
        if (!match || !['error', 'fatal'].includes(match[1])) continue;
        const type = signature.exec(match[3])?.[0].toUpperCase() || 'OTHER';
        const key = `${labels.get(match[2]) || 'Unrecognized source'}: ${type}`;
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
}

function trend(rows, get, start, unit) {
    const halves = [[], []];
    for (const row of rows) {
        const value = get(row);
        if (finite(value)) halves[Number(row.at >= start + DAY / 2)].push(value);
    }
    return halves.map(samples => samples.length
        ? `${(samples.reduce((sum, n) => sum + n, 0) / samples.length).toFixed(1)} ${unit} (${samples.length} samples)`
        : 'unavailable').join(' → ');
}

function elapsedByNode(snapshots) {
    const spent = new Map();
    for (let i = 1; i < snapshots.length; i++) {
        const [before, after] = [snapshots[i - 1], snapshots[i]];
        if (!finite(before.since) || after.since !== before.since || after.at <= before.at ||
            after.at - before.at > 15 * 60000) continue;
        const previous = new Map((before.nodes || []).map(row => [row.name, row]));
        for (const { name, calls, totalMs } of after.nodes || []) {
            const old = previous.get(name);
            if (!nodes.has(name) || !old || ![calls, totalMs, old.calls, old.totalMs].every(finite) ||
                calls <= old.calls || totalMs < old.totalMs) continue;
            spent.set(name, (spent.get(name) || 0) + totalMs - old.totalMs);
        }
    }
    return spent;
}

function buildDigest({ log, deploys, perf, cpu }, end) {
    const start = end - DAY;
    const within = rows => rows.filter(row => finite(row.at) && row.at >= start && row.at < end).sort((a, b) => a.at - b.at);
    const previous = errorCounts(log, start - DAY, start);
    const current = errorCounts(log, start, end);
    const oldestLog = log.reduce((at, row) => Math.min(at, row.at), Infinity);
    const covered = oldestLog <= start - DAY;
    const prominent = [...current].sort((a, b) => Number(previous.has(a[0])) - Number(previous.has(b[0])) ||
        b[1] - a[1]).slice(0, 5);
    const health = within(deploys.flatMap(deploy => deploy.samples || []));
    const findings = new Map();
    for (const sample of health) {
        for (const check of sample.checks || []) {
            if (!checks.has(check.id) || !['FAIL', 'WARN', 'WAIT'].includes(check.level)) continue;
            const key = `${check.level}: ${checks.get(check.id)}`;
            findings.set(key, (findings.get(key) || 0) + 1);
        }
    }
    const snapshots = within(perf);
    const stalls = new Map();
    for (const stall of within(snapshots.flatMap(row => row.stalls || []))) {
        if (!finite(stall.delayMs)) continue;
        const node = nodes.has(stall.node) ? stall.node : 'unattributed';
        stalls.set(`${stall.at}:${stall.delayMs}:${node}`, { ...stall, node });
    }
    const worst = [...stalls.values()].sort((a, b) => b.delayMs - a.delayMs)[0];
    const slow = top(elapsedByNode(snapshots), 3);
    const lines = [
        `UTC window: ${iso(start)} to ${iso(end)} (exclusive)`, '',
        `Node-RED errors: ${[...current.values()].reduce((a, b) => a + b, 0)} in the staged log.`,
        !log.length ? 'No timestamped log records available.' : `Earliest staged log entry: ${iso(oldestLog)}.`,
        ...prominent.map(([key, n]) => `  ${n} × ${key}${previous.has(key) ? ' (also seen in previous window)' : covered ? ' (new)' : ' (not seen in available prior log)'}`),
        ...(current.size > prominent.length ? [`  ${current.size - prominent.length} more groups.`] : []), '',
        `Deploy health: ${health.length} samples${health.length ? `; latest ${['OK', 'WARN', 'FAIL', 'WAIT'].includes(health.at(-1).status) ? health.at(-1).status : 'unknown'}.` : ' available.'}`,
        ...top(findings).map(([key, n]) => `  ${n} × ${key}`), '',
        'Trends: first 12 h → last 12 h (mean of available samples).',
        `  Node-RED OS CPU: ${trend(within(cpu), row => row.cpuPct, start, '% of one core')}`,
        `  Node-RED RSS: ${trend(snapshots, row => row.memoryUsage?.rss / 1048576, start, 'MiB')}`,
        `  V8 heap used: ${trend(snapshots, row => row.memoryUsage?.heapUsed / 1048576, start, 'MiB')}`,
        `Observed stalls (deduplicated; retention may omit events): ${stalls.size}${worst ? `; largest ${worst.delayMs} ms (${worst.node}).` : snapshots.length ? '.' : '; no perf snapshots available.'}`,
        'Slow nodes (observed instrumented elapsed time, not CPU; top-15 snapshot coverage):',
        ...(slow.length ? slow.map(([name, ms]) => `  ${name}: ${(ms / 1000).toFixed(2)} s`) : ['  No comparable intervals.']), '',
        'Read-only digest. Investigate reported changes before proposing control changes; owner approval is required.'
    ];
    return { subject: `GX daily digest — ${iso(end).slice(0, 10)} UTC`, text: lines.join('\n') + '\n' };
}

function parse(text, label) {
    try { return JSON.parse(text); }
    catch { throw new Error(`${label}: invalid JSON`); }
}

function readInputs(dir) {
    const files = fs.readdirSync(dir);
    const jsonl = name => fs.readFileSync(path.join(dir, name), 'utf8').split(/\r?\n/).flatMap((line, i) => {
        if (!line.trim()) return [];
        const row = parse(line, `${name}:${i + 1}`);
        if (!row || typeof row !== 'object' || !finite(row.at)) throw new Error(`${name}:${i + 1}: invalid timestamp`);
        return [row];
    });
    const name = 'post-deploy-health.json';
    const deploys = parse(fs.readFileSync(path.join(dir, name), 'utf8'), name)?.deploys;
    if (!Array.isArray(deploys)) throw new Error(`${name}: missing deploys array`);
    return {
        log: readLog(path.join(dir, 'node-red', 'current')), deploys,
        perf: files.filter(name => /^perf-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).flatMap(jsonl),
        cpu: files.includes('cpu.jsonl') ? jsonl('cpu.jsonl') : []
    };
}

if (require.main === module) {
    try {
        const [dir, endArg, ...extra] = process.argv.slice(2);
        const end = endArg === undefined ? Math.floor(Date.now() / DAY) * DAY : Date.parse(endArg);
        if (!dir || !Number.isFinite(end) || extra.length) throw new Error('Usage: monitor-24h.js INPUT_DIR [WINDOW_END_ISO]');
        process.stdout.write(JSON.stringify(buildDigest(readInputs(dir), end)) + '\n');
    } catch (error) {
        console.error(`GX daily digest: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { buildDigest, readInputs };
