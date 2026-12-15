// #libs [{"var":"fs","module":"fs"}]
// #include lib/anenji/pv-charge-gate.js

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

const CFG_DIR = '/data/home/nodered/grid-control-config';
const CFG_FILE = CFG_DIR + '/anenji-pv-gate.json';
const now = Date.now();
if (msg.topic === 'anenji-connect') {
    const host = env.get('VICTRON_SOLAR_ASSISTANT_HOST');
    context.set('solarAssistantConfig', { configured: typeof host === 'string' && host.length > 0, checkedAt: now });
    const username = env.get('VICTRON_SOLAR_ASSISTANT_USER');
    const password = env.get('VICTRON_SOLAR_ASSISTANT_PASSWORD');
    if (!host || !username || !password) {
        node.warn('Anenji MQTT host or credentials missing from startup environment');
        return null;
    }
    return [null, { action: 'connect', broker: { username, password } }];
}

const state = context.get('telemetry') || {
    metrics: {}, live: {}, targets: {}, receivedAt: null, brokerStatus: null, connected: null, samples: []
};
let gate = context.get('gate');
if (!gate) {
    let cfg = GATE_DEFAULTS;
    try {
        cfg = gateSettings(JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')));
        if (!cfg) throw Error('Invalid saved settings');
    } catch (error) {
        if (error.code !== 'ENOENT') node.warn('Anenji PV gate settings: ' + error.message);
        cfg = GATE_DEFAULTS;
    }
    gate = { cfg, mode: 'Test', state: 'wait', lastChange: null, pending: null, failed: false };
    context.set('gate', gate);
}

let targetReading = false;
let refreshUi = false;
if (msg.topic === 'anenji-ui') {
    const p = msg.payload;
    if (p?.action === 'save' && gate.mode !== 'On') {
        const cfg = gateSettings(p.settings);
        if (!cfg) {
            gate.error = 'Invalid PV gate settings';
            node.warn(gate.error);
        } else {
            try {
                fs.mkdirSync(CFG_DIR, { recursive: true });
                fs.writeFileSync(CFG_FILE + '.tmp', JSON.stringify(cfg) + '\n', { mode: 0o600 });
                fs.renameSync(CFG_FILE + '.tmp', CFG_FILE);
                gate.cfg = cfg;
                gate.desired = null;
                gate.error = null;
            } catch (error) {
                gate.error = 'Could not save PV gate settings';
                node.warn(gate.error + ': ' + error.message);
            }
        }
    } else if (p?.action === 'mode' && ['Off', 'Test', 'On'].includes(p.mode)) {
        if (p.mode === 'On' && gate.mode !== 'On') {
            const cfg = gate.cfg;
            const reading = state.targets[cfg.target];
            if (p.confirmed !== true || !cfg.target || !state.connected ||
                state.brokerStatus === 'offline' || (reading !== cfg.waitValue && reading !== cfg.chargeValue)) {
                gate.error = 'On requires confirmation and a connected inverter reporting one of the saved target values';
                node.warn(gate.error);
            } else {
                gate.state = reading === cfg.chargeValue ? 'charge' : 'wait';
                gate.testChange = gate.lastChange;
                gate.lastChange = gate.lastWrite ?? null;
                gate.error = null;
            }
        } else gate.error = null;
        if (!gate.error && gate.mode !== p.mode) {
            if (gate.mode === 'On') gate.lastChange = gate.testChange ?? null;
            gate.mode = p.mode;
            gate.pending = null;
            gate.failed = false;
            gate.desired = null;
            gate.status = null;
            node.log('Anenji PV gate mode: ' + p.mode);
        }
    } else if (p?.action !== 'open') {
        gate.error = 'Unknown or unavailable PV gate control';
        node.warn(gate.error);
    }
    refreshUi = true;
} else if (msg.status?.source?.id === 'anenji-input-status') {
    state.connected = msg.status?.text === 'node-red:common.status.connected';
    if (!state.connected) {
        state.brokerStatus = null;
        state.live = {};
        state.targets = {};
        state.samples = [];
    }
} else if (msg.topic === 'solar_assistant/status') {
    if (msg.payload !== 'online' && msg.payload !== 'offline') {
        node.warn('Invalid SolarAssistant status');
        return null;
    }
    state.brokerStatus = msg.payload;
    if (msg.payload === 'offline') {
        state.live = {};
        state.targets = {};
        state.samples = [];
    }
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
    const key = source + '/' + metric;
    state.metrics[key] = { value, unit, receivedAt: now };
    state.receivedAt = now;
    if (state.connected && state.brokerStatus !== 'offline' &&
        source === 'inverter_1' && Object.hasOwn(GATE_OPTIONS, metric)) state.targets[metric] = value;
    if (!msg.retain && state.connected && state.brokerStatus !== 'offline') {
        state.live[key] = state.metrics[key];
        targetReading = key === 'inverter_1/' + gate.cfg.target;
        if (key === 'inverter_1/pv_power' && value >= 0) {
            const tail = state.samples.at(-1);
            if (tail && (now < tail.at || now - tail.at >= GATE_MINUTE)) state.samples = [];
            if (state.samples.at(-1)?.at === now) state.samples.pop();
            state.samples.push({ at: now, watts: value });
            while (state.samples.length > 1 && state.samples[1].at <= now - GATE_WINDOW) state.samples.shift();
        }
    }
}
context.set('telemetry', state);

const age = state.receivedAt === null ? Infinity : now - state.receivedAt;
const ageStatus = age >= 300000 ? 'offline' : age >= GATE_MINUTE ? 'stale' : 'online';
const status = state.connected === false || state.brokerStatus === 'offline' ? 'offline' : ageStatus;
const metric = (...keys) => keys.map(key => state.metrics[key]?.value).find(value => value !== undefined);
const live = (...keys) => keys.map(key => state.live[key]).find(m => m && now - m.receivedAt < GATE_MINUTE)?.value;
const batteryPower = metric('battery_1/power', 'total/battery_power', 'inverter_1/battery_power');
const batteryCurrent = metric('battery_1/current', 'inverter_1/battery_current');
const batteryFlow = batteryPower ?? batteryCurrent;
const batteryDirection = batteryFlow === undefined ? null
    : batteryFlow < 0 ? 'Discharging' : batteryFlow > 0 ? 'Charging' : 'Idle';
const cfg = gate.cfg;
const soc = live('battery_1/state_of_charge', 'total/battery_state_of_charge', 'inverter_1/battery_state_of_charge');
const pv = live('inverter_1/pv_power');
const target = state.targets[cfg.target];
const shutdown = metric('inverter_1/shutdown_battery_capacity');
const socMin = shutdown >= 0 && shutdown <= 100
    ? Math.max(cfg.socMin ?? shutdown + 5, shutdown) : cfg.socMin;
const average = pvAverage(state.samples, now);
const unavailable = !state.connected ? 'MQTT disconnected' : status !== 'online' ? 'SolarAssistant ' + status
    : !(pv >= 0 && soc >= 0 && soc <= 100) ? 'PV or SoC telemetry stale or invalid' : null;
const blocked = unavailable || (gate.mode === 'On' && target !== cfg.waitValue && target !== cfg.chargeValue
    ? 'Target state not reported or not recognized' : null);
const details = reason => `${reason}; PV avg ${average === null ? 'unknown' : Math.round(average) + ' W'}, ` +
    `SoC ${soc ?? 'unknown'}%, battery ${batteryPower ?? 'unknown'} W`;
const publish = p => ({ topic: 'solar_assistant/inverter_1/' + cfg.target + '/set',
    payload: p.value, qos: 0, retain: false });
let command = null;
let reason = 'Automation off';
let nextAt = null;
if (gate.mode !== 'Off') {
    if (gate.mode === 'On' && !gate.pending && !blocked) {
        gate.state = target === cfg.chargeValue ? 'charge' : 'wait';
    }
    const decision = decidePvGate({ blocked, soc, socMin, average }, cfg, gate, now);
    reason = decision.reason;
    nextAt = decision.nextAt;
    gate.desired = decision.desired;
    gate.since = decision.since;
    const logBlock = blocked || null;
    if (logBlock && logBlock !== gate.logBlock) node.log('Anenji PV gate paused: ' + details(logBlock));
    gate.logBlock = logBlock;

    if (gate.pending) {
        const p = gate.pending;
        if (targetReading && now <= p.deadline && state.metrics['inverter_1/' + cfg.target].value === p.value) {
            gate.state = p.state;
            gate.pending = null;
            gate.status = 'Confirmed ' + p.state;
            node.log('Anenji PV gate: ' + details(gate.status));
        } else if (now >= p.deadline) {
            if (!p.retried && !unavailable && (p.state === 'wait' ||
                (socMin !== null && soc > socMin && soc < cfg.socMax && average >= cfg.stopW))) {
                p.retried = true;
                p.deadline = now + 30000;
                gate.status = 'Retrying ' + p.state;
                node.log('Anenji PV gate: ' + details(gate.status));
                command = publish(p);
            } else {
                gate.pending = null;
                gate.failed = true;
                gate.status = 'Unconfirmed ' + p.state + '; disarm and inspect the inverter';
                node.warn('Anenji PV gate: ' + details(gate.status));
            }
        }
    } else if (decision.change && !gate.failed) {
        const value = decision.change === 'wait' ? cfg.waitValue : cfg.chargeValue;
        const setting = cfg.target ? `${cfg.target} = ${value}` : decision.change + ' (no target selected)';
        gate.lastChange = now;
        if (gate.mode === 'Test') {
            gate.state = decision.change;
            gate.status = 'Would set ' + setting;
        } else if (gate.mode === 'On' && cfg.target) {
            gate.lastWrite = now;
            gate.pending = { state: decision.change, value, deadline: now + 30000, retried: false };
            gate.status = 'Awaiting read-back: ' + setting;
            command = publish(gate.pending);
        }
        gate.lastLog = details(gate.status + ': ' + reason);
        node.log('Anenji PV gate: ' + gate.lastLog);
    }
    if (!nextAt && gate.lastChange !== null && now < gate.lastChange + cfg.minIntervalMin * GATE_MINUTE) {
        nextAt = gate.lastChange + cfg.minIntervalMin * GATE_MINUTE;
    }
}

const last = context.get('lastView');
if (!refreshUi && last && now - last.sentAt < 2000) return command ? [null, command] : null;
const payload = { status, receivedAt: state.receivedAt, metrics: { ...state.metrics }, batteryDirection,
    gate: { mode: gate.mode, state: gate.state, reason, average: average === null ? null : Math.round(average),
        nextAt, socMin, settings: cfg, options: GATE_OPTIONS, status: gate.status, error: gate.error, lastLog: gate.lastLog } };
const signature = JSON.stringify(payload);
if (!refreshUi && last && last.signature === signature) return command ? [null, command] : null;
context.set('lastView', { sentAt: now, signature, payload });
return [{ payload }, command];
