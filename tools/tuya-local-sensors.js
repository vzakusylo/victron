#!/usr/bin/env node
// Reads the two Tuya Wi-Fi temperature sensors on battery ("Accumulator tank temp", "Exchange
// plate") from the local network, without the Tuya cloud.
//
// The sensors sleep. When one wakes (on a change of 0.3 °C or on its periodic report) it sends a
// UDP beacon to port 6667 for a few seconds. This tool listens for the beacons, connects to the
// sensor at once (tuyapi, protocol version from the beacon) and takes the DPs it pushes:
//   DP 1 temperature × 10 (°C), DP 2 humidity (%), DP 3 battery_state (low / middle / high).
// Tested 2026-11-09: connect in ~0.4 s, DP 1 / 2 pushed within 2 s.
// PIR sensors with a known IP and protocol are also checked on TCP 6668 every second:
// the toilet sensor is <motion-sensor-host> / 3.4 and sends no observed discovery beacon.
//
// Usage (on the GX, exec node "Read local battery sensors" in spawn mode, restarted every 10 min):
//   node /data/home/nodered/tools/tuya-local-sensors.js [lifetime_s]   (default 630 s)
// Keys: /data/home/nodered/grid-control-config/tuya-local-sensors.json (not in the repo, mode 600)
//   { "<deviceId>": { "role": "acc" | "plate", "key": "<local key>" }, ... }
//   plus (d#152) every sleeping battery device of grid-control-config/tuya-devices.json (made by
//   tools/tuya-devices-setup.js) as role 'dev': raw DPs only, decoded by "Devices model" (50).
// Last readings: /data/home/nodered/grid-control-config/tuya-local-sensors-last.json — printed
//   again at every start (cached: true), so the page has values after a restart.
// Output: one JSON line per event, never the keys:
//   { kind: 'start', t, devices }   { kind: 'reading', t, role, id, ip, version, temp, hum, bat, dps, cached }
//   { kind: 'error', t, role, error }
'use strict';
const fs = require('fs');
const crypto = require('crypto');
const dgram = require('dgram');
const net = require('net');
const path = require('path');

const DIR = '/data/home/nodered/grid-control-config/';
const KEYS = process.env.TUYA_LOCAL_KEYS || DIR + 'tuya-local-sensors.json';
const LAST = process.env.TUYA_LOCAL_LAST || DIR + 'tuya-local-sensors-last.json';
const EVENT_DIR = process.env.TUYA_EVENT_DIR || '/data/home/nodered/grid-control-logs/sensor-events/';
const LIB = process.env.TUYAPI || '/data/home/nodered/.node-red/node_modules/tuyapi';
const LIFE_MS = (Number(process.argv[2]) || 630) * 1000;
const COLLECT_MS = 6000;      // stay connected at most this long (battery)
const QUIET_MS = 20000;       // ignore further beacons of the same wake
const READ_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = 500;
const DISCONNECT_MS = 1000;
const LOCK_DIR = process.env.TUYA_LOCAL_LOCK_DIR || '/tmp';
const BEACON_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();

const out = (o) => process.stdout.write(JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n');
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; } };
function safeError(error) {
    let message = typeof error === 'string' ? error.trim() :
        error && typeof error === 'object' ? String(error.code || error.message || error.name || '') : '';
    if (!message) message = error && typeof error === 'object' ?
        (Object.keys(error).length ? 'unrecognized error object' : 'empty error object') : 'unknown error';
    return message.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '<host>')
        .replace(/\b[0-9a-f]{16,}\b/gi, '<redacted>')
        .replace(/\b[A-Za-z0-9_-]{20,}\b/g, '<redacted>');
}

function decodeBeacon(m) {
    try {
        if (m.length > 28 && m.readUInt32BE(0) === 0x000055aa) {          // 3.1–3.4: AES-128-ECB
            const d = crypto.createDecipheriv('aes-128-ecb', BEACON_KEY, null);
            return JSON.parse(Buffer.concat([d.update(m.slice(20, m.length - 8)), d.final()]).toString());
        }
        if (m.length > 50 && m.readUInt32BE(0) === 0x00006699) {          // 3.5: AES-128-GCM
            const hdr = m.slice(4, 18), iv = m.slice(18, 30), tag = m.slice(m.length - 20, m.length - 4);
            const d = crypto.createDecipheriv('aes-128-gcm', BEACON_KEY, iv);
            d.setAAD(hdr); d.setAuthTag(tag);
            return JSON.parse(Buffer.concat([d.update(m.slice(30, m.length - 20)), d.final()]).slice(4).toString());
        }
    } catch (e) { /* not a Tuya beacon */ }
    return null;
}

function decode(dps) {
    const temp = Number.isFinite(Number(dps['1'])) ? Number(dps['1']) / 10 : null;
    const hum = Number.isFinite(Number(dps['2'])) ? Number(dps['2']) : null;
    const bat = typeof dps['3'] === 'string' ? dps['3'] : (Number.isFinite(Number(dps['4'])) ? Number(dps['4']) : null);
    return { temp, hum, bat };
}

const keys = readJson(KEYS, null);
if (!keys) { out({ kind: 'error', error: 'no key file ' + KEYS }); process.exit(1); }
// d#152: every other sleeping battery device of the account (T & H sensors, smoke detectors) from
// tools/tuya-devices-setup.js, role 'dev'; their raw DPs are decoded by "Devices model" (50).
const ALL = readJson(process.env.TUYA_DEVICES || DIR + 'tuya-devices.json', {});
for (const id of Object.keys(ALL)) {
    if (!keys[id] && ALL[id].battery && ALL[id].key) keys[id] = {
        role: 'dev', key: ALL[id].key, name: ALL[id].name, ip: ALL[id].ip, version: ALL[id].version,
        pirDp: Object.keys(ALL[id].dps || {}).find((dp) => ALL[id].dps[dp].code === 'pir_state')
    };
}
let TuyAPI;
try { TuyAPI = require(LIB); } catch (e) { out({ kind: 'error', error: 'tuyapi not found: ' + e.message }); process.exit(1); }

const last = readJson(LAST, {});
out({ kind: 'start', devices: Object.keys(keys).map((id) => keys[id].role) });
for (const id of Object.keys(last)) {
    if (keys[id]) out(Object.assign({}, last[id], { kind: 'reading', cached: true, t: last[id].t }));
}

const busy = {};
const eventQueue = new Map();
const lastPir = new Map();
let eventTimer, eventFlush, stopping = false;
function queueEvent(r, dps, k) {
    const date = new Date(r.t), pad = v => String(v).padStart(2, '0');
    const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(pad).join('-');
    const pir = dps[k.pirDp];
    if (pir === 'pir' || pir === 'none') {
        const signature = JSON.stringify([day, Object.entries(dps).sort()]);
        if (lastPir.get(r.id) === signature) return;
        lastPir.set(r.id, signature);
    }
    const file = EVENT_DIR + day + '.jsonl';
    eventQueue.set(file, (eventQueue.get(file) || '') +
        JSON.stringify({ t: r.t, id: r.id, name: k.name || '', dps, source: 'local' }) + '\n');
    scheduleEvents();
}
function scheduleEvents() {
    if (eventTimer || eventFlush || stopping) return;
    eventTimer = setTimeout(async () => {
        eventTimer = null;
        eventFlush = flushEvents();
        await eventFlush;
        eventFlush = null;
        if (eventQueue.size) scheduleEvents();
    }, 20000);
}
async function flushEvents() {
    const batch = [...eventQueue];
    eventQueue.clear();
    if (!batch.length) return;
    try {
        await fs.promises.mkdir(EVENT_DIR, { recursive: true });
        for (const [file, text] of batch) await fs.promises.appendFile(file, text);
    } catch (e) {
        lastPir.clear();
        out({ kind: 'error', error: 'sensor event log: ' + e.message });
    }
}
// The 10-minute listener runs overlap. Share the wake cooldown so only one reader connects.
function claim(id) {
    const file = path.join(LOCK_DIR, 'tuya-local-read-' + encodeURIComponent(id) + '.lock');
    try {
        try {
            if (Date.now() - fs.statSync(file).mtimeMs >= QUIET_MS) fs.unlinkSync(file);
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        fs.closeSync(fs.openSync(file, 'wx', 0o600));
        return file;
    } catch (e) {
        if (e.code !== 'EEXIST') out({ kind: 'error', id, error: 'sensor read lock: ' + e.message });
        return null;
    }
}

function readAttempt(id, beacon) {
    const k = keys[id];
    const dps = {};
    const dev = new TuyAPI({ id, key: k.key, ip: beacon.ip, version: String(beacon.version || '3.3'), issueGetOnConnect: false });
    return new Promise((resolve) => {
        let finished = false, timeout, completion;
        const clear = (timer) => { if (timer) clearTimeout(timer); };
        const detach = () => {
            clear(timeout);
            clear(completion);
            dev.removeListener('data', take);
            dev.removeListener('dp-refresh', take);
        };
        const detachError = () => dev.removeListener('error', onError);
        const finish = (why) => {
            if (finished) return;
            finished = true;
            detach();
            let closing;
            try { closing = dev.disconnect(); }
            catch (e) { detachError(); resolve({ error: 'disconnect failed: ' + safeError(e), retry: false }); return; }
            const closeTimeout = setTimeout(() => {
                detachError();
                resolve({ error: 'disconnect timed out', retry: false });
            }, DISCONNECT_MS);
            Promise.resolve(closing).then(() => {
                clear(closeTimeout);
                detachError();
                const hasData = k.role === 'dev' ? Object.keys(dps).length > 0 : dps['1'] !== undefined;
                resolve(hasData ? { dps } : { error: why || 'no data', retry: true });
            }, (e) => {
                clear(closeTimeout);
                detachError();
                resolve({ error: 'disconnect failed: ' + safeError(e), retry: false });
            });
        };
        const take = (d) => {
            if (!d || typeof d !== 'object' || !d.dps) return;
            Object.assign(dps, d.dps);
            if (k.role === 'dev' && (!k.pirDp || ['pir', 'none'].includes(dps[k.pirDp]))) {
                if (!completion) completion = setTimeout(() => finish(), 1500);
            } else if (dps['1'] !== undefined && dps['2'] !== undefined && !completion) {
                completion = setTimeout(() => finish(), 500);
            }
        };
        const onError = (e) => finish('connection error: ' + safeError(e));
        dev.on('data', take);
        dev.on('dp-refresh', take);
        dev.on('error', onError);
        timeout = setTimeout(() => finish('read timed out'), COLLECT_MS);
        Promise.resolve().then(() => dev.connect()).then(() => {
            if (finished) return;
            return Promise.resolve(dev.get({ schema: true })).then(take)
                .catch(() => { /* 3.4 sensors answer "json obj data unvalid"; data may arrive as a push */ });
        }).catch((e) => finish('connect failed: ' + safeError(e)));
    });
}

function publishReading(id, beacon, dps) {
    const k = keys[id];
    // a wake does not always push every DP: keep the DPs of the last reading that this one lacks
    const prev = last[id] && last[id].dps ? last[id].dps : {};
    const allDps = k.role === 'dev' ? Object.assign({}, prev, dps) : dps;
    const r = Object.assign({ kind: 'reading', t: Date.now(), role: k.role, id, ip: beacon.ip, version: beacon.version, dps: allDps, reportedDps: dps, cached: false },
        k.role === 'dev' ? { temp: null, hum: null, bat: null } : decode(dps));
    if (k.pirDp) r.pirSeenAt = ['pir', 'none'].includes(dps[k.pirDp]) ? r.t : (last[id] && last[id].pirSeenAt) || 0;
    last[id] = Object.assign({}, r, { kind: undefined, cached: undefined });
    try { fs.writeFileSync(LAST, JSON.stringify(last, null, 1)); } catch (e) { /* no cache */ }
    if (k.role === 'dev') queueEvent(r, dps, k);
    out(r);
}

function read(id, beacon, lock) {
    if (!lock && !claim(id)) return;
    if (busy[id] && Date.now() - busy[id] < QUIET_MS) return;
    busy[id] = Date.now();
    (async () => {
        let reason = 'no data';
        try {
            for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
                const result = await readAttempt(id, beacon);
                if (result.dps) { publishReading(id, beacon, result.dps); return; }
                reason = result.error;
                if (!result.retry || attempt + 1 === READ_ATTEMPTS) break;
                await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
            }
            out({ kind: 'error', role: keys[id].role, id, error: 'no data (' + reason + ')' });
        } finally { delete busy[id]; }
    })();
}

const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
sock.on('message', (m) => {
    const b = decodeBeacon(m);
    if (!b || !b.gwId || !keys[b.gwId]) return;
    if (busy[b.gwId] && Date.now() - busy[b.gwId] < QUIET_MS) return;
    read(b.gwId, b);
});
sock.on('error', (e) => { out({ kind: 'error', error: 'udp 6667: ' + e.message }); process.exit(1); });
sock.bind(6667);
const probing = new Set();
const pirIds = Object.keys(ALL).filter((id) => keys[id] && keys[id].role === 'dev' && keys[id].ip && keys[id].version &&
    Object.values(ALL[id].dps || {}).some((dp) => dp.code === 'pir_state'));
setInterval(() => {
    for (const id of pirIds) {
        if (probing.has(id) || (busy[id] && Date.now() - busy[id] < QUIET_MS)) continue;
        const lock = claim(id);
        if (!lock) continue;
        probing.add(id);
        const socket = net.createConnection({ host: keys[id].ip, port: 6668 });
        let settled = false;
        const finish = (connected) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            probing.delete(id);
            if (connected) read(id, { ip: keys[id].ip, version: keys[id].version }, lock);
            else {
                try { fs.unlinkSync(lock); } catch (e) {
                    if (e.code !== 'ENOENT') out({ kind: 'error', id, error: 'sensor probe lock: ' + e.message });
                }
            }
        };
        socket.setTimeout(250);
        socket.on('connect', () => finish(true));
        socket.on('timeout', () => finish(false));
        socket.on('error', () => finish(false));
    }
}, 1000);
setTimeout(async () => {
    stopping = true;
    clearTimeout(eventTimer);
    await eventFlush;
    await flushEvents();
    process.exit(0);
}, LIFE_MS);
