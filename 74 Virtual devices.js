const now = Date.now();
const hp = flow.get('heatPump')?.hp;
const room = msg.payload?.rooms?.find(r => r.key === 'air-monitor:Temperature');
const last = context.get('published') || {};

function publish({ key, value, at }, maxAge) {
    if (!Number.isFinite(value) || !Number.isFinite(at) || at <= 0 ||
        at > now || now - at > maxAge || now - last[key] < 10_000) return null;
    last[key] = now;
    return { payload: { Temperature: value } };
}

function heatPumpTemperature(key, sensor, dp) {
    const raw = hp?.dps?.[dp];
    const value = hp?.state !== 'CONNECTED' ? null : typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    return { key, sensor, value, at: hp?.dpObservedAt?.[dp] };
}

const air = { key: 'air', sensor: 'Air monitor', value: room?.value, at: room?.t };
const outdoor = heatPumpTemperature('outdoor', 'Outdoor', '103');
const boiler = heatPumpTemperature('boiler', 'Boiler', '108');
const result = [
    publish(air, 15 * 60_000),
    publish(outdoor, 180_000),
    publish(boiler, 180_000),
    { topic: 'influx-temperatures', payload: [air, outdoor, boiler] }
];
context.set('published', last);
return result;
