'use strict';

// sample.at is acquisition evidence in the same monotonic clock domain as now,
// not the arrival time of a cached value. Epoch identifies the source session.
function classifyFreshness({ now, maxAgeMs, connected, epoch, sample }) {
    if (!Number.isFinite(now) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
        throw new RangeError('Freshness requires a finite clock and positive maximum age');
    }
    if (connected === false) return 'unavailable';
    if (epoch == null || !sample || sample.epoch !== epoch ||
        !Number.isFinite(sample.at) || sample.at > now) return 'unknown';
    return now - sample.at >= maxAgeMs ? 'stale' : 'fresh';
}

// acquisitionAt is present only for a newly observed acquisition from frame.epoch.
function advanceFreshness(previous, { acquisitionAt, ...frame }) {
    const { connected, epoch, now } = frame;
    const disconnected = connected === false;
    const sameEpoch = previous?.epoch === epoch;
    const notBefore = !sameEpoch ? -Infinity
        : !disconnected && previous?.disconnected ? now : previous?.notBefore ?? -Infinity;
    let sample = sameEpoch ? previous?.sample : undefined;
    if (disconnected) {
        sample = undefined;
    } else if (epoch != null && Number.isFinite(acquisitionAt) && acquisitionAt >= notBefore && acquisitionAt <= now &&
        (!sample || acquisitionAt > sample.at)) {
        sample = { epoch, at: acquisitionAt };
    }
    return { epoch, sample, disconnected, notBefore, status: classifyFreshness({ ...frame, sample }) };
}

module.exports = { advanceFreshness };
