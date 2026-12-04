const GATE_MINUTE = 60000;
const GATE_WINDOW = 10 * GATE_MINUTE;
const GATE_OPTIONS = {
    output_source_priority: ['Solar/Utility/Battery', 'Solar/Battery/Utility', 'Solar/Utility/Battery (SUF)'],
    charger_source_priority: ['Utility first', 'Solar first', 'Solar and utility simultaneously', 'Solar only'],
    power_saving: ['Disabled', 'Enabled'],
    remote_switch: ['Off', 'On']
};
const GATE_DEFAULTS = {
    startW: 140, stopW: 100, holdMin: 10, minIntervalMin: 15,
    socMin: null, socMax: 95, target: '', waitValue: '', chargeValue: ''
};

function gateSettings(s) {
    const number = (key, min, max) => Number.isFinite(s[key]) && s[key] >= min && s[key] <= max;
    if (!s || !number('startW', 1, 20000) || !number('stopW', 0, 19999) || s.stopW >= s.startW ||
        !number('holdMin', 1, 120) || !number('minIntervalMin', 15, 120) ||
        !number('socMax', 1, 100) || (s.socMin !== null && !number('socMin', 0, s.socMax - 1)) ||
        (s.target !== '' && (typeof s.target !== 'string' || !Object.hasOwn(GATE_OPTIONS, s.target) ||
            !GATE_OPTIONS[s.target].includes(s.waitValue) ||
            !GATE_OPTIONS[s.target].includes(s.chargeValue) || s.waitValue === s.chargeValue))) return null;
    return Object.fromEntries(Object.keys(GATE_DEFAULTS).map(key =>
        [key, !s.target && (key === 'waitValue' || key === 'chargeValue') ? '' : s[key]]));
}

function pvAverage(samples, now) {
    const start = now - GATE_WINDOW;
    if (!samples.length || samples[0].at > start) return null;
    let wattMs = 0;
    for (let i = 0; i < samples.length; i++) {
        const { at, watts } = samples[i];
        const end = samples[i + 1]?.at ?? now;
        if (end - at >= GATE_MINUTE) return null;
        wattMs += watts * Math.max(0, end - Math.max(start, at));
    }
    return wattMs / GATE_WINDOW;
}

function decidePvGate(input, cfg, previous, now) {
    const nextAt = previous.lastChange === null ? null : previous.lastChange + cfg.minIntervalMin * GATE_MINUTE;
    const result = (reason, desired = null, since = null, change = null, readyAt = null) =>
        ({ reason, desired, since, change, nextAt: readyAt });
    if (input.blocked) return result(input.blocked);
    if (input.socMin === null || input.socMin >= cfg.socMax) return result('No valid SoC floor below the ceiling');
    let desired, reason, immediate = false;
    if (input.soc <= input.socMin || input.soc >= cfg.socMax) {
        desired = 'wait';
        reason = input.soc <= input.socMin ? 'SoC at or below floor' : 'SoC at or above ceiling';
        immediate = true;
    } else if (input.average === null) {
        return result('Collecting 10 minutes of continuous PV readings');
    } else if (input.average < cfg.stopW) {
        desired = 'wait';
        reason = 'PV below stop threshold';
    } else if (input.average >= cfg.startW) {
        desired = 'charge';
        reason = 'PV at or above start threshold';
    } else {
        return result('PV within hysteresis band');
    }
    if (desired === previous.state) return result(reason);
    const since = previous.desired === desired ? previous.since : now;
    const readyAt = Math.max(nextAt ?? now, immediate ? now : since + cfg.holdMin * GATE_MINUTE);
    return readyAt > now ? result(reason + '; holding', desired, since, null, readyAt)
        : result(reason, desired, since, desired);
}
