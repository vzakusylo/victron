const profiles = {
    ev: require('./ev.json'), boiler: require('./boiler.json'), hob: require('./hob.json'),
    oven: require('./oven.json'), kettle: require('./kettle.json'), microwave: require('./microwave.json'),
    dishwasher: require('./dishwasher.json'), washer: require('./washer.json'), dryer: require('./dryer.json'),
    hair: require('./hair.json'), ac: require('./ac.json'), heatPump: require('./heatPump.json'),
    coffee: require('./coffee.json')
};

function appliance(profile, second) {
    if (second < 0 || second >= profile.duration) return 0;
    if (second === 0 && profile.start) return profile.start;
    const elapsed = second - (profile.heat || 0);
    if (elapsed < 0 && !profile.trace) return profile.watts;
    if (elapsed >= 0 && profile.on && elapsed % (profile.on + profile.off) >= profile.on) {
        return profile.idle || 0;
    }
    if (profile.trace) return profile.trace[second % profile.trace.length] * profile.watts / profile.measuredWatts;
    return profile.watts * (profile.ramp ? Math.min(1, (second + 1) / profile.ramp) : 1);
}

function household(events, { base = 400, solar = 0 } = {}) {
    const traces = events.map(([name, start, overrides]) => {
        const profile = { ...profiles[name], ...overrides };
        if (overrides?.variant) {
            const variant = profile.measured?.alternate?.[overrides.variant];
            if (!variant) throw new Error(`Unknown load trace variant: ${name}/${overrides.variant}`);
            return [start, { ...variant, ...overrides }];
        }
        return [start, profile];
    });
    return Array.from({ length: 3600 }, (_, second) =>
        base + 30 * Math.sin(second / 70) - solar + traces.reduce((sum, [start, profile]) =>
            sum + appliance(profile, second - start), 0));
}

module.exports = { household };
