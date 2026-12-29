// #libs [{"var":"fs","module":"fs"}]
// #include lib/storage-health.js
// #include lib/perf-snapshot-log.js
// #include lib/gx-cpu-health.js
// Node load: sample runtime-only counters and bounded memory hints; never send context values.
const now = Date.now();
const enabled = env.get('PERF_NODES_ENABLED') !== 'false';
const cpuSampleIntervalMs = 60000;
const cpuSampleEarlyMs = 5000;
// Absorb tick jitter; recordGxCpu still rejects counter gaps over 90 seconds.
if (msg.topic === 'perf-reset') {
    delete __perfProcess.perfNodes;
    delete __perfProcess.perfStalls;
    delete __perfProcess.perfStallCandidates;
    return { payload: { perf: { enabled, since: now, rows: [], memory: [], sizes: [], stallCount: 0 }, perfOnly: true } };
}
if (msg.socketid || msg.topic !== 'health') {
    node.warn('Ignoring unsupported Health command');
    return null;
}

const state = __perfProcess.perfNodes?.version === 2 ? __perfProcess.perfNodes
    : (__perfProcess.perfNodes = { version: 2, since: now, nodes: Object.create(null) });
const cpu = __perfProcess.gxCpuHealth ??= {};
if (typeof fs.promises?.readdir === 'function' && !cpu.pending &&
    (cpu.at === undefined || now - cpu.at >= cpuSampleIntervalMs - cpuSampleEarlyMs)) {
    cpu.at = now;
    cpu.pending = true;
    cpu.pendingAt = now;
    readGxCpu(fs.promises).then(counters => {
        cpu.result = recordGxCpu(cpu, counters, counters.at);
        if (cpu.result) {
            cpu.lastRejection = null;
            cpu.lastRejectionAt = undefined;
        } else {
            cpu.lastRejection = cpu.reason || 'unavailable';
            cpu.lastRejectionAt = Date.now();
        }
    }, error => {
        cpu.result = null;
        cpu.previous = undefined;
        cpu.samples = [];
        cpu.reason = 'unavailable';
        cpu.lastRejection = 'unavailable';
        cpu.lastRejectionAt = Date.now();
        node.warn('CPU health sample unavailable: ' + (error.code || error.name));
    }).finally(() => { cpu.pending = false; cpu.pendingAt = undefined; });
}
let storage = state.storage;
if (!storage || now - storage.at >= 600000) {
    storage = state.storage = { at: now, rows: storageHealth(fs, '/data/home/nodered', text => node.warn(text)) };
}
const memory = state.__mem ??= [];
if (enabled && (state.sampledAt === undefined || now - state.sampledAt >= 600000)) {
    state.sampledAt = now;
    const usage = __perfProcess.memoryUsage?.();
    if (usage) {
        const { heapUsed, heapTotal, external, arrayBuffers } = usage;
        memory.push({ at: now, heapUsed, heapTotal, external, arrayBuffers });
        if (memory.length > 144) memory.shift();
    }

    // Sample at most 50 keys per scope and 64 own data properties per value. Do not call getters or toJSON.
    const sizes = [];
    for (const [scope, store] of [['flow', flow], ['global', global]]) {
        const keys = store.keys?.() || [];
        for (const key of keys.slice(0, 50)) {
            let budget = 64;
            function size(value, depth) {
                if (typeof value === 'string') return Math.min(value.length + 2, 16384);
                if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value).length;
                if (typeof value !== 'object' || !depth) return 0;
                let length = 2;
                if (Array.isArray(value)) {
                    for (let i = 0; i < value.length && budget > 0; i++) {
                        budget--;
                        const descriptor = Object.getOwnPropertyDescriptor(value, i);
                        if (descriptor && 'value' in descriptor) length += 1 + size(descriptor.value, depth - 1);
                    }
                    return length;
                }
                for (const prop in value) {
                    if (budget-- <= 0) break;
                    const descriptor = Object.getOwnPropertyDescriptor(value, prop);
                    if (descriptor && 'value' in descriptor) {
                        length += Math.min(prop.length + 3, 16384) + size(descriptor.value, depth - 1);
                    }
                }
                return length;
            }
            try {
                sizes.push({ scope, key: key.slice(0, 120), chars: size(store.get(key), 3) });
            } catch (error) {
                node.warn('Could not estimate a ' + scope + ' context value: ' + error.name);
            }
        }
    }
    state.sizes = sizes.sort((a, b) => b.chars - a.chars).slice(0, 10);
}
const all = now - state.since < 86400000 ? Object.entries(state.nodes) : [];
const total = all.reduce((sum, [, entry]) => sum + entry.totalMs, 0);
const syncTotal = all.reduce((sum, [, entry]) => sum + (entry.syncMs ?? 0), 0);
const rows = all.sort((a, b) => (b[1].syncMs ?? 0) - (a[1].syncMs ?? 0) || b[1].totalMs - a[1].totalMs)
    .map(([name, entry]) => ({
        name, ...entry, avgMs: entry.calls ? entry.totalMs / entry.calls : undefined,
        share: total ? 100 * entry.totalMs / total : 0,
        syncShare: syncTotal && entry.syncMs !== undefined ? 100 * entry.syncMs / syncTotal : undefined
    }));
const perf = {
    enabled, since: now - state.since < 86400000 ? state.since : now, rows: rows.slice(0, 15),
    memory: memory.filter(point => point.at > now - 86400000),
    sizes: state.sizes || [],
    stallCount: __perfProcess.perfStalls?.count || 0,
    stalls: __perfProcess.perfStalls?.recent || [],
    cpu: cpu.result && now - cpu.result.at <= 90000 ? cpu.result : null,
    cpuDiagnostic: {
        at: now,
        sampleAt: cpu.result?.at ?? null,
        rejectionAt: cpu.lastRejectionAt ?? null,
        pending: cpu.pending,
        reason: cpu.result && now - cpu.result.at <= 90000 ? null :
            cpu.lastRejection ?? (cpu.pending && now - (cpu.pendingAt ?? now) > 90000 ? 'gap' :
                cpu.result ? 'stale' : cpu.pending ? 'pending' : cpu.reason ?? 'baseline')
    }
};
logPerfSnapshot(fs, __perfProcess, '/data/home/nodered/grid-control-logs/perf', now, perf, rows, text => node.warn(text));
const gridUsage = flow.get('gridUsageSummary');

const filename = '/data/home/nodered/post-deploy-health.json';
let signature, source;
try {
    const stat = fs.statSync(filename);
    signature = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    const cached = context.get('deployHealthHistory');
    if (cached?.signature === signature) {
        return { payload: { perf, storage, gridUsage, deploys: cached.deploys } };
    }
    source = fs.readFileSync(filename, 'utf8');
} catch (error) {
    context.set('deployHealthHistory', undefined);
    // Never forward file errors, raw context or log lines to the browser.
    if (error.code !== 'ENOENT') node.error('Could not read post-deploy health history: ' + (error.code || error.name));
    return { payload: { perf, storage, gridUsage, message: error.code === 'ENOENT'
        ? 'No deployments have been monitored yet.' : 'Health history could not be read.' } };
}
try {
    const { deploys } = JSON.parse(source);
    if (!Array.isArray(deploys) || !deploys.length) throw new Error('Empty or invalid history');
    const runUrl = value => typeof value === 'string' &&
        /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/.test(value) ? value : undefined;
    const summary = deploys.map(deploy => {
        const { id, commit, version, startedAt, windowStartedAt, endsAt, finishedAt, samples, deployRunUrl, testRunUrl } = deploy;
        const { at, status, checks } = samples.at(-1);
        return { id, commit: /^[a-f0-9]{40}$/.test(commit) ? commit : undefined,
            version, startedAt, windowStartedAt, endsAt, finishedAt, at, status,
            deployRunUrl: runUrl(deployRunUrl), testRunUrl: runUrl(testRunUrl),
            checks: checks.map(({ id, name, level, detail }) => ({ id, name, level, detail })) };
    });
    context.set('deployHealthHistory', { signature, deploys: summary });
    return { payload: { perf, storage, gridUsage, deploys: summary } };
} catch (error) {
    node.warn('Invalid post-deploy health history: ' + error.name);
    return { payload: { perf, storage, gridUsage, message: 'Health history is invalid.' } };
}
