const now = Date.now();
const windowMs = 30 * 60_000;
const staleMs = 15 * 60_000;
const p = msg.payload;
const order = (env.get('VICTRON_ROOM_ORDER') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const configuredDps = env.get('VICTRON_VOKSEN_SWITCH_DPS') || '1,2,3,4';
const dps = configuredDps.split(',').map(s => Number(s.trim()));
const validDps = dps.length === 4 && new Set(dps).size === 4 &&
    dps.every(dp => Number.isSafeInteger(dp) && dp > 0 && dp <= 255);
const heater = context.get('heater') || { connection: 'UNKNOWN', states: [null, null, null, null], result: '' };
let rooms = context.get('rooms') || [];
let command = null;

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
        if (pending && now < pending.deadline && data[dps[pending.index]] === pending.on) {
            heater.result = `Switch ${pending.index + 1} ${pending.on ? 'on' : 'off'} confirmed.`;
            delete heater.pending;
        }
    }
}

if (heater.pending && now >= heater.pending.deadline) {
    heater.result = 'Not confirmed: no matching heater report.';
    delete heater.pending;
}
if (msg.topic === 'rooms-set') {
    if (!p || typeof p !== 'object' || Object.keys(p).length !== 2 ||
        !Number.isInteger(p.switch) || p.switch < 1 || p.switch > 4 || typeof p.on !== 'boolean') {
        node.warn('Rooms: rejected invalid heater command');
        return null;
    }
    const index = p.switch - 1;
    if (!validDps || heater.connection !== 'CONNECTED' || heater.states[index] === null) {
        heater.result = 'Command rejected: switch unavailable.';
    } else if (!heater.pending && heater.states[index] === p.on) {
        heater.result = `Switch ${p.switch} is already ${p.on ? 'on' : 'off'}.`;
    } else if (!heater.pending) {
        heater.pending = { index, on: p.on, deadline: now + 15_000 };
        heater.result = `Waiting for switch ${p.switch} confirmation.`;
        command = { payload: { operation: 'SET', dps: dps[index], set: p.on } };
    }
}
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
        busy: !!heater.pending, result: validDps ? heater.result : 'Invalid heater switch configuration.' }
} };
return [view, command];
