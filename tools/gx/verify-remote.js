'use strict';

function copyNodeRedLogs(dir, fs, list, copy, unavailable) {
    const rotated = () => list(dir).filter(name => /^@[0-9a-f]{24}\.[su]$/.test(name)).sort().reverse();
    const currentIdentity = () => {
        try {
            const stat = fs.lstatSync(`${dir}/current`);
            return stat.isFile() ? `${stat.dev}:${stat.ino}` : null;
        } catch { return null; }
    };
    const before = rotated();
    const identity = currentIdentity();
    for (const name of before) copy(dir, name, `node-red/${name}`, 0, false, true);
    copy(dir, 'current', 'node-red/current', 0, false, true);
    const after = rotated();
    if (identity === null || identity !== currentIdentity() || before.join('\n') !== after.join('\n')) {
        unavailable.push('node-red/current: log rotation or identity change during capture');
    }
}

// Sent over SSH as source. Only read fixed telemetry paths and local admin GETs.
async function capture(archive, api, { wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
    fs = require('node:fs'), execFileSync = require('node:child_process').execFileSync } = {}) {
    const os = require('node:os');
    const path = require('node:path');
    const root = '/data/home/nodered/grid-control-logs';
    const now = Date.now();
    const files = {};
    const logFiles = {};
    const unavailable = [];
    let remaining = 36 * 1024 * 1024;
    function list(dir) {
        try { return fs.readdirSync(dir); }
        catch (error) { unavailable.push(`${path.basename(dir)}: ${error.code}`); return []; }
    }
    function copy(dir, name, key, since = 0, performance = false, trackLog = false) {
        try {
            const filename = path.join(dir, name);
            const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            try {
                const stat = fs.fstatSync(fd);
                if (!stat.isFile() || stat.size > Math.min(remaining, 8 * 1024 * 1024)) throw new Error('size/type limit');
                if (stat.mtimeMs < since) return;
                const data = Buffer.alloc(stat.size);
                let offset = 0;
                while (offset < stat.size) {
                    const count = fs.readSync(fd, data, offset, stat.size - offset, offset);
                    if (!count) throw new Error('file changed during read');
                    offset += count;
                }
                const after = fs.fstatSync(fd);
                if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size ||
                    after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
                    throw new Error('file changed during read');
                }
                let end = data.length;
                if (performance && end && data[end - 1] !== 10) {
                    // We always read from byte zero. Only omit the last line if a byte past
                    // the sampled size proves that the snapshot cut through that record.
                    const next = Buffer.alloc(1);
                    if (fs.readSync(fd, next, 0, 1, end) && next[0] !== 10) end = data.lastIndexOf(10) + 1;
                }
                files[key] = data.subarray(0, end).toString('base64');
                if (trackLog) {
                    const head = data.subarray(0, 256);
                    const identity = Number.isSafeInteger(stat.dev) && Number.isSafeInteger(stat.ino) ?
                        `${stat.dev}:${stat.ino}` : `${name}:${require('node:crypto').createHash('sha256').update(head).digest('hex')}`;
                    logFiles[key] = { identity, size: data.length, completeSize: data.lastIndexOf(10) + 1, stable: true };
                }
                remaining -= data.length;
            } finally { fs.closeSync(fd); }
        } catch (error) { unavailable.push(`${key}: ${error.code || error.message}`); }
    }
    copyNodeRedLogs('/var/log/node-red-venus', fs, list, copy, unavailable);
    copy(root, 'feature-flags.jsonl', 'feature-flags.jsonl');
    copy('/data/home/nodered', 'post-deploy-health.json', 'post-deploy-health.json');
    const perf = list(`${root}/perf`).filter(name => /^perf-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().reverse();
    const grid = list(`${root}/grid-live-1s`).filter(name => /^\d{4}-\d{2}-\d{2}-\d{2}\+[12]\.csv(?:\.gz)?$/.test(name));
    const gridSummary = list(`${root}/grid-live`).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl(?:\.gz)?$/.test(name)).sort().reverse();
    for (const [index, name] of (archive ? perf : perf.slice(0, 1)).entries()) {
        copy(`${root}/perf`, name, name, index === 0 ? 0 : now - 3 * 86400000, true);
    }
    if (archive) for (const name of grid.sort().reverse()) copy(`${root}/grid-live-1s`, name, `grid/${name}`, now - 3 * 86400000);
    for (const name of archive ? gridSummary : gridSummary.slice(0, 3)) {
        copy(`${root}/grid-live`, name, `grid-summary/${name}`, archive ? now - 3 * 86400000 : 0);
    }
    if (archive) for (const name of list(`${root}/automations`).filter(name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))) {
        copy(`${root}/automations`, name, `automations/${name}`, now - 3 * 86400000);
    }
    const runtime = { sampledAt: {}, mqttConfigured: null };
    const get = async (key, fn) => {
        try {
            runtime[key] = await fn();
            runtime.sampledAt[key] = Date.now();
        }
        catch { unavailable.push(`${key}: unavailable`); }
    };
    const context = async url => {
        const { msg } = JSON.parse(await api('GET', `/context/${url}`));
        if (typeof msg !== 'string') return msg;
        try { return JSON.parse(msg); } catch { return msg; }
    };
    await get('identity', async () => {
        const { flows } = JSON.parse(await api('GET', '/flows'));
        const tabs = flows.filter(node => node.type === 'tab' && /^d#\d+\b/.test(node.label));
        if (tabs.length !== 1) throw new Error('expected one version tab');
        const tab = tabs[0];
        const block = [...(tab.info || '').matchAll(/<!-- victron-deployment-source -->\s*([\s\S]*?)\s*<!-- \/victron-deployment-source -->/g)];
        const stamp = block.length === 1 ? JSON.parse(block[0][1]) : {};
        const controller = flows.find(node => node.type === 'function' && node.z === tab.id && node.name === 'Battery + Grid Controller');
        return { label: tab.label, sha: stamp.dashboard === stamp.automations ? stamp.dashboard : null,
            tab: tab.id, controller: controller?.id, disabled: tab.disabled === true || !controller || controller.d === true };
    });
    const id = runtime.identity;
    const readWrite = async () => {
        // Node 01's output-stage publishes the channel array; readback.js assigns ESS index 1.
        const feedback = await context(`node/${id.controller}/gridWriteFeedback`);
        if (!Array.isArray(feedback)) throw new Error('Invalid feedback context');
        return feedback[1] ?? null;
    };
    await Promise.all([
        get('loop', () => context(`flow/${id.tab}/gridLoopHealth`)),
        get('inputs', () => context(`node/${id.controller}/gridInputArrivals`)),
        get('mqttConfigured', async () => {
            const evidence = await context('node/anenji-model/solarAssistantConfig');
            if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence) ||
                Object.keys(evidence).length !== 2 ||
                !Object.hasOwn(evidence, 'configured') || !Object.hasOwn(evidence, 'checkedAt') ||
                typeof evidence.configured !== 'boolean' ||
                !Number.isFinite(evidence.checkedAt) || evidence.checkedAt <= 0) return null;
            return evidence.configured;
        }),
        get('mqtt', async () => {
            const state = await context('node/anenji-model/telemetry');
            return { receivedAt: state.receivedAt, connected: state.connected };
        }),
        get('bms', () => context(`flow/${id.tab}/bmsWatchdogState`)),
        get('journalHealth', () => context('global/featureFlagJournalHealth')),
        get('flags', async () => Object.fromEntries(Object.entries(await context('global/featureFlags'))
            .map(([key, value]) => [key, value.enabled]))),
        get('connected', () => JSON.parse(execFileSync('python3', ['-c', `
import dbus, json
bus = dbus.SystemBus()
names = [n for n in bus.list_names() if n.startswith('com.victronenergy.battery.tty')]
print(json.dumps([float(bus.get_object(n, '/Connected', introspect=False).GetValue(dbus_interface='com.victronenergy.BusItem', timeout=2)) for n in names], allow_nan=False))
`], { timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }))),
        (async () => {
            await get('write', readWrite);
            // Allow an in-flight ESS read-back to settle. Never substitute a later command.
            const initial = runtime.write;
            if ((initial?.phase === 'pending' || initial?.phase === 'reading') && Number.isFinite(initial.sent) && Number.isFinite(initial.value) &&
                (initial.fault === undefined || initial.fault === false)) {
                // The read is requested after 4 s, then consumed on a later controller tick.
                for (let i = 0; i < 8; i++) {
                    await wait(1000);
                    const next = await readWrite().catch(() => null);
                    if (next?.phase === 'failed' || next?.fault) {
                        runtime.write = next;
                        break;
                    }
                    if (!next || !Number.isFinite(next.sent) || !Number.isFinite(next.value)) {
                        runtime.writeRecheckUnavailable = true;
                        break;
                    }
                    if (next.sent !== initial.sent || next.value !== initial.value) {
                        runtime.writeChanged = true;
                        break;
                    }
                    if (next.phase === 'verified') {
                        runtime.write = next;
                        runtime.sampledAt.write = Date.now();
                        break;
                    }
                    if (next.phase !== 'pending' && next.phase !== 'reading') break;
                }
            }
            await get('setpoint', () => JSON.parse(execFileSync('python3', ['-c', `
import dbus, json
bus = dbus.SystemBus()
item = bus.get_object('com.victronenergy.settings', '/Settings/CGwacs/AcPowerSetPoint', introspect=False)
print(json.dumps(float(item.GetValue(dbus_interface='com.victronenergy.BusItem', timeout=2)), allow_nan=False))
`], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] })));
            if (runtime.write?.phase === 'verified' && Number.isFinite(runtime.write.value) &&
                Number.isFinite(runtime.setpoint) && runtime.write.value !== runtime.setpoint) {
                await get('writeChanged', async () => {
                    const after = await readWrite();
                    if (after?.phase === 'failed') {
                        runtime.write = after;
                        return false;
                    }
                    if (!Number.isFinite(after?.sent) || !Number.isFinite(after.value)) {
                        throw new Error('ESS feedback unavailable during recheck');
                    }
                    return after.sent !== runtime.write.sent || after.phase !== runtime.write.phase ||
                        after.value !== runtime.write.value;
                });
                runtime.writeRecheckUnavailable = runtime.writeChanged === undefined;
            }
        })(),
        get('disk', () => {
            const { bavail, blocks, bsize } = fs.statfsSync(root);
            return { bytes: bavail * bsize, fraction: bavail / blocks };
        })
    ]);
    runtime.monotonicMs = Number(process.hrtime.bigint() / 1000000n);
    runtime.monotonicAt = Date.now();
    runtime.loadPerCore = os.loadavg()[0] / os.cpus().length;
    runtime.journalPending = fs.existsSync(`${root}/feature-flags.jsonl.committing`);
    return { at: Date.now(), startedAt: now, runtime, files, logFiles, perfPresent: !!perf.length, unavailable };
}

if (typeof createAdminApi === 'function') {
    capture(process.argv[2] === 'archive', createAdminApi({ getTimeoutMs: 3000 }))
        .then(result => {
            // Compress before SSH, including on GX builds without SSH compression.
            const gzip = require('node:zlib').createGzip({ level: 1 });
            gzip.pipe(process.stdout);
            gzip.end(JSON.stringify(result));
        })
        .catch(() => { console.error('GX read-only capture failed'); process.exitCode = 1; });
}

if (module.id !== '[stdin]') module.exports = { capture, copyNodeRedLogs };
