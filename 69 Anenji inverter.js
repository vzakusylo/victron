const units = {
    inverter_1: {
        pv_power: 'W', pv_voltage: 'V', pv_current: 'A',
        battery_voltage: 'V', battery_current: 'A', battery_power: 'W',
        battery_state_of_charge: '%', grid_power: 'W', grid_voltage: 'V',
        grid_frequency: 'Hz', load_power: 'W', load_percentage: '%',
        ac_output_voltage: 'V', ac_output_frequency: 'Hz',
        temperature: '°C', device_mode: '', shutdown_battery_capacity: '%',
        output_source_priority: '', charger_source_priority: '', remote_switch: '', power_saving: ''
    },
    battery_1: { voltage: 'V', current: 'A', power: 'W', state_of_charge: '%', capacity: 'kWh' },
    total: {
        pv_energy: 'kWh', load_energy: 'kWh', grid_energy_in: 'kWh',
        grid_energy_out: 'kWh', battery_energy_in: 'kWh', battery_energy_out: 'kWh',
        battery_state_of_charge: '%', battery_power: 'W'
    }
};

const now = Date.now();
if (msg.topic === 'anenji-connect') {
    const username = env.get('VICTRON_SOLAR_ASSISTANT_USER');
    const password = env.get('VICTRON_SOLAR_ASSISTANT_PASSWORD');
    if (!env.get('VICTRON_SOLAR_ASSISTANT_HOST') || !username || !password) {
        node.warn('Anenji MQTT host or credentials missing from startup environment');
        return null;
    }
    return [null, { action: 'connect', broker: { username, password } }];
}

const state = context.get('telemetry') || {
    metrics: {}, receivedAt: null, brokerStatus: null, connected: null
};
if (msg.status?.source?.id === 'anenji-input-status') {
    state.connected = msg.status.text === 'node-red:common.status.connected';
    if (!state.connected) state.brokerStatus = null;
} else if (msg.topic === 'solar_assistant/status') {
    if (msg.payload !== 'online' && msg.payload !== 'offline') {
        node.warn('Invalid SolarAssistant status');
        return null;
    }
    state.brokerStatus = msg.payload;
} else if (msg.topic !== 'anenji-refresh') {
    const match = /^solar_assistant\/(inverter_1|battery_1|total)\/([a-z0-9_]+)\/state$/.exec(msg.topic || '');
    if (!match || !Object.hasOwn(units[match[1]], match[2])) return null;
    const [, source, metric] = match;
    const unit = units[source][metric];
    if (typeof msg.payload !== 'string' && typeof msg.payload !== 'number') {
        node.warn('Invalid Anenji telemetry for ' + source + '/' + metric);
        return null;
    }
    const text = String(msg.payload).trim();
    const value = unit ? Number(text) : text;
    if (!text || (unit && (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || !Number.isFinite(value)))) {
        node.warn('Invalid Anenji telemetry for ' + source + '/' + metric);
        return null;
    }
    state.metrics[source + '/' + metric] = { value, unit, receivedAt: now };
    state.receivedAt = now;
}
context.set('telemetry', state);

const last = context.get('lastView');
if (last && now - last.sentAt < 2000) return null;
const age = state.receivedAt === null ? Infinity : now - state.receivedAt;
const ageStatus = age >= 300000 ? 'offline' : age >= 60000 ? 'stale' : 'online';
const status = state.connected === false || state.brokerStatus === 'offline' ? 'offline' : ageStatus;
const metrics = state.metrics;
const batteryFlow = metrics['battery_1/power']?.value ?? metrics['total/battery_power']?.value ??
    metrics['inverter_1/battery_power']?.value ?? metrics['battery_1/current']?.value ??
    metrics['inverter_1/battery_current']?.value;
const batteryDirection = batteryFlow === undefined ? null
    : batteryFlow < 0 ? 'Discharging' : batteryFlow > 0 ? 'Charging' : 'Idle';
const payload = { status, receivedAt: state.receivedAt, metrics: { ...metrics }, batteryDirection };
const signature = JSON.stringify(payload);
if (last && last.signature === signature) return null;
context.set('lastView', { sentAt: now, signature, payload });
return [{ payload }, null];
