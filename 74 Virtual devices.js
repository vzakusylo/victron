const now = Date.now();
const hp = flow.get('heatPump')?.hp;
const room = msg.payload?.rooms?.find(r => r.key === 'air-monitor:Temperature');
const last = context.get('published') || {};

function publish(key, value, at, maxAge) {
    if (!Number.isFinite(value) || !Number.isFinite(at) || at <= 0 ||
        at > now || now - at > maxAge || now - last[key] < 10_000) return null;
    last[key] = now;
    return { payload: { Temperature: value } };
}

function heatPumpTemperature(key, dp) {
    if (hp?.state !== 'CONNECTED') return null;
    const raw = hp.dps?.[dp];
    const value = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
    return publish(key, value, hp.dpObservedAt?.[dp], 180_000);
}

const result = [
    publish('air', room?.value, room?.t, 15 * 60_000),
    heatPumpTemperature('outdoor', '103'),
    heatPumpTemperature('boiler', '108')
];
context.set('published', last);
return result;
