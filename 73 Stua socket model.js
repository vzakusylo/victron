// Missing or stale temperature data holds the last relay state; it must not trigger a write.
// #include lib/stua-device-policy.js
if (stuaDeviceDisabled()) {
    const payload = { disabled: true, connection: 'DISABLED', on: null, canSwitch: false,
        enabled: false, coldEnabled: false, coldActive: false, reason: 'Socket disabled.' };
    if (JSON.stringify(context.get('disabledView')) !== JSON.stringify(payload)) context.set('disabledView', payload);
    return [{ topic: 'stua-view', payload }, null];
}

const now = Date.now();
const dwell = 10 * 60_000;
const stale = 15 * 60_000;
const sensorName = (env.get('VICTRON_STUA_SENSOR') || 'stue').trim().toLowerCase();
const dp = Number(env.get('VICTRON_STUA_SWITCH_DP') || 1);
const validDp = Number.isInteger(dp) && dp >= 1 && dp <= 255;
const settings = { enabled: false, target: 21, coldEnabled: false, coldBelow: -10, coldTarget: 22,
    ...context.get('settings') };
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
        case 'cold-enable': case 'cold-disable': settings.coldEnabled = p === 'cold-enable'; break;
        case 'cold-below-up': case 'cold-below-down':
            settings.coldBelow = Math.max(-40, Math.min(15, settings.coldBelow + (p === 'cold-below-up' ? 1 : -1))); break;
        case 'cold-target-up': case 'cold-target-down':
            settings.coldTarget = Math.max(5, Math.min(35, settings.coldTarget + (p === 'cold-target-up' ? 0.5 : -0.5))); break;
        case 'on': case 'off': manual = p === 'on'; break;
        default: node.warn('Stua socket: rejected invalid dashboard action'); return null;
    }
    context.set('settings', settings);
}

const s = state.sensor;
const fresh = s && s.online && Number.isFinite(s.value) && s.t > 0 && s.t <= now && now - s.t <= stale;
const hp = settings.coldEnabled ? flow.get('heatPump')?.hp : undefined;
const rawOutdoor = hp?.dps?.['103'];
const outdoor = typeof rawOutdoor === 'number' || (typeof rawOutdoor === 'string' && rawOutdoor.trim())
    ? Number(rawOutdoor) : NaN;
const outdoorAt = hp?.dpObservedAt?.['103'];
const outdoorFresh = hp?.state === 'CONNECTED' && Number.isFinite(outdoor) &&
    Number.isFinite(outdoorAt) && outdoorAt > 0 && outdoorAt <= now && now - outdoorAt <= stale;
state.coldActive = !!(outdoorFresh && outdoor < settings.coldBelow + (state.coldActive ? 1 : 0));
const target = state.coldActive ? settings.coldTarget : settings.target;
const gridHold = settings.coldEnabled && flow.get('gridFlexibleLoadAtRisk') === true;
const zone = !fresh ? null : s.value < target - 0.5 ? 'low' : s.value > target + 0.5 ? 'high' : 'band';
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
    else if (manual && !state.on && gridHold) state.result = 'Command rejected: grid allowance at risk.';
    else {
        state.override = { zone: zone === 'band' ? null : zone, hadReading: !!zone };
        if (state.on !== manual) send(manual);
        else state.result = `Socket is already ${manual ? 'on' : 'off'}.`;
    }
} else if (msg.topic !== 'stua-action' && settings.enabled && fresh && rested && !state.override) {
    if (zone === 'low' && !state.on && !gridHold) send(true);
    if (zone === 'high' && state.on) send(false);
}
const reason = !validDp ? 'Invalid socket datapoint configuration.' : !settings.enabled ? 'Automation disabled.' :
    !fresh ? 'Stue temperature unavailable or stale.' : state.pending ? 'Waiting for socket feedback.' :
    !ready ? 'Socket offline or state unknown.' : state.override ? 'Manual override until the next threshold crossing.' :
    !rested ? 'Waiting for minimum on/off time.' :
    gridHold && !state.on ? 'Waiting for grid allowance.' : 'Automation active.';
context.set('socket', state);
return [{ topic: 'stua-view', payload: { ...settings, on: state.on, connection: state.connection,
    canSwitch: rested, coldActive: state.coldActive, effectiveTarget: target, gridHold, reason, result: state.result } }, command];
