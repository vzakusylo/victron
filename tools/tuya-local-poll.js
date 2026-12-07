#!/usr/bin/env node
// Reads every mains-powered Tuya device of grid-control-config/tuya-devices.json (made by
// tools/tuya-devices-setup.js) once over the LOCAL network: connect, take the DPs, disconnect.
// Not polled: battery sensors (they sleep; tools/tuya-local-sensors.js reads them on their beacon)
// and the devices of the tuya-smart-device nodes in the flow (one local connection per device).
//
// Runs in a single child of the "Devices model" Function process; also usable as a one-shot CLI.
// Protocol version: tried 3.3, 3.4, 3.5 until one answers; the working one is remembered in
//   grid-control-config/tuya-devices-ver.json (no keys).
// IP: from the setup; a device without one (off at setup) is looked up by its MAC in the ARP table.
// Last good readings: grid-control-config/tuya-devices-last.json { id: { t, ip, version, dps } } (no keys).
// Output: one JSON line per device { kind: 'reading', id, t, ip, version, dps } or { kind: 'error', id, error },
//   then { kind: 'done', ms }. Never prints keys.
'use strict';
const fs = require('fs');
const { fork } = require('child_process');

const DIR = '/data/home/nodered/grid-control-config/';
const LIB = process.env.TUYAPI || '/data/home/nodered/.node-red/node_modules/tuyapi';
const WAIT_MS = 3500;
const PARALLEL = 4;
const HARD_LIMIT_MS = 25000;
const MAX_DEVICES = 128;

// A device that was off at setup has no IP in tuya-devices.json: take it from the ARP table by its
// MAC, or from its last good reading (the ARP entry is gone after a GX restart).
// The table is read from /proc/net/arp: the exec of Node-RED runs as user nodered, whose PATH has
// no `ip` (it is in /sbin), so `ip neigh` failed there. Columns: IP, HW type, Flags, HW address,
// Mask, Device; flags 0x0 = incomplete entry (no answer), skipped.
function arpTable(text) {
    const arp = {};
    let t = text;
    if (t === undefined) { try { t = fs.readFileSync('/proc/net/arp', 'utf8'); } catch (e) { t = ''; } }
    for (const line of String(t).split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f.length < 4 || !/^\d+\.\d+\.\d+\.\d+$/.test(f[0]) || f[2] === '0x0') continue;
        const mac = f[3].toLowerCase();
        if (/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac) && mac !== '00:00:00:00:00:00') arp[mac] = f[0];
    }
    return arp;
}
function readOnce(TuyAPI, id, d, version, timeoutMs) {
    return new Promise((resolve) => {
        const dps = {};
        let done = false, got = false;
        let settle;
        const dev = new TuyAPI({ id, key: d.key, ip: d.ip, version, issueGetOnConnect: false, issueRefreshOnConnect: false });
        const finish = (err) => {
            if (done) return; done = true;
            clearTimeout(timer);
            clearTimeout(settle);
            try { dev.disconnect(); } catch (e) { /* gone */ }
            resolve(got ? { dps } : { error: err || 'no data' });
        };
        const take = (x) => { if (!done && x?.dps && typeof x.dps === 'object') { Object.assign(dps, x.dps); got = true; } };
        dev.on('data', take);
        dev.on('dp-refresh', take);
        dev.on('error', (e) => { if (!got) finish(String(e && e.message || e)); });
        const timer = setTimeout(() => finish('timeout'), timeoutMs);
        Promise.resolve().then(() => dev.connect()).then(() => {
            if (done) { dev.disconnect(); return; }
            return Promise.resolve(dev.get({ schema: true })).then(x => {
                take(x);
                if (!done && got) settle = setTimeout(() => finish(), 300);
            }, () => { /* wait for pushed data */ });
        }).catch(e => finish('connect: ' + e.message));
    });
}

let inFlight, cursor = 0;
async function run({ dir = DIR, TuyAPI, out = () => {} } = {}) {
    const t0 = Date.now(), end = t0 + HARD_LIMIT_MS;
    async function read(name, fallback) {
        const file = dir + name;
        try {
            if ((await fs.promises.stat(file)).size > 1024 * 1024) throw new Error('Tuya poll input exceeds size limit: ' + name);
            const value = JSON.parse(await fs.promises.readFile(file, 'utf8'));
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Tuya poll input: ' + name);
            return value;
        } catch (error) {
            if (error.code === 'ENOENT') return fallback;
            throw error;
        }
    }
    const devices = await read('tuya-devices.json', null);
    if (!devices) return;
    if (Object.keys(devices).length > MAX_DEVICES) throw new Error('Tuya poll device limit exceeded');
    const [ver, last] = await Promise.all([read('tuya-devices-ver.json', {}), read('tuya-devices-last.json', {})]);
    const arp = Object.values(devices).some(d => !d.ip) ? arpTable() : {};
    const ids = Object.keys(devices).filter(id => {
        const d = devices[id];
        if (d.battery || d.node) return false;
        d.ip ||= arp[String(d.mac || '').toLowerCase()] || last[id]?.ip || '';
        return Boolean(d.ip);
    });
    if (!ids.length) return;
    TuyAPI ||= require(LIB);
    const begin = cursor % ids.length;
    const ordered = ids.slice(begin).concat(ids.slice(0, begin));
    let polled = 0;
    for (let i = 0; i < ordered.length && Date.now() < end; i += PARALLEL) {
        const group = ordered.slice(i, i + PARALLEL);
        const results = await Promise.allSettled(group.map(async id => {
            const d = devices[id], versions = ver[id] ? [ver[id]] : ['3.3', '3.4', '3.5'];
            let lastErr = '';
            for (const version of versions) {
                const remaining = end - Date.now();
                if (remaining <= 0) return;
                const result = await readOnce(TuyAPI, id, d, version, Math.min(WAIT_MS, remaining));
                if (result.dps) {
                    ver[id] = version;
                    last[id] = { t: Date.now(), ip: d.ip, version, dps: result.dps };
                    out({ kind: 'reading', id, ...last[id] });
                    return;
                }
                lastErr = version + ': ' + result.error;
            }
            if (versions.length === 1) delete ver[id];
            out({ kind: 'error', id, ip: d.ip, error: lastErr });
        }));
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        polled += group.length;
    }
    cursor = (begin + polled) % ids.length;
    for (const [name, value] of [['tuya-devices-ver.json', ver], ['tuya-devices-last.json', last]]) {
        const file = dir + name, temp = file + '.poll.tmp';
        const content = JSON.stringify(value);
        if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('Tuya poll output exceeds size limit: ' + name);
        await fs.promises.writeFile(temp, content, { mode: 0o600 });
        await fs.promises.rename(temp, file);
    }
    out({ kind: 'done', ms: Date.now() - t0, polled });
}

function poll(options) {
    return inFlight ||= run(options).finally(() => { inFlight = undefined; });
}

function createPollWorker(spawn = () => fork(__filename, ['--worker'], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })) {
    let child, pending;
    function finish(error) {
        if (!pending) return;
        const { resolve, reject, timer } = pending;
        pending = undefined;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
    }
    function requestPoll() {
        if (pending) return pending.result;
        if (child && !child.connected) return Promise.reject(new Error('Tuya poll worker is stopping'));
        if (!child) {
            const worker = spawn();
            child = worker;
            worker.on('message', reply => {
                if (child === worker && reply?.type === 'poll-result') finish(reply.error ? new Error(reply.error) : undefined);
            });
            worker.on('error', error => {
                if (child === worker) {
                    if (!worker.pid) child = undefined;
                    else worker.kill();
                    finish(error);
                }
            });
            worker.on('exit', (code, signal) => {
                if (child !== worker) return;
                child = undefined;
                finish(new Error(`Tuya poll worker exited (${signal || code})`));
            });
            worker.unref();
            worker.channel.unref();
        }
        const worker = child;
        let resolve, reject;
        const result = new Promise((ok, fail) => { resolve = ok; reject = fail; });
        const timer = setTimeout(() => {
            finish(new Error('Tuya poll worker timed out'));
            worker.kill();
        }, 40000);
        timer.unref();
        pending = { result, resolve, reject, timer };
        worker.send('poll', error => { if (error && child === worker) finish(error); });
        return result;
    }
    function stopWorker() {
        if (child?.connected) child.disconnect();
    }
    return { requestPoll, stopWorker };
}

module.exports = { poll, createPollWorker, ...createPollWorker() };
if (require.main === module) {
    if (process.argv[2] === '--worker' && process.send) {
        process.on('disconnect', () => process.exit());
        process.on('message', async message => {
            if (message !== 'poll') return;
            let error;
            try { await poll(); } catch (cause) { error = cause.code || cause.name; }
            if (process.connected) process.send({ type: 'poll-result', error });
        });
    } else {
        poll({ out: event => process.stdout.write(JSON.stringify({ t: Date.now(), ...event }) + '\n') })
            .catch(error => { console.error('Tuya local poll failed: ' + (error.code || error.name)); process.exitCode = 1; });
    }
}
