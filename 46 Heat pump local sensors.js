// ==========================

// LOGIC SUMMARY / CHANGE NOTES
// ==========================
// Sync rule:
// - `46 Heat pump local sensors.js` and the embedded `func` for "Heat pump local sensors"
//   in `flows.json` must always stay synchronized.
// Purpose:
// - Reads the two Tuya Wi-Fi temperature sensors on battery ("Accumulator tank temp",
//   "Exchange plate") from the local network instead of the Tuya cloud (d#134). They sleep and
//   wake on a change of 0.3 °C or on their periodic report; on wake they send a UDP beacon.
//   `tools/tuya-local-sensors.js` (exec node, spawn mode) listens for the beacons, connects at
//   once and prints one JSON line per reading. This node passes the readings to "Heat pump
//   state" (34) as roles `acc` / `plate`, like the cloud node (44) did.
// Input:
// - msg.topic 'local' from the inject (every 10 min, once at start) -> output 2 starts the tool
//   (it runs 630 s, so two instances overlap for 30 s and no wake is missed)
// - exec stdout chunks (spawn mode: a chunk may hold several or half a line)
// Output (2):
// - output 1 -> "Heat pump state" (34): { topic: role, payload: { data: { dps: { temp, hum, bat },
//               t: reading time }, deviceId, deviceName, source: 'local' } }
// - output 2 -> exec node "Read local battery sensors"
// State:
// - flow.localSensors = { acc: t, plate: t } (time of the last local reading) — 44 calls the cloud
//   only for a sensor without a local reading for CLOUD_FALLBACK_H (44).
// - context.buf = unfinished stdout line, context.lastT = { role: t } (cached repeats skipped)
// Change notes:
// 1. Initial version (d#135).
// 2. d#137: own node ids hpls-* (d#135 had taken the ids of the Automation log nodes by mistake).
// 3. d#138: DPs missing in a wake (null) are not sent, so 34 keeps their last value.
// 4. d#210: a JSON null line no longer drops the rest of the chunk (TGX7-LOCAL-NULL).
// 5. Copy the buffered tail so it cannot retain the whole stdout chunk.
// 6. Bound transient connection retries to the wake window and isolate per-sensor warning recovery.
// 7. d#334: validate temperature/PIR reports, recover crashed takeover gates, and clean up sockets.
// 8. d#336: reject cached heat-pump temperatures inconsistent with their original raw DP.
// ==========================

// #include lib/feature-flags.js

const SENSORS = {
    bfe0dd97b76a98f454a8bt: { role: 'acc', name: 'Accumulator tank temp' },
    bfe949ce996182ffb9b1zl: { role: 'plate', name: 'Exchange plate' }
};
const MOTION_ID = 'bfaf117b85c74f0e4cyniz';
const HP_SENSOR_RETRY_ENABLED = featureEnabled('hp-local-sensor-retry');
const WARNING_MS = 30 * 60 * 1000;
const warningKey = (id, role) => id ? 'device:' + id : role ? 'role:' + role : 'generic';
function clearWarning(id, role) {
    const warnings = context.get('warningAt') || {};
    delete warnings[warningKey(id, role)];
    if (role === 'acc' || role === 'plate') delete warnings[warningKey('', role)];
    context.set('warningAt', warnings);
}
function rawTemperature(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw / 10 : null;
    if (typeof raw !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim())) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value / 10 : null;
}
function rawTemperatureFromDps(dps) {
    if (!dps || typeof dps !== 'object' || Array.isArray(dps) || !Object.hasOwn(dps, '1')) return null;
    return rawTemperature(dps['1']);
}

if (msg.topic === 'local' && (msg.payload === undefined || msg.payload === '' || typeof msg.payload === 'number' || msg.payload === 'tick')) {
    return [null, { topic: 'local', payload: HP_SENSOR_RETRY_ENABLED ? '--hp-local-sensor-retry' : '' }];
}

const text = (context.get('buf') || '') + (Buffer.isBuffer(msg.payload) ? msg.payload.toString('utf8') : String(msg.payload || ''));
const lines = text.split('\n');
const tail = lines.pop().slice(-4000);
context.set('buf', tail ? Buffer.from(tail, 'utf16le').toString('utf16le') : '');
const lastT = context.get('lastT') || {};
const local = flow.get('localSensors') || {};
const out = [];
for (const ln of lines) {
    let j;
    try { j = JSON.parse(ln); } catch (e) { continue; }
    if (j === null) continue;
    if (j.kind === 'error') {
        if (!HP_SENSOR_RETRY_ENABLED) {
            const last = context.get('lastErr') || 0;
            if (Date.now() - last > 30 * 60 * 1000) {
                node.warn('Heat pump local sensors: ' + (j.role ? j.role + ': ' : '') + j.error);
                context.set('lastErr', Date.now());
            }
            continue;
        }
        const warnings = context.get('warningAt') || {};
        const key = warningKey(j.id, j.role);
        const last = warnings[key] || 0;
        const error = typeof j.error === 'string' && j.error.trim() ? j.error.trim() : 'sensor read failed';
        if (Date.now() - last > WARNING_MS) {
            node.warn('Heat pump local sensors: ' + (j.role ? j.role + ': ' : '') + error);
            warnings[key] = Date.now();
            context.set('warningAt', warnings);
        }
        continue;
    }
    if (j.kind !== 'reading' || !Number.isFinite(j.t)) continue;
    if (j.id === MOTION_ID) {
        const value = j.reportedDps && j.reportedDps['101'];
        // Cached/merged DPs can contain an old 'pir' after a battery-only report.
        if (j.cached || value === undefined) continue;
        if (!['pir', 'none'].includes(value)) { node.warn('Motion sensor reported an unsupported PIR state'); continue; }
        const previous = flow.get('bathroomMotion') || {};
        if (j.t <= (previous.t || 0)) continue;
        if (j.t > Date.now() + 5000) { node.warn('Motion sensor reading is in the future'); continue; }
        if (HP_SENSOR_RETRY_ENABLED && !j.cached) clearWarning(j.id, 'dev');
        flow.set('bathroomMotion', { id: j.id, t: j.t, seen: Date.now(), value, source: 'local',
            lastMotionAt: value === 'pir' ? j.t : previous.lastMotionAt || 0 });
        continue;
    }
    if (HP_SENSOR_RETRY_ENABLED && j.role === 'dev' && j.id) {
        if (j.cached) continue;
        const reported = j.reportedDps;
        const validPir = j.pirDp && reported && ['pir', 'none'].includes(reported[j.pirDp]);
        const validReport = reported && typeof reported === 'object' && !Array.isArray(reported) &&
            Object.values(reported).some((value) => typeof value === 'string' ? value.trim() !== '' :
                typeof value === 'number' ? Number.isFinite(value) : typeof value === 'boolean');
        if (j.pirDp ? validPir : validReport) clearWarning(j.id, 'dev');
        continue;
    }
    if (!SENSORS[j.id]) continue;
    const s = SENSORS[j.id];
    if (HP_SENSOR_RETRY_ENABLED && j.cached) {
        const decoded = rawTemperatureFromDps(j.dps);
        if (decoded === null || decoded === undefined || typeof j.temp !== 'number' || !Number.isFinite(j.temp) || j.temp !== decoded) {
            node.warn('Heat pump local sensors: cached temperature does not match raw DP');
            continue;
        }
    }
    if (HP_SENSOR_RETRY_ENABLED && !j.cached) {
        const hasTemperature = j.temp !== null && j.temp !== undefined;
        const reported = j.reportedDps;
        const hasRawTemperature = reported && typeof reported === 'object' && !Array.isArray(reported) &&
            Object.hasOwn(reported, '1');
        if (hasTemperature || hasRawTemperature) {
            const decoded = rawTemperatureFromDps(reported);
            if (!hasRawTemperature || decoded === null || decoded === undefined ||
                hasTemperature && (typeof j.temp !== 'number' || !Number.isFinite(j.temp) || j.temp !== decoded)) {
                node.warn('Heat pump local sensors: live temperature does not match raw DP');
                continue;
            }
        }
    }
    if (HP_SENSOR_RETRY_ENABLED && j.temp !== null && j.temp !== undefined &&
        (typeof j.temp !== 'number' || !Number.isFinite(j.temp))) continue;
    if (lastT[s.role] && j.t <= lastT[s.role]) continue;
    if (!HP_SENSOR_RETRY_ENABLED || Number.isFinite(j.temp)) {
        lastT[s.role] = j.t;
        local[s.role] = j.t;
    }
    if (HP_SENSOR_RETRY_ENABLED && !j.cached && Number.isFinite(j.temp)) clearWarning(j.id, s.role);
    // a wake does not always push every DP (battery_state often missing): keep the last value then
    const dps = {};
    if (j.temp !== null && j.temp !== undefined) dps.temp = j.temp;
    if (j.hum !== null && j.hum !== undefined) dps.hum = j.hum;
    if (j.bat !== null && j.bat !== undefined) dps.bat = j.bat;
    out.push({ topic: s.role, payload: { data: { dps, t: j.t }, deviceId: j.id, deviceName: s.name, source: 'local' } });
}
context.set('lastT', lastT);
flow.set('localSensors', local);
if (!out.length) return null;
const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 60 ? m + ' min' : (m / 60).toFixed(1) + ' h'; };
node.status({ fill: 'green', shape: 'dot', text: Object.keys(lastT).map((r) => r + ' ' + ago(lastT[r]) + ' ago').join(' · ') });
return [out, null];
