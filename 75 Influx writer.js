const now = Date.now();
const type = msg.topic;
const temperatureMaxAge = { air: 900_000, outdoor: 180_000, boiler: 180_000 };
const electricalKeys = {
    'Influx grid power': 'grid_w',
    'Influx battery SOC': 'battery_soc',
    'Influx battery power': 'battery_w'
};

if (type === 'influx-result') {
    const pending = context.get('pending');
    if (pending === undefined || msg.influxRequest !== pending) return null;
    context.set('pending', undefined);
    const code = msg.statusCode;
    const ok = code === 204;
    if (!ok) context.set('nextWrite', now + 60_000);
    node.status({ fill: ok ? 'green' : 'red', shape: 'dot',
        text: Number.isInteger(code) ? `HTTP ${code}` : 'transport error' });
    return null;
}

if (type !== 'influx-tick') {
    const samples = context.get('samples') || {};
    if (Object.hasOwn(electricalKeys, type)) {
        samples[electricalKeys[type]] = { at: now, value: msg.payload };
    } else if (type === 'influx-grid-summary') {
        const summary = msg.payload;
        const at = summary?.reportedAt;
        samples.ess_setpoint_w = { at, value: summary?.targets?.[1] };
        samples.used_wh = { at, value: summary?.hourBudget?.usedWh };
        samples.allowance_wh = { at, value: summary?.hourBudget?.allowanceWh };
    } else if (type === 'influx-temperatures') {
        for (const { key, at, sensor, value } of msg.payload) {
            if (Object.hasOwn(temperatureMaxAge, key)) samples[key] = { at, sensor, value };
        }
    } else {
        return null;
    }
    context.set('samples', samples);
    return null;
}

const origin = env.get('VICTRON_INFLUX_URL')?.trim();
const org = env.get('VICTRON_INFLUX_ORG')?.trim();
const bucket = env.get('VICTRON_INFLUX_BUCKET')?.trim();
const token = env.get('VICTRON_INFLUX_TOKEN')?.trim();
if (!origin || !org || !bucket || !token) {
    node.status({ fill: 'grey', shape: 'ring', text: 'not configured' });
    return null;
}
if (!/^https?:\/\/(?:[a-z\d.-]+|\[[a-f\d:]+\])(?::\d+)?\/?$/i.test(origin) || /[\r\n]/.test(token)) {
    node.status({ fill: 'red', shape: 'ring', text: 'invalid Influx configuration' });
    return null;
}
const pending = context.get('pending');
if (pending !== undefined) {
    if (now - pending > 15_000) {
        context.set('pending', undefined);
        context.set('nextWrite', now + 60_000);
        node.status({ fill: 'red', shape: 'dot', text: 'no response' });
    }
    return null;
}
if (now < (context.get('nextWrite') ?? 0)) return null;

const samples = context.get('samples') || {};
const timestamp = Math.floor(now / 1000);
const fresh = (sample, age) => Number.isFinite(sample?.value) && Number.isFinite(sample.at) &&
    sample.at > 0 && sample.at <= now && now - sample.at <= age;
const escapeTag = s => s.replace(/[\\ ,=]/g, '\\$&');
const lines = [];

for (const [key, maxAge] of Object.entries(temperatureMaxAge)) {
    const sample = samples[key];
    if (fresh(sample, maxAge) && typeof sample.sensor === 'string' && sample.sensor && !/[\r\n]/.test(sample.sensor)) {
        lines.push(`gx_temperature,sensor=${escapeTag(sample.sensor)} celsius=${sample.value} ${timestamp}`);
    }
}
function addFields(measurement, keys) {
    const fields = keys.filter(key => fresh(samples[key], 30_000)).map(key => `${key}=${samples[key].value}`);
    if (fields.length) lines.push(`${measurement} ${fields.join(',')} ${timestamp}`);
}
addFields('gx_electrical', ['grid_w', 'battery_soc', 'battery_w', 'ess_setpoint_w']);
addFields('gx_hour_budget', ['used_wh', 'allowance_wh']);
if (!lines.length) return null;

context.set('pending', now);
context.set('nextWrite', now + 10_000);
return {
    topic: 'influx-result',
    influxRequest: now,
    url: `${origin.replace(/\/$/, '')}/api/v2/write?org=${encodeURIComponent(org)}&bucket=${encodeURIComponent(bucket)}&precision=s`,
    headers: { Authorization: `Token ${token}`, 'Content-Type': 'text/plain; charset=utf-8' },
    requestTimeout: 5000,
    followRedirects: false,
    payload: lines.join('\n')
};
