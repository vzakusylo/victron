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
const HP_SENSOR_RETRY_ENABLED = process.argv.includes('--hp-local-sensor-retry');
const COLLECT_MS = 6000;      // stay connected at most this long (battery)
const WAKE_WINDOW_MS = 3000;   // retry budget only; does not shorten the collection window
const QUIET_MS = 20000;       // ignore further beacons of the same wake
const READ_ATTEMPTS = 2;
const RETRY_BACKOFF_MS = 100;
const DISCONNECT_MS = 1000;
const TAKEOVER_ORPHAN_MS = 2 * 60 * 1000;
const LOCK_DIR = process.env.TUYA_LOCAL_LOCK_DIR || '/tmp';
const BEACON_KEY = crypto.createHash('md5').update('yGAdlopoPVldABfn').digest();

const out = (o) => process.stdout.write(JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n');
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; } };
const SAFE_ERROR_CODES = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH',
    'EAI_AGAIN', 'EPIPE', 'ENOTFOUND', 'EINVAL', 'EACCES', 'ENOENT', 'EEXIST'
]);
const TRANSIENT_ERROR_CODES = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'
]);
function errorCode(error) {
    return error && typeof error === 'object' && SAFE_ERROR_CODES.has(error.code) ? error.code : '';
}
function safeError(error) {
    const code = errorCode(error);
    if (code) return code;
    const message = error && typeof error === 'object' && typeof error.message === 'string' ? error.message :
        (typeof error === 'string' ? error : '');
    if (/timeout|timed out/i.test(message)) return 'timeout';
    if (isTransientError(error)) return 'connection error';
    return error && typeof error === 'object' && error.name === 'TimeoutError' ? 'timeout' : 'device error';
}
function isTransientError(error) {
    if (TRANSIENT_ERROR_CODES.has(errorCode(error))) return true;
    const message = error && typeof error === 'object' && typeof error.message === 'string' ? error.message :
        (typeof error === 'string' ? error : '');
    return /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)\b|connection timed out|connect(?:ion)? timeout/i.test(message);
}
function isTerminalConnectionError(error) {
    if (errorCode(error) && !['EINVAL', 'EACCES', 'ENOENT', 'EEXIST'].includes(errorCode(error))) return true;
    const message = error && typeof error === 'object' && typeof error.message === 'string' ? error.message :
        (typeof error === 'string' ? error : '');
    return /^error from socket:|connection timed out|connect(?:ion)? timeout/i.test(message);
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

const TEMP_DP_CODES = new Set(['temp_current', 'va_temperature', 'temp_value']);
function numericDp(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}
function temperatureDp(raw) {
    const value = numericDp(raw);
    return value === null ? null : value / 10;
}
function temperatureDpFromDps(dps) {
    if (!dps || typeof dps !== 'object' || Array.isArray(dps) || !Object.hasOwn(dps, '1')) return null;
    return temperatureDp(dps['1']);
}

function validDp(k, dp, value) {
    const code = k.dps && k.dps[dp] && k.dps[dp].code;
    if (dp === String(k.pirDp || '') || code === 'pir_state') return value === 'pir' || value === 'none';
    if (['acc', 'plate'].includes(k.role) && dp === '1') return temperatureDp(value) !== null;
    if (TEMP_DP_CODES.has(code)) return numericDp(value) !== null;
    return typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value) ||
        typeof value === 'string' && value.trim() !== '';
}

function validDps(k, dps) {
    const valid = {};
    for (const [dp, value] of Object.entries(dps)) if (validDp(k, dp, value)) valid[dp] = value;
    return valid;
}

function invalidatesCompletion(k, dps) {
    if (['acc', 'plate'].includes(k.role) && Object.hasOwn(dps, '1') && temperatureDp(dps['1']) === null) return true;
    if (k.role === 'dev' && k.pirDp && Object.hasOwn(dps, k.pirDp) && !validDp(k, k.pirDp, dps[k.pirDp])) return true;
    if (k.role === 'dev' && !k.pirDp) {
        return Object.entries(dps).some(([dp, value]) => TEMP_DP_CODES.has(k.dps && k.dps[dp] && k.dps[dp].code) &&
            numericDp(value) === null);
    }
    return false;
}

function decode(dps) {
    const temp = HP_SENSOR_RETRY_ENABLED
        ? temperatureDp(dps['1'])
        : Number.isFinite(Number(dps['1'])) ? Number(dps['1']) / 10 : null;
    const hum = Number.isFinite(Number(dps['2'])) ? Number(dps['2']) : null;
    const bat = typeof dps['3'] === 'string' ? dps['3'] : (Number.isFinite(Number(dps['4'])) ? Number(dps['4']) : null);
    return { temp, hum, bat };
}

const keys = readJson(KEYS, null);
if (!keys) { out({ kind: 'error', error: HP_SENSOR_RETRY_ENABLED ? 'no key file' : 'no key file ' + KEYS }); process.exit(1); }
// d#152: every other sleeping battery device of the account (T & H sensors, smoke detectors) from
// tools/tuya-devices-setup.js, role 'dev'; their raw DPs are decoded by "Devices model" (50).
const ALL = readJson(process.env.TUYA_DEVICES || DIR + 'tuya-devices.json', {});
let invalidInventoryEntries = 0;
for (const id of Object.keys(ALL)) {
    const device = ALL[id];
    if (HP_SENSOR_RETRY_ENABLED && (!device || typeof device !== 'object' || Array.isArray(device))) {
        invalidInventoryEntries++;
        continue;
    }
    if (!keys[id] && device.battery && device.key) {
        const dps = device.dps || {};
        const pirDp = HP_SENSOR_RETRY_ENABLED
            ? Object.keys(dps).find((dp) => dps[dp]?.code === 'pir_state')
            : Object.keys(ALL[id].dps || {}).find((dp) => ALL[id].dps[dp].code === 'pir_state');
        keys[id] = { role: 'dev', key: device.key, name: device.name, ip: device.ip, version: device.version,
            pirDp, ...(HP_SENSOR_RETRY_ENABLED ? { dps } : {}) };
    }
    else if (HP_SENSOR_RETRY_ENABLED && keys[id] && keys[id].role === 'dev') {
        const dps = device.dps || {};
        const pirDp = Object.keys(dps).find((dp) => dps[dp]?.code === 'pir_state');
        keys[id].dps = keys[id].dps || dps;
        keys[id].pirDp = keys[id].pirDp || pirDp;
    }
}
if (invalidInventoryEntries) {
    out({ kind: 'error', error: 'malformed device inventory entries skipped',
        count: Math.min(invalidInventoryEntries, 1000) });
}
let TuyAPI;
try { TuyAPI = require(LIB); } catch (e) {
    out({ kind: 'error', error: 'tuyapi not found: ' + (HP_SENSOR_RETRY_ENABLED ? safeError(e) : e.message) });
    process.exit(1);
}

const last = readJson(LAST, {});
out({ kind: 'start', devices: Object.keys(keys).map((id) => keys[id].role) });
for (const id of Object.keys(last)) {
    if (!keys[id]) continue;
    if (HP_SENSOR_RETRY_ENABLED && ['acc', 'plate'].includes(keys[id].role)) {
        const record = last[id];
        const decoded = record && temperatureDpFromDps(record.dps);
        if (!Number.isFinite(record && record.t) || decoded === null || decoded === undefined ||
            typeof record.temp !== 'number' || !Number.isFinite(record.temp) || record.temp !== decoded) {
            out({ kind: 'error', role: keys[id].role, id, error: 'invalid cached temperature' });
            continue;
        }
    }
    out(Object.assign({}, last[id], { kind: 'reading', cached: true, t: last[id].t }));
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
        out({ kind: 'error', error: 'sensor event log: ' + (HP_SENSOR_RETRY_ENABLED ? safeError(e) : e.message) });
    }
}
// The 10-minute listener runs overlap. Share the wake cooldown so only one reader connects.
function claim(id) {
    if (!HP_SENSOR_RETRY_ENABLED) {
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
    const file = path.join(LOCK_DIR, 'tuya-local-read-' + encodeURIComponent(id) + '.lock');
    const create = () => {
        const token = crypto.randomBytes(16).toString('hex');
        const fd = fs.openSync(file, 'wx', 0o600);
        try { fs.writeSync(fd, token); } finally { fs.closeSync(fd); }
        return { file, token };
    };
    const takeover = file + '.takeover';
    const ownerFile = path.join(takeover, 'owner');
    const readOwner = (dir) => {
        let text;
        try { text = fs.readFileSync(path.join(dir, 'owner'), 'utf8'); }
        catch (e) { if (e.code === 'ENOENT') return null; throw e; }
        try {
            const owner = JSON.parse(text);
            return Number.isInteger(owner.pid) && typeof owner.token === 'string' ? owner : null;
        } catch (e) { return null; }
    };
    const alive = (pid) => {
        try { process.kill(pid, 0); return true; }
        catch (e) { return e.code === 'EPERM'; }
    };
    const releaseTakeover = (owner) => {
        if (!owner) return;
        let current;
        try { current = readOwner(takeover); }
        catch (e) { out({ kind: 'error', id, error: 'sensor lock takeover cleanup: ' + safeError(e) }); return; }
        if (!current || current.pid !== owner.pid || current.token !== owner.token) return;
        try {
            fs.unlinkSync(ownerFile);
            fs.rmdirSync(takeover);
        } catch (e) { if (e.code !== 'ENOENT') out({ kind: 'error', id, error: 'sensor lock takeover cleanup: ' + safeError(e) }); }
    };
    const removeOrphan = (dir) => {
        try { fs.unlinkSync(path.join(dir, 'owner')); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        try { fs.rmdirSync(dir); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
    };
    const acquireTakeover = () => {
        const owner = { pid: process.pid, token: crypto.randomBytes(16).toString('hex') };
        const create = () => {
            fs.mkdirSync(takeover, { mode: 0o700 });
            const fd = fs.openSync(ownerFile, 'wx', 0o600);
            try { fs.writeSync(fd, JSON.stringify(owner)); } finally { fs.closeSync(fd); }
            return owner;
        };
        try { return create(); }
        catch (e) {
            if (e.code !== 'EEXIST') throw e;
        }
        let age;
        try { age = Date.now() - fs.statSync(takeover).mtimeMs; }
        catch (e) {
            if (e.code === 'ENOENT') {
                try { return create(); } catch (createError) { if (createError.code === 'EEXIST') return null; throw createError; }
            }
            throw e;
        }
        const previous = readOwner(takeover);
        if (previous ? alive(previous.pid) : age < TAKEOVER_ORPHAN_MS) return null;
        const orphan = takeover + '.orphan-' + process.pid + '-' + owner.token;
        try { fs.renameSync(takeover, orphan); }
        catch (e) { if (e.code === 'ENOENT' || e.code === 'EEXIST') return null; throw e; }
        try {
            const moved = readOwner(orphan);
            const changed = previous
                ? !moved || moved.pid !== previous.pid || moved.token !== previous.token
                : moved !== null;
            if (changed || moved && alive(moved.pid)) {
                try { fs.renameSync(orphan, takeover); }
                catch (restoreError) { if (restoreError.code !== 'EEXIST' && restoreError.code !== 'ENOENT') throw restoreError; }
                return null;
            }
            try { return create(); }
            catch (e) { if (e.code === 'EEXIST') return null; throw e; }
        } finally { removeOrphan(orphan); }
    };
    try {
        return create();
    } catch (e) {
        if (e.code !== 'EEXIST') { out({ kind: 'error', id, error: 'sensor read lock: ' + safeError(e) }); return null; }
    }
    let owner;
    try {
        owner = acquireTakeover();
        if (!owner) return null;
        let stale = false;
        try { stale = Date.now() - fs.statSync(file).mtimeMs >= QUIET_MS; }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        if (!stale) return null;
        const current = readOwner(takeover);
        if (!current || current.pid !== owner.pid || current.token !== owner.token) return null;
        try { fs.unlinkSync(file); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        try { return create(); }
        catch (e) {
            if (e.code !== 'EEXIST') out({ kind: 'error', id, error: 'sensor read lock: ' + safeError(e) });
            return null;
        }
    } catch (e) {
        out({ kind: 'error', id, error: 'sensor lock takeover: ' + safeError(e) });
        return null;
    } finally { releaseTakeover(owner); }
}

function readAttempt(id, beacon) {
    const k = keys[id];
    const dps = {};
    let invalidTemperature = false;
    const dev = new TuyAPI({ id, key: k.key, ip: beacon.ip, version: String(beacon.version || '3.3'), issueGetOnConnect: false });
    return new Promise((resolve) => {
        let finished = false, timeout, completion, lastError = '';
        const clear = (timer) => { if (timer) clearTimeout(timer); };
        const detach = () => {
            clear(timeout);
            clear(completion);
            dev.removeListener('data', take);
            dev.removeListener('dp-refresh', take);
        };
        const detachError = () => dev.removeListener('error', onError);
        const hasData = () => {
            if (k.role === 'dev') return Object.keys(dps).length > 0;
            if (!['acc', 'plate'].includes(k.role) || invalidTemperature) return false;
            if (temperatureDp(dps['1']) !== null) return true;
            return dps['1'] === undefined &&
                (typeof dps['3'] === 'string' && dps['3'].trim() !== '' || numericDp(dps['4']) !== null);
        };
        const finish = (why, retry = false) => {
            if (finished) return;
            finished = true;
            detach();
            const socket = dev.client;
            const complete = (closed) => {
                if (closed) detachError();
                if (!closed) { resolve({ error: 'transport close timed out', retry: false }); return; }
                if (hasData()) resolve({ dps });
                else resolve({ error: why || lastError || 'no data', retry });
            };
            if (!socket || socket.closed) {
                try { dev.disconnect(); } catch (e) { lastError = safeError(e); }
                complete(true);
                return;
            }
            let closeSettled = false;
            const onClose = () => {
                clear(closeTimeout);
                socket.removeListener('close', onClose);
                detachError();
                if (closeSettled) return;
                closeSettled = true;
                complete(true);
            };
            const closeTimeout = setTimeout(() => {
                if (closeSettled) return;
                closeSettled = true;
                complete(false);
            }, DISCONNECT_MS);
            socket.once('close', onClose);
            try { dev.disconnect(); } catch (e) { lastError = safeError(e); }
            try { if (!socket.destroyed) socket.destroy(); }
            catch (e) { lastError = safeError(e); }
            if (socket.closed) onClose();
        };
        const take = (d) => {
            if (finished) return;
            if (!d || typeof d !== 'object' || !d.dps || typeof d.dps !== 'object' || Array.isArray(d.dps)) return;
            if (['acc', 'plate'].includes(k.role) && Object.hasOwn(d.dps, '1')) {
                invalidTemperature = temperatureDp(d.dps['1']) === null;
            }
            if (completion && invalidatesCompletion(k, d.dps)) {
                clear(completion);
                completion = null;
            }
            const reported = validDps(k, d.dps);
            Object.assign(dps, reported);
            if (k.role === 'dev' && k.pirDp && ['pir', 'none'].includes(reported[k.pirDp]) && !completion) {
                completion = setTimeout(() => finish(), 1500);
            } else if (k.role === 'dev' && !k.pirDp && Object.keys(reported).length > 0 && !completion) {
                completion = setTimeout(() => finish(), 1500);
            } else if (['acc', 'plate'].includes(k.role) && Object.keys(reported).length > 0 &&
                temperatureDp(dps['1']) !== null && dps['2'] !== undefined && !completion) {
                completion = setTimeout(() => finish(), 500);
            }
        };
        const onError = (e) => {
            lastError = safeError(e);
            if (isTerminalConnectionError(e)) finish('connection error (' + lastError + ')', isTransientError(e));
        };
        dev.on('data', take);
        dev.on('dp-refresh', take);
        dev.on('error', onError);
        timeout = setTimeout(() => finish(lastError || 'read timed out'), COLLECT_MS);
        Promise.resolve().then(() => dev.connect()).then(() => {
            if (finished) return;
            return Promise.resolve(dev.get({ schema: true })).then(take)
                .catch((e) => {
                    lastError = safeError(e);
                    if (isTerminalConnectionError(e)) finish('connection error (' + lastError + ')', isTransientError(e));
                }); // Recoverable protocol/query errors may be followed by valid pushes.
        }).catch((e) => {
            lastError = safeError(e);
            finish('connect failed (' + lastError + ')', isTransientError(e));
        });
    });
}

function releaseLock(lock, id) {
    if (!lock) return;
    if (!HP_SENSOR_RETRY_ENABLED) {
        try { fs.unlinkSync(lock); } catch (e) {
            if (e.code !== 'ENOENT') out({ kind: 'error', id, error: 'sensor probe lock: ' + e.message });
        }
        return;
    }
    try {
        if (fs.readFileSync(lock.file, 'utf8') === lock.token) fs.unlinkSync(lock.file);
    } catch (e) { if (e.code !== 'ENOENT') out({ kind: 'error', error: 'sensor probe lock: ' + safeError(e) }); }
}

function publishReading(id, beacon, dps) {
    const k = keys[id];
    // a wake does not always push every DP: keep the DPs of the last reading that this one lacks
    const previous = last[id] || {};
    const prev = previous.dps || {};
    const allDps = k.role === 'dev' ? Object.assign({}, prev, dps) : dps;
    const t = Date.now();
    const r = Object.assign({ kind: 'reading', t, role: k.role, id, ip: beacon.ip, version: beacon.version, dps: allDps,
        reportedDps: dps, cached: false },
    k.role === 'dev' ? { temp: null, hum: null, bat: null } : decode(dps));
    if (HP_SENSOR_RETRY_ENABLED && k.pirDp) r.pirDp = k.pirDp;
    if (k.pirDp) r.pirSeenAt = ['pir', 'none'].includes(dps[k.pirDp]) ? r.t : (last[id] && last[id].pirSeenAt) || 0;
    const cacheTemperature = !HP_SENSOR_RETRY_ENABLED || !['acc', 'plate'].includes(k.role) ||
        temperatureDp(dps['1']) !== null;
    if (cacheTemperature) {
        last[id] = Object.assign({}, r, { kind: undefined, cached: undefined });
        try { fs.writeFileSync(LAST, JSON.stringify(last, null, 1)); } catch (e) { /* no cache */ }
    }
    if (k.role === 'dev') queueEvent(r, dps, k);
    out(r);
}

function read(id, beacon, lock) {
    if (!HP_SENSOR_RETRY_ENABLED) {
        if (!lock && !claim(id)) return;
        const k = keys[id];
        busy[id] = Date.now();
        const dps = {};
        let finished = false;
        const dev = new TuyAPI({ id, key: k.key, ip: beacon.ip, version: String(beacon.version || '3.3'), issueGetOnConnect: false });
        const finish = (why) => {
            if (finished) return;
            finished = true;
            try { dev.disconnect(); } catch (e) { /* gone */ }
            if (k.role === 'dev' ? !Object.keys(dps).length : dps['1'] === undefined) {
                out({ kind: 'error', role: k.role, id, error: 'no data from ' + beacon.ip + ' (' + why + ')' });
                return;
            }
            const prev = last[id] && last[id].dps ? last[id].dps : {};
            const allDps = k.role === 'dev' ? Object.assign({}, prev, dps) : dps;
            const r = Object.assign({ kind: 'reading', t: Date.now(), role: k.role, id, ip: beacon.ip,
                version: beacon.version, dps: allDps, reportedDps: dps, cached: false },
            k.role === 'dev' ? { temp: null, hum: null, bat: null } : decode(dps));
            if (k.pirDp) r.pirSeenAt = ['pir', 'none'].includes(dps[k.pirDp]) ? r.t : (last[id] && last[id].pirSeenAt) || 0;
            last[id] = Object.assign({}, r, { kind: undefined, cached: undefined });
            try { fs.writeFileSync(LAST, JSON.stringify(last, null, 1)); } catch (e) { /* no cache */ }
            if (k.role === 'dev') queueEvent(r, dps, k);
            out(r);
        };
        const take = (d) => {
            if (!d || typeof d !== 'object' || !d.dps) return;
            Object.assign(dps, d.dps);
            if (k.role === 'dev' && (!k.pirDp || ['pir', 'none'].includes(dps[k.pirDp]))) setTimeout(() => finish('complete'), 1500);
            else if (dps['1'] !== undefined && dps['2'] !== undefined) setTimeout(() => finish('complete'), 500);
        };
        dev.on('data', take);
        dev.on('dp-refresh', take);
        dev.on('error', () => { /* sensor goes back to sleep; handled by the timer */ });
        setTimeout(() => finish('timeout'), COLLECT_MS);
        dev.connect()
            .then(() => dev.get({ schema: true }).then(take)
                .catch(() => { /* 3.4 sensors answer "json obj data unvalid"; the data comes as a push */ }))
            .catch((e) => finish('connect failed: ' + e.message));
        return;
    }
    if (busy[id]) return;
    lock = lock || claim(id);
    if (!lock) return;
    busy[id] = true;
    (async () => {
        let reason = 'no data';
        const wakeAt = Number.isFinite(beacon.receivedAt) ? beacon.receivedAt : Date.now();
        const deadline = wakeAt + WAKE_WINDOW_MS;
        try {
            for (let attempt = 0; attempt < READ_ATTEMPTS; attempt++) {
                const result = await readAttempt(id, beacon);
                if (result.dps) { publishReading(id, beacon, result.dps); return; }
                reason = result.error;
                if (!result.retry || attempt + 1 === READ_ATTEMPTS || Date.now() + RETRY_BACKOFF_MS >= deadline) break;
                await new Promise((resolve) => setTimeout(resolve, RETRY_BACKOFF_MS));
                if (Date.now() >= deadline) break;
            }
            out({ kind: 'error', role: keys[id].role, id, error: 'no data (' + reason + ')' });
        } finally { delete busy[id]; }
    })().catch((e) => {
        out({ kind: 'error', role: keys[id].role, id, error: 'sensor read failed (' + safeError(e) + ')' });
    }).finally(() => { delete busy[id]; });
}

const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
sock.on('message', (m) => {
    const b = decodeBeacon(m);
    if (!b || !b.gwId || !keys[b.gwId]) return;
    if (HP_SENSOR_RETRY_ENABLED ? busy[b.gwId] : busy[b.gwId] && Date.now() - busy[b.gwId] < QUIET_MS) return;
    if (HP_SENSOR_RETRY_ENABLED) b.receivedAt = Date.now();
    read(b.gwId, b);
});
sock.on('error', (e) => {
    out({ kind: 'error', error: 'udp 6667: ' + (HP_SENSOR_RETRY_ENABLED ? safeError(e) : e.message) });
    process.exit(1);
});
sock.bind(6667);
const probing = new Set();
const pirIds = Object.keys(ALL).filter((id) => {
    const device = ALL[id];
    if (HP_SENSOR_RETRY_ENABLED && (!device || typeof device !== 'object' || Array.isArray(device))) return false;
    return keys[id] && keys[id].role === 'dev' && keys[id].ip && keys[id].version &&
        (HP_SENSOR_RETRY_ENABLED
            ? Object.values(device.dps || {}).some((dp) => dp && dp.code === 'pir_state')
            : Object.values(ALL[id].dps || {}).some((dp) => dp.code === 'pir_state'));
});
setInterval(() => {
    for (const id of pirIds) {
        if (probing.has(id) || (HP_SENSOR_RETRY_ENABLED ? busy[id] : busy[id] && Date.now() - busy[id] < QUIET_MS)) continue;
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
                releaseLock(lock, id);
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
