const units = {
    inverter_1: {
        pv_power: 'W', pv_voltage_1: 'V', pv_current_1: 'A',
        battery_voltage: 'V', battery_current: 'A', battery_power: 'W',
        battery_state_of_charge: '%', grid_power: 'W', grid_voltage: 'V',
        grid_frequency: 'Hz', load_power: 'W', load_percentage: '%',
        ac_output_voltage: 'V', ac_output_frequency: 'Hz',
        temperature: '°C', device_mode: ''
    },
    battery_1: { voltage: 'V', current: 'A', power: 'W', state_of_charge: '%' },
    total: {
        pv_energy: 'kWh', load_energy: 'kWh', grid_energy_in: 'kWh',
        grid_energy_out: 'kWh', battery_energy_in: 'kWh', battery_energy_out: 'kWh',
        battery_state_of_charge: '%'
    }
};

const now = Date.now();
const state = flow.get('anenjiTelemetry') || { metrics: {}, receivedAt: null };
if (msg.topic !== 'anenji-refresh') {
    const match = /^solar_assistant\/(inverter_1|battery_1|total)\/([a-z0-9_]+)\/state$/.exec(msg.topic);
    if (!match || !Object.hasOwn(units[match[1]], match[2])) return null;
    const [, source, metric] = match;
    const unit = units[source][metric];
    if (typeof msg.payload !== 'string' && typeof msg.payload !== 'number') return null;
    const text = String(msg.payload).trim();
    const value = unit ? Number(text) : text;
    if (!text || (unit && (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(value)))) {
        node.warn('Invalid Anenji telemetry for ' + source + '/' + metric);
        return null;
    }
    state.metrics[source + '/' + metric] = { value, unit, receivedAt: now };
    state.receivedAt = now;
    flow.set('anenjiTelemetry', state);
}

const last = context.get('lastView');
if (last && now - last.sentAt < 2000) return null;
const age = state.receivedAt === null ? Infinity : now - state.receivedAt;
const status = age >= 300000 ? 'offline' : age >= 60000 ? 'stale' : 'online';
const payload = { status, receivedAt: state.receivedAt, metrics: { ...state.metrics } };
const signature = JSON.stringify(payload);
if (last && last.signature === signature) return null;
context.set('lastView', { sentAt: now, signature, payload });
return { payload };
