const profiles = require('./profiles.json');

function appliance(profile, second) {
    if (second < 0 || second >= profile.duration) return 0;
    if (second === 0 && profile.start) return profile.start;
    if (second < (profile.heat || 0)) return profile.watts;
    if (profile.on && (second - (profile.heat || 0)) % (profile.on + profile.off) >= profile.on) {
        return profile.idle || 0;
    }
    return profile.watts * (profile.ramp ? Math.min(1, (second + 1) / profile.ramp) : 1);
}

function household(events, { base = 400, solar = 0 } = {}) {
    return Array.from({ length: 3600 }, (_, second) =>
        base + 30 * Math.sin(second / 70) - solar + events.reduce((sum, [name, start, overrides]) =>
            sum + appliance({ ...profiles[name], ...overrides }, second - start), 0));
}

module.exports = { household };
