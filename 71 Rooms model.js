const now = Date.now();
const windowMs = 30 * 60_000;
const staleMs = 15 * 60_000;
const p = msg.payload;
const order = (env.get('VICTRON_ROOM_ORDER') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const configuredDps = env.get('VICTRON_VOKSEN_SWITCH_DPS') || '1,2,3,4';
const dps = configuredDps.split(',').map(s => Number(s.trim()));
const validDps = dps.length === 4 && new Set(dps).size === 4 &&
    dps.every(dp => Number.isSafeInteger(dp) && dp > 0 && dp <= 255);
const heater = Object.assign({ connection: 'UNKNOWN', states: [null, null, null, null], result: '', mode: null,
    lastConfirmedChange: null, anchorNeeded: true, autoPauseUntil: 0, handoff: null, pending: null,
    switch4Warned: false }, context.get('heater') || {});
if (!Array.isArray(heater.states) || heater.states.length !== 4) heater.states = [null, null, null, null];
if (heater.anchorNeeded === undefined) {
    heater.anchorNeeded = true;
    heater.mode = null;
    heater.lastConfirmedChange = null;
}
let rooms = context.get('rooms') || [];
let command = null;

const statesKnown = () => heater.states.slice(0, 3).every(state => typeof state === 'boolean');
const activeMode = () => {
    const active = heater.states.slice(0, 3).flatMap((state, index) => state ? [index + 1] : []);
    return active.length === 1 ? active[0] : null;
};
const handoffObserved = handoff => statesKnown() && heater.states.slice(0, 3).every((state, index) =>
    handoff.make ? (index === handoff.target ? state === true : state === false)
        : index === handoff.target || state === false);
const selectMode = (t, mode) => {
    if (mode === 3) return t <= -8 ? 3 : t <= 1 ? 2 : 1;
    if (mode === 2) return t <= -9 ? 3 : t <= 1 ? 2 : 1;
    if (mode === 1) return t <= -9 ? 3 : t <= 0 ? 2 : 1;
    return t <= -9 ? 3 : t <= 0 ? 2 : 1;
};
const outdoor = flow.get('dhwView');
const outdoorFresh = outdoor && Number.isFinite(outdoor.at) && outdoor.at > 0 &&
    now >= outdoor.at && now - outdoor.at <= 5 * 60_000 && Number.isFinite(outdoor.outAvg) && outdoor.outHeld === false;

function sendSwitch(index, on) {
    if (index < 0 || index > 2 || !validDps || heater.connection !== 'CONNECTED' || !statesKnown() ||
        heater.pending || !outdoorFresh) return false;
    heater.pending = { index, on, deadline: now + 15_000 };
    heater.result = `Waiting for switch ${index + 1} ${on ? 'on' : 'off'} confirmation.`;
    command = { payload: { operation: 'SET', dps: dps[index], set: on } };
    return true;
}

function progressHeater() {
    if (!outdoorFresh || !validDps || heater.connection !== 'CONNECTED' || !statesKnown() ||
        heater.anchorNeeded || heater.pending) return;
    if (heater.handoff) {
        const handoff = heater.handoff;
        if (handoff.reason === 'auto' && handoff.make && handoff.target !== null) {
            handoff.target = selectMode(outdoor.outAvg, heater.mode) - 1;
        }
        const offIndex = heater.states.slice(0, 3).findIndex((state, index) => state && index !== handoff.target);
        if (offIndex >= 0) { sendSwitch(offIndex, false); return; }
        if (handoff.make && handoff.target !== null && heater.states[handoff.target] !== true) {
            sendSwitch(handoff.target, true);
            return;
        }
        finalizeHandoff();
        return;
    }
    if (now < heater.autoPauseUntil || heater.lastConfirmedChange === null ||
        now - heater.lastConfirmedChange < 10 * 60_000) return;
    const target = selectMode(outdoor.outAvg, heater.mode) - 1;
    if (heater.states[target] === true && heater.states.slice(0, 3).every((state, index) => index === target || state === false)) {
        heater.mode = target + 1;
        return;
    }
    heater.handoff = { target, make: true, reason: 'auto' };
    progressHeater();
}

function finalizeHandoff() {
    const handoff = heater.handoff;
    if (!handoff) return;
    heater.mode = handoff.make ? (handoff.target === null ? null : handoff.target + 1) : activeMode();
    heater.lastConfirmedChange = now;
    if (handoff.reason === 'manual') heater.autoPauseUntil = now + 2 * 60 * 60_000;
    heater.result = handoff.reason === 'manual' ? 'Manual switch change confirmed; automatic rule paused for 2 hours.'
        : `Switch ${heater.mode} mode confirmed.`;
    heater.handoff = null;
}

if (msg.topic === 'model' && Array.isArray(p?.temperatureSensors)) {
    const previous = new Map(rooms.map(room => [room.key, room]));
    const devices = new Map((p.devices || []).map(d => [d.id, d]));
    const sensors = new Map(p.temperatureSensors.map(sensor => [sensor.key, sensor]));
    rooms = [];
    for (const s of sensors.values()) {
        const id = s.key.slice(0, s.key.lastIndexOf(':'));
        const device = id === 'air-monitor' ? p.devices?.find(d => d.group === 'air') : devices.get(id);
        if (device?.group === 'smartlife-off' && !Number.isFinite(s.value)) continue;
        const name = device?.name || s.name.replace(/ \/ [^/]+$/, '');
        const humidity = device?.values?.find(v => v.k === 'Humidity')?.v;
        const t = Number.isFinite(s.t) && s.t > 0 && s.t <= now ? s.t : 0;
        const samples = (previous.get(s.key)?.samples || []).filter(sample => sample.t >= now - windowMs);
        if (t >= now - windowMs && Number.isFinite(s.value) && (!samples.length || t > samples.at(-1).t)) {
            samples.push({ t, value: s.value });
        }
        rooms.push({ key: s.key, name, label: s.name, id, t, value: s.value,
            humidity: /^\d+(?:\.\d+)?\s*%$/.test(humidity) ? humidity : null, samples });
    }
    const rank = room => {
        const index = order.findIndex(entry => entry === room.id.toLowerCase() || entry === room.name.toLowerCase());
        return index === -1 ? order.length : index;
    };
    rooms.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
    context.set('rooms', rooms);
} else if (msg.topic === 'rooms-status') {
    heater.connection = ['CONNECTING', 'CONNECTED', 'DISCONNECTED', 'ERROR'].includes(p?.state) ? p.state : 'UNKNOWN';
    if (heater.connection !== 'CONNECTED') {
        heater.states.fill(null);
        heater.anchorNeeded = true;
        heater.mode = null;
        heater.lastConfirmedChange = null;
        heater.handoff = null;
        if (heater.pending) {
            heater.result = 'Not confirmed: heater disconnected.';
            delete heater.pending;
        }
    } else {
        command = { payload: { operation: 'GET', schema: true } };
    }
} else if (msg.topic === 'rooms-data' && heater.connection === 'CONNECTED' && validDps) {
    const data = p?.data?.dps;
    if (data && typeof data === 'object') {
        dps.forEach((dp, i) => {
            if (Object.hasOwn(data, dp)) heater.states[i] = typeof data[dp] === 'boolean' ? data[dp] : null;
        });
        const pending = heater.pending;
        if (pending && now <= pending.deadline && data[dps[pending.index]] === pending.on) {
            heater.result = `Switch ${pending.index + 1} ${pending.on ? 'on' : 'off'} confirmed.`;
            delete heater.pending;
        }
        const handoff = heater.handoff;
        if (!heater.pending && handoff && handoffObserved(handoff)) finalizeHandoff();
        if (heater.states[3] === true && !heater.switch4Warned) {
            node.warn('Rooms: Switch 4 is reported on; it is never commanded.');
            heater.switch4Warned = true;
        }
        if (heater.anchorNeeded && statesKnown()) {
            heater.mode = activeMode();
            heater.lastConfirmedChange = now;
            heater.anchorNeeded = false;
        }
    }
}

if (heater.pending && now >= heater.pending.deadline) {
    heater.result = 'Not confirmed: no matching heater report.';
    delete heater.pending;
    heater.states.fill(null);
    heater.anchorNeeded = true;
    heater.mode = null;
    heater.lastConfirmedChange = null;
    heater.handoff = null;
    if (heater.connection === 'CONNECTED') command = { payload: { operation: 'GET', schema: true } };
}
if (msg.topic === 'rooms-set') {
    if (!p || typeof p !== 'object' || Object.keys(p).length !== 2 ||
        !Number.isInteger(p.switch) || p.switch < 1 || p.switch > 4 || typeof p.on !== 'boolean') {
        node.warn('Rooms: rejected invalid heater command');
        return null;
    }
    const index = p.switch - 1;
    if (index === 3) {
        node.warn('Rooms: rejected Switch 4 command; Switch 4 is never commanded.');
        heater.result = 'Command rejected: Switch 4 is never commanded.';
    } else if (!validDps || heater.connection !== 'CONNECTED' || !statesKnown()) {
        heater.result = 'Command rejected: switch unavailable.';
    } else if (heater.pending || heater.handoff) {
        heater.result = 'Command rejected: heater is busy.';
    } else if (heater.states[index] === p.on && (p.on === false ||
        heater.states.slice(0, 3).every((state, i) => i === index || state === false))) {
        heater.result = `Switch ${p.switch} is already ${p.on ? 'on' : 'off'}.`;
    } else if (heater.lastConfirmedChange !== null && now - heater.lastConfirmedChange < 10 * 60_000) {
        heater.result = 'Command rejected: 10-minute heater dwell is active.';
    } else if (p.on) {
        heater.handoff = { target: index, make: true, reason: 'manual' };
        heater.result = `Waiting for manual switch ${p.switch} change.`;
    } else {
        const keep = heater.states.slice(0, 3).findIndex((state, i) => state && i !== index);
        heater.handoff = { target: keep < 0 ? null : keep, make: false, reason: 'manual' };
        heater.result = `Waiting for manual switch ${p.switch} change.`;
    }
}
progressHeater();
context.set('heater', heater);
const view = { payload: {
    rooms: rooms.map(({ samples, ...room }) => {
        const age = room.t ? now - room.t : null;
        const recent = samples.filter(sample => sample.t >= now - windowMs);
        const stale = age === null || age > staleMs;
        return { ...room, age, stale, trend: stale || recent.length < 2 ? null :
            Math.sign(recent.at(-1).value - recent[0].value) };
    }),
    heater: { connection: heater.connection, states: validDps ? heater.states.slice() : [null, null, null, null],
        busy: !!(heater.pending || heater.handoff), result: validDps ? heater.result : 'Invalid heater switch configuration.' }
} };
return [view, command];
