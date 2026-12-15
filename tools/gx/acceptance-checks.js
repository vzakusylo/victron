'use strict';

const schema = require('./evidence-schema');
const DAY = 86400000;
const MAX_GAP = 15 * 60000;
const valid = schema.nonnegative;
const comparable = (a, b, tolerance) => valid(a) && valid(b) &&
    Math.abs(a - b) <= tolerance * Math.max(a, b);

const gridLiveChecks = [
    { metric: 'node01SyncMsPerSecond', maxRatio: 0.9 },
    { metric: 'cadenceP95Ms', maxRatio: 1 },
    { metric: 'sustainedRssGrowthBytes', maxValue: 0 }
];

function covered(window, duration) {
    if (!window || !valid(window.start) || !valid(window.end) ||
        window.end - window.start !== duration || !Array.isArray(window.sampleTimes) || !window.sampleTimes.length) return false;
    const times = [window.start, ...window.sampleTimes, window.end];
    return times.every((at, i) => valid(at) && (!i || (at >= times[i - 1] && at - times[i - 1] <= MAX_GAP)));
}

function evaluateChecks(checks, observation, baseline, duration = DAY) {
    const complete = covered(observation, duration);
    const needsBaseline = checks.some(check => check.maxRatio !== undefined);
    const matched = complete && covered(baseline, duration) && baseline.end <= observation.start &&
        comparable(observation.callsPerSecond, baseline.callsPerSecond, 0.1) &&
        schema.fraction(observation.overTierFraction) && schema.fraction(baseline.overTierFraction) &&
        comparable(observation.overTierFraction, baseline.overTierFraction, 0.1);
    const results = checks.map(check => {
        const value = observation?.metrics?.[check.metric];
        const reference = baseline?.metrics?.[check.metric];
        const validMetric = check.metric === 'cadenceP95Ms' ? schema.cadence :
            check.metric === 'setpointFeedbackFailures' || check.metric === 'flagStateEvidence' ? schema.count : valid;
        const usableReference = validMetric(reference) && (!(check.maxRatio < 1) || reference > 0);
        const limit = check.maxValue ?? (matched && usableReference ? reference * check.maxRatio : null);
        const coverage = observation?.coverage?.[check.metric]?.valid === true &&
            (!needsBaseline || (matched && usableReference && baseline.coverage?.[check.metric]?.valid === true));
        const fixedFailure = valid(check.maxValue) && ((validMetric(value) && value > limit) ||
            (check.baselineMustPass && validMetric(reference) && reference > limit));
        const status = fixedFailure ? 'FAIL' :
            !complete || !coverage || !validMetric(value) || !valid(limit) ? 'INCONCLUSIVE' :
            value <= limit ? 'PASS' : 'FAIL';
        return { metric: check.metric, value: validMetric(value) ? value : null, limit, status };
    });
    const status = results.some(row => row.status === 'FAIL') ? 'FAIL' :
        results.length && results.every(row => row.status === 'PASS') ? 'PASS' : 'INCONCLUSIVE';
    return { status, matchedBaseline: matched, checks: results };
}

module.exports = { evaluateChecks, gridLiveChecks };
