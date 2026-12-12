'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');

const INTERVAL_S = 10;

function parseStat(line) {
    // comm is parenthesized and can contain spaces and closing parentheses.
    const open = line.indexOf(' (');
    const close = line.lastIndexOf(') ');
    const fields = line.slice(close + 2).trim().split(/\s+/);
    const pid = Number(line.slice(0, open));
    const [parent, user, system, start] = [1, 11, 12, 19].map(i => Number(fields[i]));
    if (open < 1 || close < open || pid < 1 ||
        ![pid, parent, user, system, start].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error('Invalid /proc stat record');
    }
    return { pid, name: line.slice(open + 2, close), parent, cpuTicks: user + system, id: `${pid}:${start}` };
}

function descendants(processes, root) {
    const children = new Map();
    for (const p of processes) {
        if (!children.has(p.parent)) children.set(p.parent, []);
        children.get(p.parent).push(p);
    }
    const pending = [root];
    const found = [];
    while (pending.length) {
        for (const p of children.get(pending.pop()) || []) {
            pending.push(p.pid);
            found.push(p.id);
        }
    }
    return found;
}

function sampleDelayMs(start, offsetS, now) {
    return Math.max(0, start + offsetS * 1000 - now);
}

function memoryStatus(status) {
    return Object.fromEntries([...status.matchAll(/^(VmRSS|RssAnon|RssFile|VmSwap):\s+(\d+) kB$/gm)]
        .map(([, key, value]) => [key, Number(value)]));
}

function stateSizes(fs, home) {
    function entries(dir) {
        try { return fs.readdirSync(dir, { withFileTypes: true }); }
        catch (err) {
            if (err.code !== 'ENOENT') throw err;
            return [];
        }
    }
    const sizes = {};
    function measure(relative, depth) {
        for (const entry of entries(`${home}/${relative}`)) {
            const name = `${relative}/${entry.name}`;
            if (depth && entry.isDirectory()) measure(name, depth - 1);
            if (!entry.isFile()) continue;
            try { sizes[name] = fs.lstatSync(`${home}/${name}`).size; }
            catch (err) { if (err.code !== 'ENOENT') throw err; }
        }
    }
    measure('.node-red/context', 1);
    for (const entry of entries(home)) {
        if (entry.isDirectory() && entry.name.startsWith('grid-control-')) measure(entry.name, 0);
    }
    return sizes;
}

async function sampleRemote(durationS, intervalS) {
    const fs = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const { performance } = require('node:perf_hooks');
    const hz = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());
    if (!Number.isSafeInteger(hz) || hz <= 0) throw new Error('Cannot determine Linux clock tick frequency');
    const api = createAdminApi({ getTimeoutMs: 5000, measureTtfb: true });
    const probe = () => api('GET', '/flows');
    console.log(JSON.stringify({ hz, durationS }));
    const started = performance.now();
    let nodeRed;
    for (let offset = 0; offset <= durationS; offset += intervalS) {
        const delay = sampleDelayMs(started, offset, performance.now());
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        const atS = (performance.now() - started) / 1000;
        const at = Date.now();
        const processes = fs.readdirSync('/proc').filter(entry => /^\d+$/.test(entry)).flatMap(pid => {
            try { return [parseStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))]; }
            catch (err) {
                if (!['ENOENT', 'ESRCH'].includes(err.code)) throw err;
                return [];
            }
        });
        if (!nodeRed) {
            const matches = processes.filter(p => p.name === 'node-red');
            if (matches.length !== 1) throw new Error(`Expected one node-red process, found ${matches.length}`);
            nodeRed = matches[0];
        }
        const p = processes.find(p => p.id === nodeRed.id);
        if (!p) throw new Error('Node-RED restarted or exited during the baseline');
        const memoryKiB = memoryStatus(fs.readFileSync(`/proc/${p.pid}/status`, 'utf8'));
        if (memoryKiB.VmRSS === undefined) throw new Error('Missing VmRSS for Node-RED');
        const stateBytes = offset % 600 === 0 ? stateSizes(fs, '/data/home/nodered') : undefined;
        console.log(JSON.stringify({ atS, at, pid: Number(p.pid), cpuTicks: p.cpuTicks, rssKiB: memoryKiB.VmRSS,
            memoryKiB, stateBytes, children: descendants(processes, p.pid), adminTtfbMs: await probe() }));
    }
}

function validSample(p, previous) {
    return p && [p.atS, p.cpuTicks, p.rssKiB, p.adminTtfbMs].every(n => Number.isFinite(n) && n >= 0) &&
        (p.at === undefined || Number.isSafeInteger(p.at) && p.at > 0) &&
        (p.pid === undefined || Number.isSafeInteger(p.pid) && p.pid > 0) &&
        Array.isArray(p.children) && p.children.every(id => /^\d+:\d+$/.test(id)) &&
        (!previous || (p.atS > previous.atS && p.cpuTicks >= previous.cpuTicks));
}

function summarize({ hz, samples, partial = false }) {
    const first = samples[0];
    const last = samples.at(-1);
    const durationS = last.atS - first.atS;
    const seen = new Set(samples.flatMap(p => p.children));
    const observedSpawns = seen.size - new Set(first.children).size;
    const latencies = samples.map(p => p.adminTtfbMs).sort((a, b) => a - b);
    const percentile = p => latencies[Math.ceil(p * latencies.length) - 1];
    const meanTime = samples.reduce((sum, p) => sum + p.atS, 0) / samples.length;
    const meanRss = samples.reduce((sum, p) => sum + p.rssKiB, 0) / samples.length;
    const variance = samples.reduce((sum, p) => sum + (p.atS - meanTime) ** 2, 0);
    const covariance = samples.reduce((sum, p) => sum + (p.atS - meanTime) * (p.rssKiB - meanRss), 0);
    const anon = p => p.memoryKiB?.RssAnon === undefined ? null : p.memoryKiB.RssAnon / 1024;
    return {
        partial, durationS, intervalS: INTERVAL_S, sampleCount: samples.length,
        cpuPct: durationS ? 100 * (last.cpuTicks - first.cpuTicks) / hz / durationS : null,
        rssMeanMiB: meanRss / 1024,
        rssMaxMiB: Math.max(...samples.map(p => p.rssKiB)) / 1024,
        rssSlopeMiBPerHour: variance ? covariance / variance * 3600 / 1024 : null,
        rssAnonStartMiB: anon(first), rssAnonEndMiB: anon(last),
        observedSpawns, observedSpawnsPerHour: durationS ? observedSpawns * 3600 / durationS : null,
        adminTtfbMsP50: percentile(0.5), adminTtfbMsP95: percentile(0.95)
    };
}

function sshArgs(env, command) {
    const host = env.GX_SSH_HOST;
    const key = env.GX_SSH_KEY_PATH;
    if (!host || !/^[a-zA-Z0-9][-a-zA-Z0-9_.]*@[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/.test(host) || !key) {
        throw new Error('Set GX_SSH_HOST (user@host) and GX_SSH_KEY_PATH (private key file path)');
    }
    return ['-T', '-i', key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15',
        '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', host, command];
}

function parseArgs(args) {
    const options = { minutes: 15 };
    const seen = new Set();
    for (let i = 0; i < args.length; i++) {
        const flag = args[i];
        if (seen.has(flag)) throw new Error(`Duplicate option: ${flag}`);
        seen.add(flag);
        if (flag === '--detach') options.detach = true;
        else if (flag === '--minutes' && /^\d+$/.test(args[i + 1])) options.minutes = Number(args[++i]);
        else if (flag === '--fetch' && /^[a-f0-9]{32}$/.test(args[i + 1])) options.fetch = args[++i];
        else if (flag === '--output' && args[i + 1] && !args[i + 1].startsWith('--')) options.output = args[++i];
        else throw new Error(`Invalid option or value: ${flag}`);
    }
    if (options.fetch && (options.detach || seen.has('--minutes'))) throw new Error('--fetch cannot be combined with --minutes or --detach');
    if (options.detach && options.output) throw new Error('--output is for streaming or fetch, not detach');
    if (!Number.isSafeInteger(options.minutes) || options.minutes < 1 || options.minutes > 1440) {
        throw new Error('Duration must be a whole number of minutes from 1 to 1440');
    }
    return options;
}

function samplerScript(durationS) {
    const createAdminApi = require('./admin-api.js');
    return [parseStat, descendants, createAdminApi, sampleDelayMs, memoryStatus, stateSizes, sampleRemote].join('\n') +
        `\nsampleRemote(${durationS}, ${INTERVAL_S}).catch(err => {\n` +
        `console.error(err.message); process.exitCode = 1;\n});\n`;
}

function samplerTimeoutMs(durationS) {
    return (durationS + Math.max(60, durationS * 0.1)) * 1000;
}

async function runSsh(env, command, input, timeout, onLine, launch) {
    const child = launch('ssh', sshArgs(env, command));
    let failure;
    const fail = err => { failure ??= err; child.kill(); };
    const exited = new Promise(resolve => {
        child.once('error', err => { failure ??= err; });
        child.once('close', (code, signal) => resolve(code === 0 ? null : `SSH ended (${signal || code})`));
    });
    const timer = setTimeout(() => fail(new Error('GX sampler SSH timed out')), timeout);
    child.stdin.on('error', fail);
    child.stderr.on('data', chunk => process.stderr.write(chunk));
    child.stdin.end(input);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let exitError;
    try {
        for await (const line of lines) onLine(line);
    } catch (err) {
        fail(err);
    } finally {
        lines.close();
        exitError = await exited;
        clearTimeout(timer);
    }
    return failure && exitError ? `${failure.message}; ${exitError}` : failure?.message || exitError;
}

async function collect(options, env, launch = spawn) {
    const durationS = options.minutes * 60;
    const run = (command, input, timeout, onLine = () => {}) =>
        runSsh(env, command, input, timeout, onLine, launch);
    if (options.detach) {
        const id = randomUUID().replace(/-/g, '');
        const dir = `/tmp/gx-perf-${id}`;
        process.stderr.write(`GX run ID: ${id}\n`);
        const error = await run(`umask 077; mkdir ${dir} && cd ${dir} && cat > sampler.js && ` +
            `(nohup sh -c 'ulimit -f 8192 || exit 1; node sampler.js > samples.jsonl 2> error.log; echo $? > done' ` +
            `< /dev/null > /dev/null 2>&1 &)`,
        samplerScript(durationS), 60000);
        if (error) throw new Error(error);
        return { id };
    }
    const dir = options.fetch && `/tmp/gx-perf-${options.fetch}`;
    const command = dir ? `cd ${dir} && { test -s done || { echo "GX sampler is not finished" >&2; exit 1; }; } && ` +
        `cat error.log >&2 && cat samples.jsonl && printf '{"remoteExit":%s}\\n' "$(cat done)"` : 'node -';
    const output = options.output || `gx-perf-${randomUUID()}.jsonl`;
    const samples = [];
    let header;
    let remoteExit;
    let fd;
    let headerLine;
    let error;
    try {
        error = await run(command, dir ? undefined : samplerScript(durationS), samplerTimeoutMs(dir ? 0 : durationS), line => {
            const record = JSON.parse(line);
            if (!header) {
                if (!Number.isSafeInteger(record?.hz) || record.hz <= 0 ||
                    !Number.isSafeInteger(record.durationS) || record.durationS < 60 || record.durationS > 86400 ||
                    record.durationS % 60 !== 0 || (!dir && record.durationS !== durationS)) {
                    throw new Error('Invalid GX sampler header');
                }
                header = record;
                headerLine = line;
                return;
            } else if (dir && remoteExit === undefined && Number.isInteger(record?.remoteExit)) {
                remoteExit = record.remoteExit;
                return;
            } else if (remoteExit !== undefined || !validSample(record, samples.at(-1))) {
                throw new Error('Invalid GX performance sample');
            }
            if (fd === undefined) {
                fd = fs.openSync(output, 'wx', 0o600);
                process.stderr.write(`Writing samples to ${output}\n`);
                fs.writeFileSync(fd, `${headerLine}\n`);
            }
            fs.writeFileSync(fd, `${line}\n`);
            samples.push(record);
        });
        if (fd !== undefined && dir && !error && remoteExit !== undefined) fs.fsyncSync(fd);
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
    if (!samples.length) throw new Error(error || 'No GX samples');
    const partial = !!error || (dir && remoteExit !== 0) || samples.length !== header.durationS / INTERVAL_S + 1;
    if (dir && !error && remoteExit !== undefined) {
        const cleanupError = await run(`rm -- ${dir}/sampler.js ${dir}/samples.jsonl ${dir}/error.log ${dir}/done && rmdir ${dir}`, undefined, 60000);
        if (cleanupError) error = `Samples saved, but GX cleanup failed: ${cleanupError}`;
    }
    const data = { hz: header.hz, samples, partial };
    return { summary: summarize(data), output, error: error || (partial ? 'Incomplete GX baseline' : undefined), ...data };
}

function markdown(s) {
    const row = [s.partial ? 'partial' : 'complete', s.cpuPct, s.rssMeanMiB, s.rssMaxMiB,
        s.rssSlopeMiBPerHour, s.rssAnonStartMiB, s.rssAnonEndMiB, s.observedSpawnsPerHour,
        s.adminTtfbMsP50, s.adminTtfbMsP95];
    return '| Status | CPU % | RSS mean MiB | RSS max MiB | RSS slope MiB/h | RssAnon start MiB | RssAnon end MiB | Observed spawns/h | Admin TTFB p50 ms | Admin TTFB p95 ms |\n' +
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n' +
        `| ${row.map(n => typeof n === 'number' ? n.toFixed(2) : n ?? 'n/a').join(' | ')} |`;
}

async function main() {
    try {
        const data = await collect(parseArgs(process.argv.slice(2)), process.env);
        console.log(JSON.stringify(data, null, 2));
        if (data.summary) console.error(`${markdown(data.summary)}\nSamples: ${data.output}`);
        if (data.error) throw new Error(data.error);
    } catch (err) {
        console.error(err.message);
        process.exitCode = 1;
    }
}

if (require.main === module) main();

module.exports = { collect, descendants, markdown, memoryStatus, parseArgs, parseStat, sampleDelayMs, samplerTimeoutMs, summarize };
