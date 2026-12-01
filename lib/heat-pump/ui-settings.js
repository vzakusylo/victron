//! lib/heat-pump/ui-settings.js: dashboard settings validation and log text.
//! Included into "40 Heat pump automations.js" by `// #include`.
function warmUpCommand(p, at) {
    if (typeof p.on !== 'boolean') return { warning: 'Heat pump automations: bad warm-up value' };
    if (!p.on) return { value: null, text: 'warm-up cancelled: following your heating curve again' };
    const deltaC = p.deltaC === undefined ? WARM_DEFAULTS.deltaC : Number(p.deltaC);
    const hours = p.hours === undefined ? WARM_DEFAULTS.hours : Number(p.hours);
    if (!Number.isFinite(deltaC) || deltaC < WARM_LIMITS.deltaC[0] || deltaC > WARM_LIMITS.deltaC[1]
        || !Number.isFinite(hours) || hours < WARM_LIMITS.hours[0] || hours > WARM_LIMITS.hours[1]) {
        return { warning: 'Heat pump automations: warm-up out of range' };
    }
    const value = { at, until: at + Math.round(hours * 3600 * 1000), deltaC: Math.round(deltaC * 2) / 2 };
    return { value, text: 'warm-up requested: heating point +' + value.deltaC + ' °C for ' + hours + ' h' };
}

function pauseDurationWarning(action, duration) {
    if (action === 'hpPause' && (!Number.isInteger(duration) || duration < 1 || duration > 1440)) {
        return 'Heat pump pause: duration must be 1–1440 whole minutes';
    }
    return null;
}

function settingsChangeText(before, updated) {
    const after = JSON.stringify(updated);
    return before === after ? 'settings unchanged (values out of range are ignored)' : 'settings saved: ' + after;
}
