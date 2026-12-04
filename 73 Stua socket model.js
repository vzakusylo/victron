// Missing or stale temperature data holds the last relay state; it must not trigger a write.
const now = Date.now();
const dwell = 10 * 60_000;
const stale = 15 * 60_000;
const sensorName = (env.get('VICTRON_STUA_SENSOR') || 'stue').trim().toLowerCase();
const dp = Number(env.get('VICTRON_STUA_SWITCH_DP') || 1);
const validDp = Number.isInteger(dp) && dp >= 1 && dp <= 255;
const settings = context.get('settings') || { enabled: false, target: 21 };
const state = context.get('socket') || { connection: 'UNKNOWN', on: null, result: '' };
const p = msg.payload;
let command = null;
let manual;

if (state.pending && now >= state.pending.deadline) {
    state.result = 'Not confirmed: no matching socket report.';
    state.on = null;
    delete state.pending;
    if (state.connection === 'CONNECTED') command = { payload: { operation: 'GET', schema: true } };
}
if (msg.topic === 'model' && Array.isArray(p?.temperatureSensors)) {
    const matches = p.temperatureSensors.filter(s => s.key.slice(0, s.key.lastIndexOf(':')).toLowerCase() === sensorName ||
        s.name.replace(/ \/ [^/]+$/, '').toLowerCase() === sensorName);
    state.sensor = matches.length === 1 ? matches[0] : null;
} else if (msg.topic === 'stua-status') {
    const connection = ['CONNECTING', 'CONNECTED', 'DISCONNECTED', 'ERROR'].includes(p?.state) ? p.state : 'UNKNOWN';
    if (connection !== state.connection && connection === 'CONNECTED') command = { payload: { operation: 'GET', schema: true } };
    state.connection = connection;
    if (connection !== 'CONNECTED') {
        state.on = null;
        if (state.pending) state.result = 'Not confirmed: socket disconnected.';
        delete state.pending;
    }
} else if (msg.topic === 'stua-data' && state.connection === 'CONNECTED' && validDp) {
    const on = p?.data?.dps?.[dp];
    if (typeof on === 'boolean') {
        if (on !== state.on) state.changed = now;
        state.on = on;
        if (state.pending?.on === on) {
            state.result = `Socket ${on ? 'on' : 'off'} confirmed.`;
            delete state.pending;
        }
    }
} else if (msg.topic === 'stua-action') {
    switch (p) {
        case 'enable': case 'disable': settings.enabled = p === 'enable'; break;
        case 'up': case 'down': settings.target = Math.max(5, Math.min(35, settings.target + (p === 'up' ? 0.5 : -0.5))); break;
        case 'on': case 'off': manual = p === 'on'; break;
        default: node.warn('Stua socket: rejected invalid dashboard action'); return null;
    }
    context.set('settings', settings);
}

const s = state.sensor;
const fresh = s && s.online && Number.isFinite(s.value) && s.t > 0 && s.t <= now && now - s.t <= stale;
const zone = !fresh ? null : s.value < settings.target - 0.5 ? 'low' : s.value > settings.target + 0.5 ? 'high' : 'band';
if (state.override && zone && zone !== 'band') {
    if (state.override.zone && zone !== state.override.zone) delete state.override;
    else if (!state.override.zone && state.override.hadReading) delete state.override;
}
if (state.override && zone) {
    state.override.hadReading = true;
    state.override.zone = zone === 'band' ? null : zone;
}
const ready = validDp && state.connection === 'CONNECTED' && state.on !== null && !state.pending;
const rested = ready && now - state.changed >= dwell;
function send(on) {
    state.pending = { on, deadline: now + 15_000 };
    state.result = `Waiting for socket ${on ? 'on' : 'off'} confirmation.`;
    command = { payload: { operation: 'SET', dps: dp, set: on } };
}
if (manual !== undefined) {
    if (!ready) state.result = 'Command rejected: socket unavailable or busy.';
    else if (state.on !== manual && !rested) state.result = 'Command rejected: minimum on/off time.';
    else {
        state.override = { zone: zone === 'band' ? null : zone, hadReading: !!zone };
        if (state.on !== manual) send(manual);
        else state.result = `Socket is already ${manual ? 'on' : 'off'}.`;
    }
} else if (msg.topic !== 'stua-action' && settings.enabled && fresh && rested && !state.override) {
    if (zone === 'low' && !state.on) send(true);
    if (zone === 'high' && state.on) send(false);
}
const reason = !validDp ? 'Invalid socket datapoint configuration.' : !settings.enabled ? 'Automation disabled.' :
    !fresh ? 'Stue temperature unavailable or stale.' : state.pending ? 'Waiting for socket feedback.' :
    !ready ? 'Socket offline or state unknown.' : state.override ? 'Manual override until the next threshold crossing.' :
    !rested ? 'Waiting for minimum on/off time.' : 'Automation active.';
context.set('socket', state);
return [{ topic: 'stua-view', payload: { ...settings, on: state.on, connection: state.connection,
    canSwitch: rested, reason, result: state.result } }, command];
