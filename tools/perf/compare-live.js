'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const vm = require('node:vm');
const evidenceSchema = require('../gx/evidence-schema');
const { rssEvidence } = require('../gx/verify-ledger');
const root = path.join(__dirname, '..', '..');
const { featureRegistry } = vm.runInNewContext([
    fs.readFileSync(path.join(root, 'lib', 'feature-flags.js'), 'utf8'),
    '({ featureRegistry })'
].join('\n'));
const REGISTERED_FLAG_IDS = new Set(Object.keys(featureRegistry()));

const MAX_CAPTURE_BYTES = 16 * 1024 * 1024;
const MAX_GAP_SECONDS = 15 * 60;
const MAX_SAMPLE_ROWS = 100000;
const MAX_DISTRIBUTION_OBSERVATIONS = 250000;
const MAX_ROLLING_STALL_OBSERVATIONS = 250000;
const MAX_FLAG_ENTRIES = 256;
const MAX_FLAG_KEY_LENGTH = 80;
const MAX_INTERVENING_REVISIONS = 1000;
const MAX_JSON_DEPTH = 64;
const MAX_JSON_TOKENS = 4000000;
const MAX_JSON_CONTAINERS = 200000;
const REQUIRED_FLAGS = ['grid-stage-timing', 'perf-output-stage-reuse'];
const WINDOW_FIELDS = new Set(['from', 'to', 'revision', 'revisionVerified', 'revisionSamples', 'flagsVerified',
    'flagSamples', 'flags', 'expectedSampleIntervalSeconds', 'workloadFrom', 'workloadTo', 'viewerSeconds',
    'hourBudgetMode', 'overTierSeconds', 'overTierCoverageSeconds', 'interveningRevisions', 'confounders']);
const REVISION_FIELDS = new Set(['sha', 'd', 'i', 'verified', 'post298Verified', 'post298EvidenceSha']);
const ATTESTATION_FIELDS = new Set([...WINDOW_FIELDS].filter(key => key !== 'from' && key !== 'to'));
const ACCEPTANCE_REQUIRED_CRITERIA = Object.freeze([
    'syncImprovementAtLeast10Percent', 'controlIntervalP95NoWorse', 'noSustainedRssGrowth'
]);
const DIAGNOSTIC_ONLY_METRICS = Object.freeze([
    'controller.executionMs', 'controller.meanSyncMsPerCall', 'eventLoop.delay',
    'eventLoop.stalls', 'cpu', 'nodeErrors', 'encoder'
]);
const reportInternals = new WeakMap();
const DELTA_COUNTERS = [
    ['controller.calls', sample => sample.controller?.calls],
    ['controller.syncMs', sample => sample.controller?.syncMs],
    ['encoder.publications', sample => sample.encoder?.publications],
    ['encoder.syncMs', sample => sample.encoder?.syncMs],
    ['cpu.totalTicks', sample => sample.cpu?.totalTicks],
    ['cpu.idleTicks', sample => sample.cpu?.idleTicks],
    ['nodeErrors', sample => sample.nodeErrors],
    ['fatalErrors', sample => sample.fatalErrors],
    ['stallCount', sample => sample.stallCount]
];

class CaptureValidationError extends Error {}

function fail(message) {
    throw new CaptureValidationError(message);
}

function optionalRecord(parent, key, description) {
    if (!Object.prototype.hasOwnProperty.call(parent, key)) return undefined;
    const value = parent[key];
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        fail(`Invalid ${description} counter group`);
    }
    return value;
}

function timestamp(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && new Date(ms).toISOString() === (value.includes('.') ? value : value.replace('Z', '.000Z'))
        ? ms : null;
}

function nonnegative(value) {
    return Number.isFinite(value) && value >= 0;
}

function positiveInt(value) {
    return Number.isSafeInteger(value) && value > 0;
}

function nonnegativeInt(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

function finiteSeries(values) {
    if (!Array.isArray(values)) return false;
    for (let index = 0; index < values.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(values, index) || !nonnegative(values[index])) return false;
    }
    return true;
}

function denseEvery(values, predicate) {
    for (let index = 0; index < values.length; index++) {
        if (!Object.prototype.hasOwnProperty.call(values, index) || !predicate(values[index])) return false;
    }
    return true;
}

function matchExecutionObservations(observations, intervalTimes, intervalDurations, inferredFirstRange, originAt,
    requireMatch, resolveInferredTie = () => null, resolveRecordedTie = () => null) {
    const expected = intervalTimes.map((at, index) => ({ at: at - originAt, index, inferred: false }));
    if (inferredFirstRange !== null) {
        expected.push({ ...inferredFirstRange, index: -1, inferred: true });
        expected.sort((a, b) => a.at - b.at || Number(b.inferred) - Number(a.inferred));
    }
    const inferredRangeMatches = (candidate, at) => at + 0.5 >= candidate.minimumAt && at - 0.5 <= candidate.maximumAt;
    const matches = [];
    const observationGroupEnds = new Map();
    const expectedGroupEnds = new Map();
    for (let start = 0; start < observations.length;) {
        let end = start + 1;
        while (end < observations.length && observations[end].at === observations[start].at) end++;
        observationGroupEnds.set(observations[start].at - originAt, end);
        start = end;
    }
    for (let start = 0; start < expected.length;) {
        let end = start + 1;
        while (end < expected.length && expected[end].at === expected[start].at) end++;
        expectedGroupEnds.set(expected[start].at, end);
        start = end;
    }
    let expectedIndex = 0;
    const consumeAll = requireMatch && observations.length === expected.length;
    for (let observationIndex = 0; observationIndex < observations.length; observationIndex++) {
        const observation = observations[observationIndex];
        const observationAt = observation.at - originAt;
        if (consumeAll) {
            const candidate = expected[expectedIndex++];
            if (!candidate) return null;
            if (candidate.inferred ? !inferredRangeMatches(candidate, observationAt) : candidate.at !== observationAt) return null;
            matches.push(candidate.index);
            continue;
        }
        let candidate = expected[expectedIndex];
        while (candidate && (candidate.inferred
            ? candidate.maximumAt < observationAt - 0.5
            : candidate.at < observationAt)) {
            candidate = expected[++expectedIndex];
        }
        const following = expected[expectedIndex + 1];
        if (candidate?.inferred && inferredRangeMatches(candidate, observationAt)) {
            const recordedAtSameTime = following?.at === observationAt;
            const currentFitsRecorded = recordedAtSameTime &&
                observation.durationMs <= intervalDurations[following.index] + 1;
            const nextObservation = observations[observationIndex + 1];
            const nextFitsRecorded = recordedAtSameTime && nextObservation?.at === observation.at &&
                nextObservation.durationMs <= intervalDurations[following.index] + 1;
            const tieResolution = resolveInferredTie(observation, candidate, following);
            if (!currentFitsRecorded || nextFitsRecorded || tieResolution === 'inferred') {
                matches.push(-1);
                expectedIndex++;
                continue;
            }
            if (currentFitsRecorded) {
                expectedIndex++;
                candidate = following;
            }
        } else if (candidate && following?.at === observationAt && candidate.at === observationAt) {
            const maximumSkip = expectedGroupEnds.get(observationAt) - expectedIndex -
                (observationGroupEnds.get(observationAt) - observationIndex);
            const skip = resolveRecordedTie(observation, candidate, following, matches,
                maximumSkip, expected, expectedIndex);
            if (Number.isSafeInteger(skip) && skip > 0) {
                expectedIndex += skip;
                candidate = expected[expectedIndex];
            }
        }
        if (candidate && !candidate.inferred && candidate.at === observationAt) {
            if (observation.durationMs <= intervalDurations[candidate.index] + 1) {
                matches.push(candidate.index);
                expectedIndex++;
            } else if (requireMatch) {
                return null;
            } else {
                matches.push(null);
            }
        } else if (candidate?.inferred && inferredRangeMatches(candidate, observationAt)) {
            matches.push(-1);
            expectedIndex++;
        } else if (requireMatch) {
            return null;
        } else {
            matches.push(null);
        }
    }
    if (!requireMatch && intervalTimes.length && matches.some(match => match === null)) {
        const spans = intervalTimes.map((at, index) => ({
            start: at - originAt - intervalDurations[index], end: at - originAt
        })).sort((a, b) => a.start - b.start);
        let spanIndex = 0, latestEnd = -Infinity, completionIndex = 0, latestDefinitelyPrecedingCompletion = -Infinity;
        for (let index = 0; index < observations.length; index++) {
            const observationAt = observations[index].at - originAt;
            while (completionIndex < intervalTimes.length && intervalTimes[completionIndex] - originAt < observationAt - 1) {
                latestDefinitelyPrecedingCompletion = intervalTimes[completionIndex] - originAt;
                completionIndex++;
            }
            if (matches[index] !== null) continue;
            if (latestDefinitelyPrecedingCompletion !== -Infinity && observations[index].durationMs >
                Math.max(0, observationAt - latestDefinitelyPrecedingCompletion + 1)) return null;
            while (spanIndex < spans.length && spans[spanIndex].start < observationAt - 1) {
                latestEnd = Math.max(latestEnd, spans[spanIndex].end);
                spanIndex++;
            }
            if (latestEnd > observationAt + 1) return null;
        }
    }
    return matches;
}

function timestampLocation(at, samples, relativeOffset = at - samples[0].at) {
    const origin = samples[0].at;
    let low = 1;
    let high = samples.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (samples[middle].at - origin < relativeOffset) low = middle + 1;
        else high = middle;
    }
    const boundary = low < samples.length && samples[low].at - origin === relativeOffset ? low : null;
    return { pollIndex: low - 1, boundary };
}

function timestampLocationForRoundingRange(minimumOffset, maximumOffset, samples) {
    const origin = samples[0].at;
    let low = 1;
    let high = samples.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (samples[middle].at - origin < minimumOffset) low = middle + 1;
        else high = middle;
    }
    const boundary = low < samples.length && samples[low].at - origin <= maximumOffset ? low : null;
    const relativeOffset = (minimumOffset + maximumOffset) / 2;
    return boundary === null ? timestampLocation(origin + relativeOffset, samples, relativeOffset) :
        { pollIndex: boundary - 1, boundary };
}

function pollsForLocation(location, sampleCount) {
    return location.boundary === null ? [location.pollIndex] : [location.boundary - 1, location.boundary]
        .filter(index => index >= 0 && index < sampleCount - 1);
}

function pollsForOffsetRange(minimumOffset, maximumOffset, samples) {
    const origin = samples[0].at;
    const polls = [];
    for (let index = 0; index < samples.length - 1; index++) {
        const pollStart = samples[index].at - origin;
        const pollEnd = samples[index + 1].at - origin;
        if (maximumOffset >= pollStart && minimumOffset <= pollEnd) polls.push(index);
    }
    return polls;
}

function versionNumber(value, prefix) {
    if (typeof value !== 'string' || value.length <= prefix.length || value.length > prefix.length + 16 ||
        !value.startsWith(prefix) || !/^\d+$/.test(value.slice(prefix.length))) return null;
    const number = Number(value.slice(prefix.length));
    return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function percentiles(values, probabilities) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return probabilities.map(p => sorted[Math.ceil(p * sorted.length) - 1]);
}

function percentile(values, p) {
    return percentiles(values, [p])?.[0] ?? null;
}

function maximum(values) {
    return values.reduce((max, value) => Math.max(max, value), 0);
}

function round(value) {
    return !Number.isFinite(value) ? null : Number(value.toFixed(6));
}

function metric(value, needed) {
    return value === null || value === undefined
        ? { value: null, status: 'unavailable', needed }
        : { value, status: 'available' };
}

function cleanRevision(revision) {
    if (!revision || typeof revision !== 'object' || typeof revision.sha !== 'string' ||
        !/^[a-f0-9]{40}$/.test(revision.sha) || /^0{40}$/.test(revision.sha) ||
        versionNumber(revision.d, 'd#') === null || versionNumber(revision.i, 'i#') === null || revision.verified !== true) {
        fail('Invalid or unverified revision stamp');
    }
    return { sha: revision.sha, d: revision.d, i: revision.i };
}

function validateFlags(flags, strictAttestation = false) {
    if (!flags || typeof flags !== 'object' || Array.isArray(flags)) fail('Invalid or incomplete feature flag state');
    let count = 0;
    for (const key in flags) {
        if (!Object.prototype.hasOwnProperty.call(flags, key)) continue;
        if (++count > MAX_FLAG_ENTRIES) fail('Capture exceeds maximum feature flag count');
        if (key.length > MAX_FLAG_KEY_LENGTH || !/^[a-z0-9-]+$/.test(key) ||
            (strictAttestation && !REGISTERED_FLAG_IDS.has(key)) || typeof flags[key] !== 'boolean') {
            fail('Invalid or incomplete feature flag state');
        }
    }
    if (REQUIRED_FLAGS.some(id => typeof flags[id] !== 'boolean')) fail('Invalid or incomplete feature flag state');
}

function isPlainRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function validateWindowMetadata(window, sampleCount, strictFields = false) {
    if (strictFields && !isPlainRecord(window)) fail('Invalid window metadata');
    if (!window || typeof window !== 'object' || Array.isArray(window)) fail('Invalid window timestamps');
    if (strictFields) {
        for (const key of Object.keys(window)) {
            if (!WINDOW_FIELDS.has(key) || window[key] === undefined) fail(`Unsupported or undefined window field: ${key}`);
        }
        if (!isPlainRecord(window.revision) || Object.keys(window.revision).some(key =>
            !REVISION_FIELDS.has(key) || window.revision[key] === undefined)) fail('Invalid revision attestation fields');
        if (!isPlainRecord(window.flags)) fail('Invalid feature flag map');
    }

    const from = timestamp(window.from), to = timestamp(window.to);
    if (from === null || to === null || to <= from) fail('Invalid window timestamps');
    const durationSeconds = (to - from) / 1000;
    const revision = cleanRevision(window.revision);
    if (window.revisionVerified !== true || !positiveInt(window.revisionSamples) || !positiveInt(window.flagSamples) ||
        window.flagsVerified !== true || !positiveInt(window.expectedSampleIntervalSeconds) ||
        window.expectedSampleIntervalSeconds > MAX_GAP_SECONDS) {
        fail('Revision, flag history and sample cadence must be verified for the complete window');
    }
    if (window.revisionSamples < sampleCount || window.flagSamples < sampleCount) {
        fail('Revision and flag poll counts must cover every performance sample');
    }
    validateFlags(window.flags, strictFields);
    if (!['enabled', 'disabled'].includes(window.hourBudgetMode)) fail('Invalid hour-budget mode');
    const workloadFrom = window.workloadFrom === undefined ? null : timestamp(window.workloadFrom);
    const workloadTo = window.workloadTo === undefined ? null : timestamp(window.workloadTo);
    if ((window.workloadFrom !== undefined || window.workloadTo !== undefined) &&
        (workloadFrom === null || workloadTo === null || workloadTo <= workloadFrom ||
            workloadFrom < from || workloadTo > to)) fail('Invalid workload evidence timestamps');
    const workloadDurationSeconds = workloadFrom === null ? durationSeconds : (workloadTo - workloadFrom) / 1000;
    if (![window.viewerSeconds, window.overTierSeconds, window.overTierCoverageSeconds].every(nonnegative) ||
        window.viewerSeconds > workloadDurationSeconds || window.overTierSeconds > workloadDurationSeconds ||
        window.overTierCoverageSeconds > workloadDurationSeconds || window.overTierSeconds > window.overTierCoverageSeconds) {
        fail('Invalid workload duration metadata');
    }
    if (window.revision.post298Verified !== undefined && typeof window.revision.post298Verified !== 'boolean') {
        fail('Invalid post-#298 ancestry status');
    }
    if (window.revision.post298EvidenceSha !== undefined && window.revision.post298Verified !== true) {
        fail('Post-#298 evidence SHA requires verified ancestry');
    }
    if (window.interveningRevisions !== undefined) {
        if (!Array.isArray(window.interveningRevisions) || window.interveningRevisions.length > MAX_INTERVENING_REVISIONS ||
            !denseEvery(window.interveningRevisions, sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha) && !/^0{40}$/.test(sha)) ||
            new Set(window.interveningRevisions).size !== window.interveningRevisions.length) fail('Invalid intervening revision list');
    }
    if (window.revision.post298Verified === true && (typeof window.revision.post298EvidenceSha !== 'string' ||
        !/^[a-f0-9]{40}$/.test(window.revision.post298EvidenceSha) || /^0{40}$/.test(window.revision.post298EvidenceSha))) {
        fail('Invalid evidence SHA for verified post-#298 ancestry');
    }
    const allowedConfounders = ['known-revision-changes', 'viewer-activity', 'hour-budget', 'call-rate', 'over-tier'];
    if (window.confounders !== undefined && (!Array.isArray(window.confounders) ||
        window.confounders.length > allowedConfounders.length ||
        !denseEvery(window.confounders, id => allowedConfounders.includes(id)) ||
        new Set(window.confounders).size !== window.confounders.length)) fail('Invalid confounder list');

    const cleanRevisionStamp = { ...revision, verified: true };
    if (window.revision.post298Verified !== undefined) cleanRevisionStamp.post298Verified = window.revision.post298Verified;
    if (window.revision.post298EvidenceSha !== undefined) cleanRevisionStamp.post298EvidenceSha = window.revision.post298EvidenceSha;
    const cleanWindow = {
        from: window.from, to: window.to, revision: cleanRevisionStamp,
        revisionVerified: true, revisionSamples: window.revisionSamples,
        flagsVerified: true, flagSamples: window.flagSamples,
        flags: Object.fromEntries(Object.keys(window.flags).sort().map(id => [id, window.flags[id]])),
        expectedSampleIntervalSeconds: window.expectedSampleIntervalSeconds,
        viewerSeconds: window.viewerSeconds, hourBudgetMode: window.hourBudgetMode,
        overTierSeconds: window.overTierSeconds, overTierCoverageSeconds: window.overTierCoverageSeconds
    };
    if (workloadFrom !== null) {
        cleanWindow.workloadFrom = window.workloadFrom;
        cleanWindow.workloadTo = window.workloadTo;
    }
    if (window.interveningRevisions !== undefined) cleanWindow.interveningRevisions = [...window.interveningRevisions];
    if (window.confounders !== undefined) cleanWindow.confounders = [...window.confounders];
    return { w: cleanWindow, from, to, durationSeconds,
        expectedSamples: Math.floor(durationSeconds / window.expectedSampleIntervalSeconds) + 1,
        revision, workloadFrom, workloadTo };
}

function validateWindowAttestation(attestation, { from, to, sampleCount }) {
    if (!isPlainRecord(attestation)) fail('Attestation must be a JSON object');
    for (const key of Object.keys(attestation)) {
        if (!ATTESTATION_FIELDS.has(key) || attestation[key] === undefined) fail('Unsupported or undefined attestation field');
    }
    return validateWindowMetadata({ ...attestation, from, to }, sampleCount, true).w;
}

function validateCapture(capture) {
    if (!capture || capture.schemaVersion !== 1 || !capture.window || typeof capture.window !== 'object' ||
        !Array.isArray(capture.samples) || capture.samples.length < 2) fail('Invalid capture: expected schemaVersion 1 and at least two samples');
    if (capture.samples.length > MAX_SAMPLE_ROWS) fail('Capture exceeds maximum sample count');
    const events = capture.events === undefined || capture.events === null ? {} : capture.events;
    if (typeof events !== 'object' || Array.isArray(events)) fail('Invalid event sample collection');
    let distributionObservations = 0;
    for (const key of ['controllerExecutionMs', 'controlIntervalMs', 'eventLoopDelayMs']) {
        const values = events[key];
        if (values === null || values === undefined) continue;
        if (!Array.isArray(values)) fail(`Invalid ${key} distribution`);
        distributionObservations += values.length;
        if (distributionObservations > MAX_DISTRIBUTION_OBSERVATIONS) {
            fail('Capture exceeds maximum distribution observation count');
        }
    }
    const { w, from, to, durationSeconds, expectedSamples, revision, workloadFrom, workloadTo } =
        validateWindowMetadata(capture.window, capture.samples.length);

    let previous;
    const normalized = [];
    const counterStart = new Map();
    const counterEnd = new Map();
    const stalls = new Map();
    let rollingStallObservations = 0;
    for (const [index, sample] of capture.samples.entries()) {
        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) fail(`Invalid sample ${index + 1}`);
        const at = timestamp(sample?.at), since = timestamp(sample?.since);
        const controller = optionalRecord(sample, 'controller', 'controller');
        const encoder = optionalRecord(sample, 'encoder', 'encoder');
        const cpu = optionalRecord(sample, 'cpu', 'CPU');
        if (at === null || since === null || at < from || at > to || since > at || !positiveInt(sample.pid) ||
            !positiveInt(sample.rssBytes)) fail(`Invalid sample ${index + 1}`);
        if (previous && (at <= previous.at || sample.pid !== previous.pid || since !== previous.since)) {
            fail(at <= previous.at ? 'Invalid or duplicate sample timestamps' : 'Process restart or counter epoch change');
        }
        if (previous && at - previous.at > MAX_GAP_SECONDS * 1000) fail('Sample gap exceeds 15 minutes');
        for (const [name, read] of DELTA_COUNTERS) {
            const value = name.startsWith('controller.') ? controller?.[name.slice('controller.'.length)] :
                name.startsWith('encoder.') ? encoder?.[name.slice('encoder.'.length)] :
                    name.startsWith('cpu.') ? cpu?.[name.slice('cpu.'.length)] : read(sample);
            if (value === undefined || value === null) continue;
            if (!(name.endsWith('syncMs') ? nonnegative(value) : nonnegativeInt(value))) fail(`Invalid ${name} counter`);
            const prior = counterEnd.get(name);
            if (prior !== undefined && value < prior) fail(`Counter regression: ${name}`);
            if (!counterStart.has(name)) counterStart.set(name, value);
            counterEnd.set(name, value);
        }
        if (cpu && (!nonnegativeInt(cpu.totalTicks) || !nonnegativeInt(cpu.idleTicks) ||
            cpu.idleTicks > cpu.totalTicks)) fail(`Invalid CPU counters in sample ${index + 1}`);
        if (previous?.cpu && cpu &&
            cpu.idleTicks - previous.cpu.idleTicks > cpu.totalTicks - previous.cpu.totalTicks) {
            fail(`Invalid CPU counter interval in sample ${index + 1}`);
        }
        if (encoder && (!nonnegativeInt(encoder.publications) || !nonnegative(encoder.syncMs))) {
            fail(`Invalid encoder counters in sample ${index + 1}`);
        }
        if (controller && (!nonnegativeInt(controller.calls) || !nonnegative(controller.syncMs))) {
            fail(`Invalid controller counters in sample ${index + 1}`);
        }
        if (previous?.controller && controller && controller.calls === previous.controller.calls &&
            controller.syncMs > previous.controller.syncMs) {
            fail('Inconsistent controller counters: syncMs increased without a call');
        }
        if (previous?.encoder && encoder && encoder.publications === previous.encoder.publications &&
            encoder.syncMs > previous.encoder.syncMs) {
            fail('Inconsistent encoder counters: syncMs increased without a publication');
        }
        if (sample.stalls !== undefined) {
            if (!Array.isArray(sample.stalls)) fail(`Invalid stall events in sample ${index + 1}`);
            rollingStallObservations += sample.stalls.length;
            if (rollingStallObservations > MAX_ROLLING_STALL_OBSERVATIONS) {
                fail('Capture exceeds maximum rolling stall observation count');
            }
            if (!denseEvery(sample.stalls, stall => {
                const stamp = timestamp(stall?.at);
                if (stamp === null || !nonnegative(stall?.delayMs) || stamp > at) return false;
                if (stamp >= from && stamp <= to) {
                    const key = `${stamp}:${stall.delayMs}`;
                    stalls.set(key, { at: stall.at, delayMs: stall.delayMs });
                }
                return true;
            })) fail(`Invalid stall events in sample ${index + 1}`);
        }
        const normalizedSample = { at, since, pid: sample.pid, rssBytes: sample.rssBytes };
        if (controller) normalizedSample.controller = { calls: controller.calls, syncMs: controller.syncMs };
        if (encoder) normalizedSample.encoder = { publications: encoder.publications, syncMs: encoder.syncMs };
        if (cpu) normalizedSample.cpu = { totalTicks: cpu.totalTicks, idleTicks: cpu.idleTicks };
        if (sample.nodeErrors !== undefined) normalizedSample.nodeErrors = sample.nodeErrors;
        if (sample.fatalErrors !== undefined) normalizedSample.fatalErrors = sample.fatalErrors;
        if (sample.stallCount !== undefined) normalizedSample.stallCount = sample.stallCount;
        if (sample.stalls !== undefined) normalizedSample.stalls = sample.stalls.map(stall => ({ at: stall.at, delayMs: stall.delayMs }));
        normalized.push(normalizedSample);
        previous = normalized.at(-1);
    }
    const first = normalized[0], last = normalized.at(-1);
    if (first.at - from > MAX_GAP_SECONDS * 1000 || to - last.at > MAX_GAP_SECONDS * 1000) {
        fail('Sample gap to window edge exceeds 15 minutes');
    }
    for (const [name, read] of DELTA_COUNTERS) {
        if (counterStart.has(name) && normalized.some(sample => read(sample) === undefined || read(sample) === null)) {
            fail(`Incomplete cumulative counter series: ${name}`);
        }
    }
    const measuredSeconds = (last.at - first.at) / 1000;
    const workloadScopeMatchesSamples = workloadFrom === first.at && workloadTo === last.at;
    if (workloadScopeMatchesSamples && (w.viewerSeconds > measuredSeconds || w.overTierSeconds > measuredSeconds ||
        w.overTierCoverageSeconds > measuredSeconds)) fail('Workload evidence exceeds its measured sample interval');
    const coverage = measuredSeconds / durationSeconds;
    if (coverage < 0.9) fail('Performance sample coverage is below 90% of the declared window');
    const intervalMs = w.expectedSampleIntervalSeconds * 1000;
    const jitterMs = Math.min(60000, intervalMs * 0.1);
    const pollRepresentatives = new Map();
    for (const sample of normalized) {
        const slot = Math.round((sample.at - from) / intervalMs);
        const expectedAt = from + slot * intervalMs;
        const distance = Math.abs(sample.at - expectedAt);
        if (slot >= 0 && slot < expectedSamples && distance <= jitterMs) {
            const current = pollRepresentatives.get(slot);
            if (!current || distance < current.distance || (distance === current.distance && sample.at < current.sample.at)) {
                pollRepresentatives.set(slot, { sample, distance });
            }
        }
    }
    if (!pollRepresentatives.has(0) || !pollRepresentatives.has(expectedSamples - 1)) {
        fail('Performance samples do not cover both expected window-edge polls');
    }
    const samplePollFraction = pollRepresentatives.size / expectedSamples;
    if (samplePollFraction < 0.9) fail('Unique performance sample poll coverage is below 90% of expected polls');
    const observedStalls = new Map([...stalls].filter(([, event]) => {
        const at = timestamp(event.at);
        return at > first.at && at <= last.at;
    }));
    if (events.eventLoopDelayMs !== null && events.eventLoopDelayMs !== undefined &&
        !finiteSeries(events.eventLoopDelayMs)) fail('Invalid eventLoopDelayMs distribution');
    const controllerExecution = events.controllerExecutionMs;
    const controllerExecutionBuckets = normalized.slice(1).map(() => ({ count: 0, durationMs: 0, durationCorrectionMs: 0 }));
    const controllerExecutionObservations = [];
    let controllerExecutionEventAt = first.at;
    if (controllerExecution !== null && controllerExecution !== undefined && !denseEvery(controllerExecution, observation => {
        const at = timestamp(observation?.at), durationMs = observation?.durationMs;
        if (at === null || at < first.at || at > last.at || at < controllerExecutionEventAt || !nonnegative(durationMs)) return false;
        controllerExecutionEventAt = at;
        controllerExecutionObservations.push({ at, durationMs });
        return true;
    })) fail('Invalid controllerExecutionMs distribution');
    const controllerExecutionLocations = [];
    let executionSampleIndex = 1;
    for (const observation of controllerExecutionObservations) {
        while (executionSampleIndex < normalized.length && observation.at > normalized[executionSampleIndex].at) executionSampleIndex++;
        controllerExecutionLocations.push({
            pollIndex: executionSampleIndex - 1,
            boundary: observation.at === normalized[executionSampleIndex].at ? executionSampleIndex : null
        });
    }
    const controllerExecutionDurations = controllerExecution?.map(observation => observation.durationMs) ?? null;
    const controlIntervalDurations = events.controlIntervalMs === undefined || events.controlIntervalMs === null ? null : [];
    const controllerCalls = delta({ counterStart, counterEnd }, 'controller.calls');
    const controlIntervalObservationCount = events.controlIntervalMs?.length ?? 0;
    const completeControlIntervalSeries = controllerCalls !== null && controllerCalls > 0 &&
        controlIntervalObservationCount === controllerCalls;
    let oneShortControlIntervalSeries = controllerCalls !== null && controlIntervalObservationCount > 0 &&
        controlIntervalObservationCount === controllerCalls - 1;
    let controlIntervalTimelineConsistent = controlIntervalDurations === null ? null : true;
    const intervalBuckets = normalized.slice(1).map(() => ({ count: 0, durationMs: 0, maximumMs: 0 }));
    const boundaryIntervalCounts = Array(normalized.length).fill(0);
    const boundaryRequiredLeftCounts = Array(normalized.length).fill(null);
    const boundaryIntervalIndices = Array.from({ length: normalized.length }, () => []);
    const intervalPollAssignments = [];
    const intervalBoundaryIndexByEvent = [];
    const boundaryIntervalOrdinalByEvent = [];
    let intervalEventAt = first.at;
    let sampleIndex = 1;
    let priorIntervalAt = null;
    let firstIntervalAt = null;
    let cumulativeIntervalDurationMs = 0;
    let cumulativeIntervalCorrectionMs = 0;
    let measuredControlIntervalDurationMs = 0;
    const intervalResiduals = [0];
    const controlIntervalTimes = [];
    for (const observation of events.controlIntervalMs || []) {
        const at = timestamp(observation?.at), durationMs = observation?.durationMs;
        if (at === null || at < first.at || at > last.at || at < intervalEventAt || !nonnegative(durationMs)) {
            fail('Invalid or unordered control interval observation');
        }
        if ((at - first.at) - durationMs < (first.since - first.at) - 1) {
            controlIntervalTimelineConsistent = false;
        }
        if (priorIntervalAt !== null) {
            const adjustedDurationMs = durationMs - cumulativeIntervalCorrectionMs;
            const nextDurationSumMs = cumulativeIntervalDurationMs + adjustedDurationMs;
            cumulativeIntervalCorrectionMs = (nextDurationSumMs - cumulativeIntervalDurationMs) - adjustedDurationMs;
            cumulativeIntervalDurationMs = nextDurationSumMs;
            const residual = at - firstIntervalAt - cumulativeIntervalDurationMs;
            intervalResiduals.push(residual);
        } else {
            firstIntervalAt = at;
        }
        priorIntervalAt = at;
        intervalEventAt = at;
        const intervalIndex = controlIntervalTimes.length;
        controlIntervalTimes.push(at);
        controlIntervalDurations.push(durationMs);
        while (sampleIndex < normalized.length && at > normalized[sampleIndex].at) sampleIndex++;
        const bucket = intervalBuckets[sampleIndex - 1];
        intervalPollAssignments[intervalIndex] = sampleIndex - 1;
        bucket.count++;
        const adjustedBucketDuration = durationMs - bucket.durationCorrectionMs;
        const nextBucketDuration = bucket.durationMs + adjustedBucketDuration;
        bucket.durationCorrectionMs = (nextBucketDuration - bucket.durationMs) - adjustedBucketDuration;
        bucket.durationMs = nextBucketDuration;
        bucket.maximumMs = Math.max(bucket.maximumMs, durationMs);
        if (at === normalized[sampleIndex].at) {
            boundaryIntervalCounts[sampleIndex]++;
            boundaryIntervalOrdinalByEvent[intervalIndex] = boundaryIntervalIndices[sampleIndex].length;
            boundaryIntervalIndices[sampleIndex].push(intervalIndex);
            intervalBoundaryIndexByEvent[intervalIndex] = sampleIndex;
        } else {
            intervalBoundaryIndexByEvent[intervalIndex] = null;
        }
    }
    if (controlIntervalDurations !== null) {
        if (oneShortControlIntervalSeries) {
            let minimumResidual = 0, maximumResidual = 0;
            for (const residual of intervalResiduals) {
                minimumResidual = Math.min(minimumResidual, residual);
                maximumResidual = Math.max(maximumResidual, residual);
            }
            if (!withinTolerance(maximumResidual - minimumResidual, 1)) oneShortControlIntervalSeries = false;
        }
        if (completeControlIntervalSeries || oneShortControlIntervalSeries) {
            let minimumResidual = 0, maximumResidual = 0;
            for (const residual of intervalResiduals) {
                minimumResidual = Math.min(minimumResidual, residual);
                maximumResidual = Math.max(maximumResidual, residual);
            }
            if (!withinTolerance(maximumResidual - minimumResidual, 1)) controlIntervalTimelineConsistent = false;
        } else {
            let maximumResidual = intervalResiduals[0] ?? 0;
            for (let index = 1; index < intervalResiduals.length; index++) {
                if (!withinTolerance(maximumResidual - intervalResiduals[index], 1)) {
                    controlIntervalTimelineConsistent = false;
                    break;
                }
                maximumResidual = Math.max(maximumResidual, intervalResiduals[index]);
            }
        }
    }
    let missingFirstCallOffsetMs = null;
    let missingFirstCallMinimumOffsetMs = null;
    let missingFirstCallMaximumOffsetMs = null;
    let missingFirstCallLocation = null;
    let cadenceTimestampAdjustmentMinimumMs = -0.5;
    let cadenceTimestampAdjustmentMaximumMs = 0.5;
    let completeCadenceCapacityMs = null;
    if (completeControlIntervalSeries) {
        for (const residual of intervalResiduals) {
            cadenceTimestampAdjustmentMinimumMs = Math.max(cadenceTimestampAdjustmentMinimumMs, residual - 0.5);
            cadenceTimestampAdjustmentMaximumMs = Math.min(cadenceTimestampAdjustmentMaximumMs, residual + 0.5);
        }
        if (controlIntervalTimes.length > 0) {
            cadenceTimestampAdjustmentMinimumMs = Math.max(cadenceTimestampAdjustmentMinimumMs,
                (intervalResiduals[0] ?? 0) - (controlIntervalTimes[0] - first.at));
        }
        if (cadenceTimestampAdjustmentMinimumMs > cadenceTimestampAdjustmentMaximumMs) {
            controlIntervalTimelineConsistent = false;
        }
    }
    const adjustedCadenceCompletionOffset = index => controlIntervalTimes[index] - first.at +
        (completeControlIntervalSeries || oneShortControlIntervalSeries
            ? cadenceTimestampAdjustmentMaximumMs - (intervalResiduals[index] ?? 0) : 0);
    const missingFirstCallInteriorCounts = Array(normalized.length - 1).fill(0);
    const missingFirstCallBoundaryCounts = Array(normalized.length).fill(0);
    const partialPredecessorBoundaryCounts = Array(normalized.length).fill(0);
    const partialPredecessorBoundaryPolls = Array.from({ length: normalized.length }, () => []);
    const controllerSyncMs = delta({ counterStart, counterEnd }, 'controller.syncMs');
    const controllerSyncDeltas = normalized.slice(1).map((sample, index) =>
        sample.controller && normalized[index].controller ? sample.controller.syncMs - normalized[index].controller.syncMs : null);
    const controllerCallDeltas = normalized.slice(1).map((sample, index) =>
        sample.controller && normalized[index].controller ? sample.controller.calls - normalized[index].controller.calls : null);
    const controllerCallEvidenceAvailable = controllerCalls !== null && controllerCallDeltas.every(Number.isFinite);
    const controllerSyncEvidenceAvailable = controllerSyncMs !== null && controllerSyncDeltas.every(Number.isFinite);
    if (controlIntervalTimelineConsistent === true && controllerCallEvidenceAvailable) {
        const positiveCallPrefix = [0];
        for (const calls of controllerCallDeltas) positiveCallPrefix.push(positiveCallPrefix.at(-1) + Number(calls > 0));
        for (let interval = 0; interval < controlIntervalTimes.length; interval++) {
            const intervalEnd = controlIntervalTimes[interval] - first.at;
            const intervalStart = intervalEnd - controlIntervalDurations[interval];
            let firstPoll = 0, endPoll = controllerCallDeltas.length;
            while (firstPoll < endPoll) {
                const middle = (firstPoll + endPoll) >>> 1;
                if (normalized[middle].at - first.at < intervalStart + 1) firstPoll = middle + 1;
                else endPoll = middle;
            }
            let afterLastPoll = 0;
            endPoll = controllerCallDeltas.length;
            while (afterLastPoll < endPoll) {
                const middle = (afterLastPoll + endPoll) >>> 1;
                if (normalized[middle + 1].at - first.at <= intervalEnd - 1) afterLastPoll = middle + 1;
                else endPoll = middle;
            }
            if (firstPoll < afterLastPoll && positiveCallPrefix[afterLastPoll] > positiveCallPrefix[firstPoll]) {
                controlIntervalTimelineConsistent = false;
                break;
            }
        }
    }
    const syncEvidenceFitsTimeline = readSyncMs => {
        let minimumResidual = 0;
        const initial = readSyncMs(normalized[0]);
        for (const sample of normalized) {
            const syncMs = readSyncMs(sample);
            const residual = (syncMs - initial) - (sample.at - normalized[0].at);
            if (!withinTolerance(residual - minimumResidual, 1) ||
                syncMs > sample.at - sample.since + 1) return false;
            minimumResidual = Math.min(minimumResidual, residual);
        }
        return true;
    };
    let controllerSyncEvidenceConsistent = !controllerSyncEvidenceAvailable ? null : controllerSyncDeltas.every((value, index) =>
        value <= normalized[index + 1].at - normalized[index].at + 1) &&
        controllerSyncMs <= normalized.at(-1).at - normalized[0].at + 1 &&
        syncEvidenceFitsTimeline(sample => sample.controller.syncMs) &&
        !(normalized[0].controller.calls === 0 && normalized[0].controller.syncMs > 1);
    const encoderSyncMs = delta({ counterStart, counterEnd }, 'encoder.syncMs');
    const encoderSyncDeltas = normalized.slice(1).map((sample, index) =>
        sample.encoder && normalized[index].encoder ? sample.encoder.syncMs - normalized[index].encoder.syncMs : null);
    const encoderPublicationDeltas = normalized.slice(1).map((sample, index) =>
        sample.encoder && normalized[index].encoder ? sample.encoder.publications - normalized[index].encoder.publications : null);
    const encoderSyncEvidenceAvailable = encoderSyncMs !== null && encoderSyncDeltas.every(Number.isFinite);
    const encoderSyncEvidenceConsistent = !encoderSyncEvidenceAvailable ? null :
        encoderSyncDeltas.every((value, index) => value <= normalized[index + 1].at - normalized[index].at + 1) &&
        encoderSyncMs <= normalized.at(-1).at - normalized[0].at + 1 &&
        syncEvidenceFitsTimeline(sample => sample.encoder.syncMs) &&
        !(normalized[0].encoder.publications === 0 && normalized[0].encoder.syncMs > 1) &&
        encoderPublicationDeltas.every((value, index) => value !== 0 || encoderSyncDeltas[index] === 0);
    let controllerExecutionTimestampsConsistent = true;
    let earliestExecutionCompletion = 0;
    let earliestExecutionCorrection = 0;
    for (const observation of controllerExecutionObservations) {
        const relativeAt = observation.at - first.at;
        const adjustedDuration = observation.durationMs - earliestExecutionCorrection;
        const serialEarliest = earliestExecutionCompletion + adjustedDuration;
        const earliest = Math.max(relativeAt - 0.5, serialEarliest);
        earliestExecutionCorrection = earliest === serialEarliest
            ? (serialEarliest - earliestExecutionCompletion) - adjustedDuration : 0;
        if (earliest > relativeAt + 0.5) controllerExecutionTimestampsConsistent = false;
        earliestExecutionCompletion = earliest;
    }
    const executionDeadline = last.at - first.at;
    const executionDeadlineTolerance = Number.EPSILON * Math.max(1, executionDeadline, earliestExecutionCompletion) * 4;
    if (earliestExecutionCompletion > executionDeadline + executionDeadlineTolerance) {
        controllerExecutionTimestampsConsistent = false;
    }
    let executionAssignmentConsistent = true;
    let executionAssignmentUnknown = false;
    const executionAssignmentUnknownPolls = Array(controllerCallDeltas.length).fill(false);
    const markExecutionAssignmentUnknown = polls => {
        executionAssignmentUnknown = true;
        if (controllerExecutionUncertaintyNeeded === null) {
            controllerExecutionUncertaintyNeeded = 'Call identifiers or higher-resolution timestamps to resolve ambiguous execution ordering with partial cadence evidence.';
        }
        for (const poll of polls) {
            if (Number.isSafeInteger(poll) && poll >= 0 && poll < executionAssignmentUnknownPolls.length) {
                executionAssignmentUnknownPolls[poll] = true;
            }
        }
    };
    let controllerExecutionMatches = controllerExecutionObservations.map(() => null);
    let controllerExecutionUncertaintyNeeded = null;
    let intervalCallResiduals = controllerCallDeltas.map(value => Number.isFinite(value) ? value : null);
    const completeControllerExecution = controllerCalls !== null && controllerExecution?.length === controllerCalls;
    let inferredFirstCallPoll = null;
    let inferredFirstCallBoundary = null;
    let fallbackOpeningPredecessorRange = null;
    if (controlIntervalTimelineConsistent !== null) {
        const totalCalls = controllerCalls;
        let oneShort = oneShortControlIntervalSeries;
        const complete = totalCalls !== null && totalCalls > 0 && events.controlIntervalMs.length === totalCalls;
        if (oneShort && !complete) {
            const inferredOpeningOffset = (controlIntervalTimes[0] - first.at) - controlIntervalDurations[0];
            let openingAdjustmentMinimumMs = cadenceTimestampAdjustmentMinimumMs;
            let openingAdjustmentMaximumMs = cadenceTimestampAdjustmentMaximumMs;
            for (const residual of intervalResiduals) {
                openingAdjustmentMinimumMs = Math.max(openingAdjustmentMinimumMs, residual - 0.5);
                openingAdjustmentMaximumMs = Math.min(openingAdjustmentMaximumMs, residual + 0.5);
            }
            let openingOmissionFeasible = openingAdjustmentMinimumMs <= openingAdjustmentMaximumMs &&
                inferredOpeningOffset + openingAdjustmentMaximumMs > 0 &&
                controlIntervalTimes[0] - first.at + openingAdjustmentMaximumMs - (intervalResiduals[0] ?? 0) >= 0;
            let openingPollCapacityInfeasible = false;
            if (openingOmissionFeasible && controllerCallEvidenceAvailable) {
                const inferredLocation = timestampLocationForRoundingRange(
                    inferredOpeningOffset + openingAdjustmentMinimumMs,
                    inferredOpeningOffset + openingAdjustmentMaximumMs, normalized);
                if (inferredLocation.boundary === null && inferredLocation.pollIndex >= 0 &&
                    inferredLocation.pollIndex < intervalBuckets.length) {
                    const poll = inferredLocation.pollIndex;
                    const pollCalls = controllerCallDeltas[poll];
                    const interiorIntervals = intervalBuckets[poll].count - (boundaryIntervalCounts[poll + 1] ?? 0);
                    if (Number.isSafeInteger(pollCalls) && interiorIntervals + 1 > pollCalls) {
                        openingOmissionFeasible = false;
                        openingPollCapacityInfeasible = true;
                    }
                }
                let intervalCursor = 0;
                for (let boundary = 1; openingOmissionFeasible && boundary < normalized.length; boundary++) {
                    while (intervalCursor < controlIntervalTimes.length &&
                        controlIntervalTimes[intervalCursor] < normalized[boundary].at) intervalCursor++;
                    const sample = normalized[boundary];
                    const callsThrough = sample.controller?.calls === undefined || normalized[0].controller?.calls === undefined
                        ? null : sample.controller.calls - normalized[0].controller.calls;
                    const missingBefore = inferredLocation.boundary === null
                        ? inferredLocation.pollIndex < boundary : inferredLocation.boundary < boundary;
                    const missingAtBoundary = inferredLocation.boundary === boundary;
                    const requiredLeft = callsThrough === null ? null : callsThrough - intervalCursor - Number(missingBefore);
                    const boundaryCalls = boundaryIntervalCounts[boundary] + Number(missingAtBoundary);
                    if (!Number.isSafeInteger(requiredLeft) || requiredLeft < 0 || requiredLeft > boundaryCalls) {
                        openingOmissionFeasible = false;
                        openingPollCapacityInfeasible = true;
                    }
                }
            }
            if (!openingOmissionFeasible) {
                if (openingPollCapacityInfeasible) {
                    fallbackOpeningPredecessorRange = {
                        minimum: inferredOpeningOffset + openingAdjustmentMinimumMs,
                        maximum: inferredOpeningOffset + openingAdjustmentMaximumMs
                    };
                }
                oneShortControlIntervalSeries = false;
                oneShort = false;
                cadenceTimestampAdjustmentMinimumMs = -0.5;
                cadenceTimestampAdjustmentMaximumMs = 0.5;
            }
        }
        const partialFirstCallStartMinimumMs = !complete && !oneShort && controllerCallEvidenceAvailable &&
            controlIntervalTimes.length > 0
            ? fallbackOpeningPredecessorRange?.minimum ??
                controlIntervalTimes[0] - first.at - controlIntervalDurations[0] - 0.5 : null;
        const partialFirstCallStartMaximumMs = partialFirstCallStartMinimumMs === null ? null :
            fallbackOpeningPredecessorRange?.maximum ?? partialFirstCallStartMinimumMs + 1;
        if (!complete && !oneShort && partialFirstCallStartMaximumMs < 0) {
            const initialCalls = normalized[0].controller?.calls;
            const initialSyncMs = normalized[0].controller?.syncMs;
            const minimumFeasibleStart = Math.max(first.since - first.at - 1,
                Number.isFinite(initialSyncMs) ? first.since - first.at + initialSyncMs - 1 : -Infinity);
            if (initialCalls === 0 || partialFirstCallStartMaximumMs < minimumFeasibleStart) {
                controlIntervalTimelineConsistent = false;
            }
        }
        if (complete || oneShort) {
            const intervalsBeforeBoundary = Array(normalized.length).fill(0);
            let intervalCursor = 0;
            for (let boundary = 1; boundary < normalized.length; boundary++) {
                while (intervalCursor < controlIntervalTimes.length && controlIntervalTimes[intervalCursor] < normalized[boundary].at) {
                    intervalCursor++;
                }
                intervalsBeforeBoundary[boundary] = intervalCursor;
            }
            if (complete || oneShort) {
                for (const residual of intervalResiduals) {
                    cadenceTimestampAdjustmentMinimumMs = Math.max(cadenceTimestampAdjustmentMinimumMs, residual - 0.5);
                    cadenceTimestampAdjustmentMaximumMs = Math.min(cadenceTimestampAdjustmentMaximumMs, residual + 0.5);
                }
                if (cadenceTimestampAdjustmentMinimumMs > cadenceTimestampAdjustmentMaximumMs) {
                    controlIntervalTimelineConsistent = false;
                    cadenceTimestampAdjustmentMinimumMs = -0.5;
                    cadenceTimestampAdjustmentMaximumMs = 0.5;
                }
            }
            if (oneShort) {
                missingFirstCallOffsetMs = (controlIntervalTimes[0] - first.at) - controlIntervalDurations[0];
                missingFirstCallMinimumOffsetMs = missingFirstCallOffsetMs + cadenceTimestampAdjustmentMinimumMs;
                missingFirstCallMaximumOffsetMs = missingFirstCallOffsetMs + cadenceTimestampAdjustmentMaximumMs;
                missingFirstCallLocation = timestampLocationForRoundingRange(
                    missingFirstCallMinimumOffsetMs, missingFirstCallMaximumOffsetMs, normalized);
                const feasibleStart = missingFirstCallMaximumOffsetMs > 0;
                if (!feasibleStart) controlIntervalTimelineConsistent = false;
            }
            if (oneShort && missingFirstCallOffsetMs !== null) {
                const inferredLocation = missingFirstCallLocation;
                inferredFirstCallPoll = inferredLocation.pollIndex;
                inferredFirstCallBoundary = inferredLocation.boundary;
                if (inferredLocation.boundary === null) {
                    missingFirstCallInteriorCounts[inferredLocation.pollIndex] = 1;
                } else {
                    missingFirstCallBoundaryCounts[inferredLocation.boundary] = 1;
                }
            }
            for (let boundary = 1; boundary < normalized.length; boundary++) {
                const sample = normalized[boundary];
                const callsThrough = sample.controller?.calls === undefined || normalized[0].controller?.calls === undefined
                    ? null : sample.controller.calls - normalized[0].controller.calls;
                const missingBefore = oneShort && (missingFirstCallLocation.boundary === null
                    ? missingFirstCallLocation.pollIndex < boundary
                    : missingFirstCallLocation.boundary < boundary) ? 1 : 0;
                const requiredLeft = callsThrough === null ? null : callsThrough - intervalsBeforeBoundary[boundary] - missingBefore;
                const boundaryCalls = boundaryIntervalCounts[boundary] + missingFirstCallBoundaryCounts[boundary];
                if (!Number.isSafeInteger(requiredLeft) || requiredLeft < 0 || requiredLeft > boundaryCalls) {
                    controlIntervalTimelineConsistent = false;
                } else {
                    boundaryRequiredLeftCounts[boundary] = requiredLeft;
                }
            }
            const intervalCandidatePolls = controlIntervalTimes.map((_, index) => {
                const boundary = intervalBoundaryIndexByEvent[index];
                if (boundary === null) return intervalPollAssignments[index];
                const requiredLeft = boundaryRequiredLeftCounts[boundary];
                if (!Number.isSafeInteger(requiredLeft)) return null;
                const ordinal = boundaryIntervalOrdinalByEvent[index] +
                    Number(oneShort && missingFirstCallLocation.boundary === boundary);
                const poll = ordinal < requiredLeft ? boundary - 1 : boundary;
                if (complete || oneShort) {
                    const eventOffset = controlIntervalTimes[index] - first.at;
                    const eventResidual = intervalResiduals[index] ?? 0;
                    const minimumCompletion = eventOffset + cadenceTimestampAdjustmentMinimumMs - eventResidual;
                    const maximumCompletion = eventOffset + cadenceTimestampAdjustmentMaximumMs - eventResidual;
                    const boundaryOffset = normalized[boundary].at - first.at;
                    if (maximumCompletion < boundaryOffset && poll !== boundary - 1 ||
                        minimumCompletion > boundaryOffset && poll !== boundary) {
                        controlIntervalTimelineConsistent = false;
                    }
                }
                return poll;
            });
            const candidatePolls = (index, inferred) => {
                const location = inferred ? missingFirstCallLocation : timestampLocation(controlIntervalTimes[index], normalized);
                if (location.boundary === null) return [location.pollIndex];
                const boundary = location.boundary;
                if (!(complete || oneShort)) return [boundary - 1, boundary]
                    .filter(poll => poll >= 0 && poll < controllerCallDeltas.length);
                const requiredLeft = boundaryRequiredLeftCounts[boundary];
                if (inferred && !Number.isSafeInteger(requiredLeft)) return [];
                const poll = inferred ? (requiredLeft > 0 ? boundary - 1 : boundary) : intervalCandidatePolls[index];
                return Number.isSafeInteger(poll) && poll >= 0 && poll < controllerCallDeltas.length ? [poll] : [];
            };
            if (complete || oneShort) {
                const baseAdjustmentMinimumMs = cadenceTimestampAdjustmentMinimumMs;
                const baseAdjustmentMaximumMs = cadenceTimestampAdjustmentMaximumMs;
                if (oneShort) {
                    cadenceTimestampAdjustmentMinimumMs = Math.max(cadenceTimestampAdjustmentMinimumMs,
                        -missingFirstCallOffsetMs);
                }
                for (let boundary = 1; boundary < normalized.length; boundary++) {
                    const boundaryOffset = normalized[boundary].at - first.at;
                    for (const index of boundaryIntervalIndices[boundary]) {
                        const poll = intervalCandidatePolls[index];
                        if (poll !== boundary - 1 && poll !== boundary) continue;
                        const eventOffset = controlIntervalTimes[index] - first.at;
                        const eventResidual = intervalResiduals[index] ?? 0;
                        const adjustmentAtBoundary = boundaryOffset - eventOffset + eventResidual;
                        if (poll === boundary - 1) {
                            cadenceTimestampAdjustmentMaximumMs = Math.min(cadenceTimestampAdjustmentMaximumMs, adjustmentAtBoundary);
                        } else {
                            cadenceTimestampAdjustmentMinimumMs = Math.max(cadenceTimestampAdjustmentMinimumMs, adjustmentAtBoundary);
                        }
                    }
                    if (oneShort && missingFirstCallLocation.boundary === boundary) {
                        const inferredPoll = boundaryRequiredLeftCounts[boundary] > 0 ? boundary - 1 : boundary;
                        const adjustmentAtBoundary = boundaryOffset - missingFirstCallOffsetMs;
                        if (inferredPoll === boundary - 1) {
                            cadenceTimestampAdjustmentMaximumMs = Math.min(cadenceTimestampAdjustmentMaximumMs, adjustmentAtBoundary);
                        } else {
                            cadenceTimestampAdjustmentMinimumMs = Math.max(cadenceTimestampAdjustmentMinimumMs, adjustmentAtBoundary);
                        }
                    }
                }
                if (cadenceTimestampAdjustmentMinimumMs > cadenceTimestampAdjustmentMaximumMs) {
                    controlIntervalTimelineConsistent = false;
                    cadenceTimestampAdjustmentMinimumMs = baseAdjustmentMinimumMs;
                    cadenceTimestampAdjustmentMaximumMs = baseAdjustmentMaximumMs;
                }
                if (oneShort) {
                    missingFirstCallMinimumOffsetMs = missingFirstCallOffsetMs + cadenceTimestampAdjustmentMinimumMs;
                    missingFirstCallMaximumOffsetMs = missingFirstCallOffsetMs + cadenceTimestampAdjustmentMaximumMs;
                    if (missingFirstCallMaximumOffsetMs <= 0) controlIntervalTimelineConsistent = false;
                }
                if (complete) {
                    const firstCallStartOffset = (controlIntervalTimes[0] - first.at) - controlIntervalDurations[0];
                    const initialCalls = normalized[0].controller?.calls;
                    const initialSyncMs = normalized[0].controller?.syncMs;
                    if (initialCalls === 0) {
                        controlIntervalTimelineConsistent = false;
                    } else {
                        const minimumFeasibleStart = Math.max(first.since - first.at - 1,
                            Number.isFinite(initialSyncMs) ? first.since - first.at + initialSyncMs - 1 : -Infinity);
                        cadenceTimestampAdjustmentMinimumMs = Math.max(cadenceTimestampAdjustmentMinimumMs,
                            minimumFeasibleStart - firstCallStartOffset);
                        cadenceTimestampAdjustmentMaximumMs = Math.min(cadenceTimestampAdjustmentMaximumMs,
                            -firstCallStartOffset);
                        if (cadenceTimestampAdjustmentMinimumMs > cadenceTimestampAdjustmentMaximumMs) {
                            controlIntervalTimelineConsistent = false;
                        }
                    }
                }
            }
            const tieFitsPoll = (polls, observation, candidate) => {
                let unknown = false;
                const observationOffset = observation.at - first.at;
                let minimumCompletion, maximumCompletion, cadenceCapacity = Infinity;
                if (candidate.inferred) {
                    minimumCompletion = Math.max(missingFirstCallMinimumOffsetMs, observationOffset - 0.5);
                    maximumCompletion = Math.min(missingFirstCallMaximumOffsetMs, observationOffset + 0.5);
                } else {
                    const eventOffset = controlIntervalTimes[candidate.index] - first.at;
                    const eventResidual = intervalResiduals[candidate.index] ?? 0;
                    minimumCompletion = Math.max(eventOffset + cadenceTimestampAdjustmentMinimumMs - eventResidual,
                        observationOffset - 0.5);
                    maximumCompletion = Math.min(eventOffset + cadenceTimestampAdjustmentMaximumMs - eventResidual,
                        observationOffset + 0.5);
                }
                if (minimumCompletion > maximumCompletion) return false;
                for (const poll of polls) {
                    const calls = controllerCallDeltas[poll], sync = controllerSyncDeltas[poll];
                    if (!Number.isSafeInteger(calls) || !Number.isFinite(sync)) {
                        unknown = true;
                        continue;
                    }
                    const pollStartOffset = normalized[poll].at - first.at;
                    const pollEndOffset = normalized[poll + 1].at - first.at;
                    if (maximumCompletion < pollStartOffset || minimumCompletion > pollEndOffset) continue;
                    let capacity = Math.max(0, Math.min(maximumCompletion, pollEndOffset) - pollStartOffset);
                    if (!candidate.inferred) {
                        const intervalEndOffset = adjustedCadenceCompletionOffset(candidate.index);
                        const intervalStartOffset = intervalEndOffset - controlIntervalDurations[candidate.index];
                        const overlap = Math.max(0, Math.min(intervalEndOffset, pollEndOffset) -
                            Math.max(intervalStartOffset, pollStartOffset));
                        capacity = Math.min(capacity, overlap);
                    }
                    if (calls > 0 && observation.durationMs <= sync + 1 && observation.durationMs <= capacity + 1) return true;
                }
                return unknown ? null : false;
            };
            const resolveInferredTie = (observation, inferred, recorded) => {
                if (!controllerCallEvidenceAvailable || !controllerSyncEvidenceAvailable) return null;
                const inferredFits = tieFitsPoll(candidatePolls(inferred.index, true), observation, inferred);
                const recordedFits = tieFitsPoll(candidatePolls(recorded.index, false), observation, recorded);
                if (inferredFits === true && recordedFits === false) return 'inferred';
                if (recordedFits === true && inferredFits === false) return 'recorded';
                return null;
            };
            const pollCadenceCapacity = Array(controllerCallDeltas.length).fill(0);
            const cadenceCapacityByIndex = Array(controlIntervalTimes.length).fill(null);
            for (let index = 0; index < controlIntervalTimes.length; index++) {
                const polls = candidatePolls(index, false);
                if (polls.length !== 1) continue;
                const poll = polls[0];
                const pollStart = normalized[poll].at - first.at;
                const pollEnd = normalized[poll + 1].at - first.at;
                const intervalEnd = adjustedCadenceCompletionOffset(index);
                const intervalStart = intervalEnd - controlIntervalDurations[index];
                const capacity = Math.max(0, Math.min(intervalEnd, pollEnd) - Math.max(intervalStart, pollStart));
                cadenceCapacityByIndex[index] = capacity;
                pollCadenceCapacity[poll] += capacity;
            }
            const inferredPolls = oneShort ? candidatePolls(-1, true) : [];
            const inferredCadenceCapacity = inferredPolls.length === 1
                ? Math.max(0, Math.min(missingFirstCallMaximumOffsetMs,
                    normalized[inferredPolls[0] + 1].at - first.at) - (normalized[inferredPolls[0]].at - first.at))
                : null;
            if (inferredPolls.length === 1) pollCadenceCapacity[inferredPolls[0]] += inferredCadenceCapacity;
            completeCadenceCapacityMs = pollCadenceCapacity.reduce((sum, capacity) => sum + capacity, 0);
            const priorPollUsage = controllerCallDeltas.map(() => ({ count: 0, durationMs: 0, cadenceCapacityMs: 0 }));
            let priorMatchesProcessed = 0;
            const includePriorMatches = priorMatches => {
                while (priorMatchesProcessed < priorMatches.length) {
                    const index = priorMatchesProcessed++;
                    const match = priorMatches[index];
                    if (match === null || match === undefined) continue;
                    const assignedPolls = match === -1 ? candidatePolls(-1, true) : candidatePolls(match, false);
                    if (assignedPolls.length === 1) {
                        const usage = priorPollUsage[assignedPolls[0]];
                        usage.count++;
                        usage.durationMs += controllerExecutionObservations[index].durationMs;
                        usage.cadenceCapacityMs += match === -1 ? inferredCadenceCapacity : cadenceCapacityByIndex[match];
                    }
                }
            };
            const candidateFitsPoll = (poll, observation, intervalIndex) => {
                const calls = controllerCallDeltas[poll], sync = controllerSyncDeltas[poll];
                if (!Number.isSafeInteger(calls) || !Number.isFinite(sync)) return null;
                const usage = priorPollUsage[poll];
                const count = usage.count + 1;
                const duration = usage.durationMs + observation.durationMs;
                const cadenceCapacity = cadenceCapacityByIndex[intervalIndex];
                if (cadenceCapacity === null) return null;
                const remainingCapacity = pollCadenceCapacity[poll] - usage.cadenceCapacityMs - cadenceCapacity;
                return observation.durationMs <= cadenceCapacity + 1 && count <= calls && duration <= sync + 1 &&
                    sync - duration <= remainingCapacity + 1 &&
                    (count !== calls || Math.abs(duration - sync) <= 1);
            };
            let recordedTieCandidateChecks = 0;
            let recordedTieSearchExhausted = false;
            const recordedTieCandidateChecksLimit = Math.max(1024,
                8 * (controllerExecutionObservations.length + controlIntervalTimes.length));
            const resolveRecordedTie = (observation, current, following, priorMatches, maximumSkip, expected, expectedIndex) => {
                if (maximumSkip < 1) return null;
                if (recordedTieSearchExhausted) return null;
                if (!controllerCallEvidenceAvailable || !controllerSyncEvidenceAvailable) return null;
                includePriorMatches(priorMatches);
                const currentPolls = candidatePolls(current.index, false);
                const followingPolls = candidatePolls(following.index, false);
                if (currentPolls.length !== 1 || followingPolls.length !== 1) return null;
                const currentFits = candidateFitsPoll(currentPolls[0], observation, current.index);
                const followingFits = candidateFitsPoll(followingPolls[0], observation, following.index);
                if (currentFits === false) {
                    for (let skip = 1; skip <= maximumSkip; skip++) {
                        if (recordedTieCandidateChecks >= recordedTieCandidateChecksLimit) {
                            recordedTieSearchExhausted = true;
                            controllerExecutionUncertaintyNeeded = 'Execution completion identifiers or higher-resolution timestamps to resolve tied candidates within the bounded reconciliation budget.';
                            markExecutionAssignmentUnknown(pollsForLocation(
                                timestampLocation(observation.at, normalized), normalized.length));
                            return null;
                        }
                        recordedTieCandidateChecks++;
                        const candidate = expected[expectedIndex + skip];
                        if (!candidate || candidate.inferred || candidate.at !== observation.at - first.at) break;
                        const polls = candidatePolls(candidate.index, false);
                        if (polls.length === 1 && candidateFitsPoll(polls[0], observation, candidate.index) === true) return skip;
                    }
                }
                if (currentFits === true && followingFits === true && currentPolls[0] === followingPolls[0] &&
                    controllerExecutionObservations.length < controlIntervalTimes.length &&
                    controlIntervalDurations[current.index] > controlIntervalDurations[following.index] &&
                    observation.durationMs <= controlIntervalDurations[following.index] + 1) return 1;
                return null;
            };
            const inferredFirstRange = oneShort ? { at: missingFirstCallOffsetMs,
                minimumAt: missingFirstCallMinimumOffsetMs, maximumAt: missingFirstCallMaximumOffsetMs } : null;
            const executionMatches = matchExecutionObservations(controllerExecutionObservations, controlIntervalTimes,
                controlIntervalDurations, inferredFirstRange, first.at, complete || oneShort,
                resolveInferredTie, resolveRecordedTie);
            if (executionMatches === null) {
                controllerExecutionTimestampsConsistent = false;
            } else {
                controllerExecutionMatches = executionMatches;
            }
        } else {
            const executionMatches = matchExecutionObservations(controllerExecutionObservations, controlIntervalTimes,
                controlIntervalDurations, null, first.at, false);
            if (executionMatches === null) controllerExecutionTimestampsConsistent = false;
            else controllerExecutionMatches = executionMatches;
        }
        if (!complete && !oneShort && controllerCallEvidenceAvailable && controlIntervalTimes.length) {
            const executionByInterval = Array(controlIntervalTimes.length).fill(null);
            for (let executionIndex = 0; executionIndex < controllerExecutionMatches.length; executionIndex++) {
                const match = controllerExecutionMatches[executionIndex];
                if (Number.isSafeInteger(match) && match >= 0) executionByInterval[match] = executionIndex;
            }
            for (let index = 0; index < controlIntervalTimes.length; index++) {
                const at = controlIntervalTimes[index];
                const predecessorAt = (at - first.at) - controlIntervalDurations[index];
                const assignedExecution = executionByInterval[index];
                if (Math.abs(predecessorAt - (at - first.at)) > 1 || assignedExecution === null ||
                    controllerExecutionObservations[assignedExecution].at !== at) continue;
                const candidate = assignedExecution + 1;
                if (candidate < controllerExecutionMatches.length && controllerExecutionMatches[candidate] === null &&
                    controllerExecutionObservations[candidate].at === at &&
                    controllerExecutionObservations[candidate].durationMs <= controlIntervalDurations[index] + 1) {
                    controllerExecutionMatches[assignedExecution] = null;
                    controllerExecutionMatches[candidate] = index;
                    executionByInterval[index] = candidate;
                }
            }
            const addCompletion = (completions, at, polls) => {
                const key = Math.floor(at);
                if (!completions.has(key)) completions.set(key, new Map());
                const bucket = completions.get(key);
                if (!bucket.has(at)) bucket.set(at, new Set());
                for (const poll of polls) bucket.get(at).add(poll);
            };
            const hasNearbyCompletion = (completions, at, polls) => {
                for (const key of [Math.floor(at - 1), Math.floor(at), Math.floor(at + 1)]) {
                    const bucket = completions.get(key);
                    if (!bucket) continue;
                    for (const [knownAt, knownPolls] of bucket) {
                        if (Math.abs(knownAt - at) <= 1 && polls.some(poll => knownPolls.has(poll))) return true;
                    }
                }
                return false;
            };
            const addExecutionCompletion = (completions, at, index, polls) => {
                const key = Math.floor(at);
                if (!completions.has(key)) completions.set(key, new Map());
                const bucket = completions.get(key);
                if (!bucket.has(at)) bucket.set(at, new Map());
                const knownPolls = bucket.get(at);
                for (const poll of polls) {
                    if (!knownPolls.has(poll)) knownPolls.set(poll, { first: index, last: index });
                    else knownPolls.get(poll).last = index;
                }
            };
            const hasEarlierExecutionCompletion = (completions, at, polls, beforeIndex) => {
                for (const key of [Math.floor(at - 1), Math.floor(at), Math.floor(at + 1)]) {
                    const bucket = completions.get(key);
                    if (!bucket) continue;
                    for (const [knownAt, knownPolls] of bucket) {
                        if (Math.abs(knownAt - at) > 1) continue;
                        if (polls.some(poll => knownPolls.has(poll) && knownPolls.get(poll).first < beforeIndex)) return true;
                    }
                }
                return false;
            };
            const hasLaterExecutionCompletion = (completions, at, polls, afterIndex) => {
                for (const key of [Math.floor(at - 1), Math.floor(at), Math.floor(at + 1)]) {
                    const bucket = completions.get(key);
                    if (!bucket) continue;
                    for (const [knownAt, knownPolls] of bucket) {
                        if (knownAt !== at) continue;
                        if (polls.some(poll => knownPolls.has(poll) && knownPolls.get(poll).last > afterIndex)) return true;
                    }
                }
                return false;
            };
            const cadenceCompletions = new Map();
            const predecessorCompletions = new Map();
            const executionCompletions = new Map();
            const definiteExecutionCallsByPoll = Array(controllerCallDeltas.length).fill(0);
            for (let index = 0; index < controllerExecutionObservations.length; index++) {
                if (controllerExecutionMatches[index] !== null) continue;
                const observation = controllerExecutionObservations[index];
                const location = controllerExecutionLocations[index];
                const polls = pollsForLocation(location, normalized.length).filter(poll => {
                    const calls = controllerCallDeltas[poll], sync = controllerSyncDeltas[poll];
                    const boundaryCalls = boundaryIntervalCounts[poll + 1] ?? 0;
                    const interiorCadenceCalls = intervalBuckets[poll].count - boundaryCalls;
                    return (!Number.isSafeInteger(calls) || calls > interiorCadenceCalls) &&
                        (!Number.isFinite(sync) || observation.durationMs <= sync + 1);
                });
                addExecutionCompletion(executionCompletions, observation.at - first.at, index, polls);
                if (polls.length === 1) definiteExecutionCallsByPoll[polls[0]]++;
            }
            for (let index = 0; index < controlIntervalTimes.length; index++) {
                const at = controlIntervalTimes[index] - first.at;
                const predecessorAt = at - controlIntervalDurations[index];
                const location = index === 0 && fallbackOpeningPredecessorRange !== null
                    ? timestampLocationForRoundingRange(fallbackOpeningPredecessorRange.minimum,
                        fallbackOpeningPredecessorRange.maximum, normalized)
                    : timestampLocationForRoundingRange(predecessorAt - 0.5, predecessorAt + 0.5, normalized);
                const polls = pollsForLocation(location, normalized.length);
                const assignedExecution = executionByInterval[index];
                const hasUnoccupiedCallCapacity = location.boundary !== null ||
                    location.pollIndex >= 0 && location.pollIndex < controllerCallDeltas.length &&
                    controllerCallDeltas[location.pollIndex] > intervalBuckets[location.pollIndex].count +
                        definiteExecutionCallsByPoll[location.pollIndex] + missingFirstCallInteriorCounts[location.pollIndex];
                const ambiguousLaterTie = predecessorAt > 0.5 && !hasUnoccupiedCallCapacity && location.boundary === null &&
                    hasLaterExecutionCompletion(executionCompletions, predecessorAt, polls, assignedExecution ?? -1);
                if (ambiguousLaterTie) markExecutionAssignmentUnknown([location.pollIndex]);
                const openingPredecessorNeedsAccounting = index === 0 && normalized[0].controller?.calls === 0 &&
                    predecessorAt <= 0.5 && partialFirstCallStartMaximumMs >= 0;
                if ((predecessorAt > 0.5 || openingPredecessorNeedsAccounting) && !ambiguousLaterTie &&
                    !hasNearbyCompletion(cadenceCompletions, predecessorAt, polls) &&
                    !hasEarlierExecutionCompletion(executionCompletions, predecessorAt, polls,
                        assignedExecution ?? Infinity) &&
                    !hasNearbyCompletion(predecessorCompletions, predecessorAt, polls)) {
                    if (location.boundary === null) {
                        if (location.pollIndex >= 0 && location.pollIndex < missingFirstCallInteriorCounts.length) {
                            missingFirstCallInteriorCounts[location.pollIndex]++;
                        }
                    } else {
                        missingFirstCallBoundaryCounts[location.boundary]++;
                        partialPredecessorBoundaryCounts[location.boundary]++;
                        partialPredecessorBoundaryPolls[location.boundary].push(polls);
                    }
                    addCompletion(predecessorCompletions, predecessorAt, polls);
                }
                const boundary = intervalBoundaryIndexByEvent[index];
                const completionPolls = boundary === null ? [intervalPollAssignments[index]] :
                    [boundary - 1, boundary].filter(poll => {
                        if (poll < 0 || poll >= controllerCallDeltas.length) return false;
                        const calls = controllerCallDeltas[poll];
                        const interiorCadenceCalls = intervalBuckets[poll].count - (boundaryIntervalCounts[poll + 1] ?? 0);
                        const occupiedCalls = interiorCadenceCalls + definiteExecutionCallsByPoll[poll] +
                            missingFirstCallInteriorCounts[poll];
                        return !Number.isSafeInteger(calls) || calls > occupiedCalls;
                    });
                addCompletion(cadenceCompletions, at, completionPolls);
            }
        }
        for (let i = 0; i < controllerExecutionMatches.length; i++) {
            const match = controllerExecutionMatches[i];
            const observation = controllerExecutionObservations[i];
            if (observation.at - first.at + 0.5 < observation.durationMs ||
                match !== null && match >= 0 && observation.durationMs > controlIntervalDurations[match] + 1) {
                controllerExecutionTimestampsConsistent = false;
            }
        }
        if (totalCalls !== null && events.controlIntervalMs.length > totalCalls) {
            controlIntervalTimelineConsistent = false;
        } else if (totalCalls !== null) {
            let observedBeforeSample = 0;
            let observationIndex = 0;
            intervalCallResiduals = [];
            for (let i = 1; i < normalized.length; i++) {
                const sample = normalized[i], bucket = intervalBuckets[i - 1];
                const elapsedMs = sample.at - normalized[i - 1].at;
                while (observationIndex < events.controlIntervalMs.length &&
                    timestamp(events.controlIntervalMs[observationIndex].at) < sample.at) {
                    observedBeforeSample++;
                    observationIndex++;
                }
                const callsThroughSample = sample.controller?.calls === undefined || normalized[0].controller?.calls === undefined
                    ? null : sample.controller.calls - normalized[0].controller.calls;
                const predecessorDefinitelyCounted = partialFirstCallStartMinimumMs !== null &&
                    partialFirstCallStartMinimumMs > 0 &&
                    partialFirstCallStartMaximumMs < sample.at - first.at;
                const callsDelta = sample.controller?.calls === undefined || normalized[i - 1].controller?.calls === undefined
                    ? null : sample.controller.calls - normalized[i - 1].controller.calls;
                const boundaryEvents = boundaryIntervalCounts[i];
                const missingFirstCallBeforeSample = oneShort && (missingFirstCallLocation.boundary === null
                    ? missingFirstCallLocation.pollIndex < i
                    : missingFirstCallLocation.boundary < i);
                const missingFirstCallAtBoundary = oneShort && missingFirstCallLocation.boundary === i;
                const missingFirstCallAllowance = Number(missingFirstCallBeforeSample || missingFirstCallAtBoundary);
                const missingFirstCallThrough = Number(missingFirstCallBeforeSample);
                const interiorEvents = bucket.count - boundaryEvents + missingFirstCallInteriorCounts[i - 1];
                const requiredLeftCalls = callsThroughSample === null ? null :
                    callsThroughSample - observedBeforeSample - missingFirstCallThrough;
                if (callsThroughSample === null || callsDelta === null ||
                    observedBeforeSample + missingFirstCallThrough > callsThroughSample ||
                    predecessorDefinitelyCounted && callsThroughSample < observedBeforeSample + 1 ||
                    (complete || oneShort) && callsThroughSample > observedBeforeSample + boundaryEvents + missingFirstCallAllowance ||
                    interiorEvents > callsDelta ||
                    bucket.durationMs > elapsedMs + bucket.maximumMs + 1) controlIntervalTimelineConsistent = false;
                if (complete || oneShort) {
                    const boundaryCallCount = boundaryEvents + missingFirstCallBoundaryCounts[i];
                    if (!Number.isSafeInteger(requiredLeftCalls) || requiredLeftCalls < 0 || requiredLeftCalls > boundaryCallCount) {
                        controlIntervalTimelineConsistent = false;
                    } else {
                        boundaryRequiredLeftCounts[i] = requiredLeftCalls;
                    }
                }
                intervalCallResiduals.push(callsDelta === null ? null : callsDelta - interiorEvents);
            }
        }
    }
    const intervalExecutionIndexes = Array(controlIntervalTimes.length).fill(null);
    let inferredExecutionIndex = null;
    let inferredExecutionPolls = null;
    let inferredExecutionMinimumOffsetMs = null;
    let inferredExecutionMaximumOffsetMs = null;
    for (let i = 0; i < controllerExecutionMatches.length; i++) {
        const match = controllerExecutionMatches[i];
        if (match === -1) {
            inferredExecutionIndex = i;
            if (missingFirstCallOffsetMs === null) {
                controllerExecutionTimestampsConsistent = false;
            } else {
                const inferredLocation = missingFirstCallLocation;
                const observationOffset = controllerExecutionObservations[i].at - first.at;
                inferredExecutionMinimumOffsetMs = Math.max(missingFirstCallMinimumOffsetMs, observationOffset - 0.5);
                inferredExecutionMaximumOffsetMs = Math.min(missingFirstCallMaximumOffsetMs, observationOffset + 0.5);
                const actualPolls = pollsForOffsetRange(inferredExecutionMinimumOffsetMs,
                    inferredExecutionMaximumOffsetMs, normalized);
                const inferredPolls = pollsForLocation(inferredLocation, normalized.length);
                inferredExecutionPolls = actualPolls.filter(poll => inferredPolls.includes(poll));
                if (inferredExecutionMinimumOffsetMs > inferredExecutionMaximumOffsetMs ||
                    inferredExecutionPolls.length === 0) controllerExecutionTimestampsConsistent = false;
            }
        } else if (Number.isSafeInteger(match) && match >= 0) {
            intervalExecutionIndexes[match] = i;
        }
    }
    const sameTimestampDurations = new Map();
    const addSameTimestampDuration = (at, durationMs) => {
        let group = sameTimestampDurations.get(at);
        if (!group) {
            group = { totalDurationMs: 0, correction: 0, longestDurationMs: 0 };
            sameTimestampDurations.set(at, group);
        }
        const adjusted = durationMs - group.correction;
        const next = group.totalDurationMs + adjusted;
        group.correction = (next - group.totalDurationMs) - adjusted;
        group.totalDurationMs = next;
        group.longestDurationMs = Math.max(group.longestDurationMs, durationMs);
    };
    for (let intervalIndex = 0; intervalIndex < controlIntervalTimes.length; intervalIndex++) {
        const executionIndex = intervalExecutionIndexes[intervalIndex];
        const durationMs = executionIndex === null ? controlIntervalDurations[intervalIndex] :
            controllerExecutionObservations[executionIndex].durationMs;
        addSameTimestampDuration(controlIntervalTimes[intervalIndex], durationMs);
    }
    for (let index = 0; index < controllerExecutionMatches.length; index++) {
        const match = controllerExecutionMatches[index];
        if (match !== null && match !== -1) continue;
        const at = controllerExecutionObservations[index].at;
        if (sameTimestampDurations.has(at)) addSameTimestampDuration(at, controllerExecutionObservations[index].durationMs);
    }
    for (const group of sameTimestampDurations.values()) {
        if (!withinTolerance(group.totalDurationMs - group.longestDurationMs, 1)) {
            controllerExecutionTimestampsConsistent = false;
        }
    }
    const executionAssigned = controllerExecutionObservations.map(() => false);
    const executionPollAssignments = controllerExecutionObservations.map(() => null);
    const boundaryExecutionItems = Array.from({ length: normalized.length }, () => []);
    const addExecutionDuration = (bucket, durationMs) => {
        const adjusted = durationMs - bucket.durationCorrectionMs;
        const next = bucket.durationMs + adjusted;
        bucket.durationCorrectionMs = (next - bucket.durationMs) - adjusted;
        bucket.durationMs = next;
    };
    const assignExecution = (executionIndex, pollIndex) => {
        if (executionIndex === null || executionIndex === undefined || executionAssigned[executionIndex]) return;
        if (pollIndex < 0 || pollIndex >= controllerExecutionBuckets.length) {
            executionAssignmentConsistent = false;
            return;
        }
        const observation = controllerExecutionObservations[executionIndex];
        const bucket = controllerExecutionBuckets[pollIndex];
        bucket.count++;
        addExecutionDuration(bucket, observation.durationMs);
        executionAssigned[executionIndex] = true;
        executionPollAssignments[executionIndex] = pollIndex;
    };
    const standaloneExecutionFitsPoll = (executionIndex, pollIndex) => {
        if (!Number.isSafeInteger(pollIndex) || pollIndex < 0 || pollIndex >= controllerCallDeltas.length) return false;
        const observation = controllerExecutionObservations[executionIndex];
        const minimumCompletion = observation.at - first.at - 0.5;
        const maximumCompletion = observation.at - first.at + 0.5;
        const pollStart = normalized[pollIndex].at - first.at;
        const pollEnd = normalized[pollIndex + 1].at - first.at;
        if (maximumCompletion < pollStart || minimumCompletion > pollEnd) return false;
        const capacity = Math.max(0, Math.min(maximumCompletion, pollEnd) - pollStart);
        return observation.durationMs <= capacity + 1;
    };
    let standaloneExecutionPollCapacityConsistent = true;
    const standaloneBoundaryExecutions = Array.from({ length: normalized.length }, () => []);
    for (let i = 0; i < controllerExecutionObservations.length; i++) {
        const observation = controllerExecutionObservations[i];
        if (observation.at - first.at + 0.5 < observation.durationMs) controllerExecutionTimestampsConsistent = false;
        const match = controllerExecutionMatches[i];
        if (match !== null && match >= 0) {
            if (intervalBoundaryIndexByEvent[match] === null) assignExecution(i, intervalPollAssignments[match]);
        } else if (match === -1) {
            if (inferredFirstCallBoundary === null && inferredExecutionPolls?.length === 1) {
                assignExecution(i, inferredExecutionPolls[0]);
            }
        } else {
            const location = controllerExecutionLocations[i];
            if (location.boundary !== null) {
                standaloneBoundaryExecutions[location.boundary].push(i);
            } else {
                const pollIndex = location.pollIndex;
                if (controllerCallEvidenceAvailable &&
                    (!Number.isSafeInteger(intervalCallResiduals[pollIndex]) || intervalCallResiduals[pollIndex] <= 0)) {
                    executionAssignmentConsistent = false;
                } else if (controllerCallEvidenceAvailable) {
                    intervalCallResiduals[pollIndex]--;
                }
                assignExecution(i, pollIndex);
            }
        }
    }
    let residualPrefix = 0, maximumResidualPrefix = 0, callPrefix = 0, executionPrefix = 0;
    const residualRanges = new Map([[0, { minimum: 0, maximum: 0 }]]);
    const resetResidualRun = () => {
        residualPrefix = 0;
        maximumResidualPrefix = 0;
        callPrefix = 0;
        executionPrefix = 0;
        residualRanges.clear();
        residualRanges.set(0, { minimum: 0, maximum: 0 });
    };
    const commitResidualPoll = poll => {
        if (!controllerSyncEvidenceAvailable || !controllerCallEvidenceAvailable) return;
        if (executionAssignmentUnknownPolls[poll]) {
            resetResidualRun();
            return;
        }
        const callDelta = controllerCallDeltas[poll];
        const syncDelta = controllerSyncDeltas[poll];
        const bucket = controllerExecutionBuckets[poll];
        residualPrefix += syncDelta - bucket.durationMs;
        callPrefix += callDelta;
        executionPrefix += bucket.count;
        const unobservedCalls = callPrefix - executionPrefix;
        if (!Number.isSafeInteger(unobservedCalls) || unobservedCalls < 0 ||
            maximumResidualPrefix - residualPrefix > 1 && !withinTolerance(maximumResidualPrefix - residualPrefix, 1)) {
            controllerSyncEvidenceConsistent = false;
            return;
        }
        const range = residualRanges.get(unobservedCalls);
        if (range) {
            range.minimum = Math.min(range.minimum, residualPrefix);
            range.maximum = Math.max(range.maximum, residualPrefix);
            if (!withinTolerance(range.maximum - range.minimum, 1)) controllerSyncEvidenceConsistent = false;
        } else {
            residualRanges.set(unobservedCalls, { minimum: residualPrefix, maximum: residualPrefix });
        }
        maximumResidualPrefix = Math.max(maximumResidualPrefix, residualPrefix);
    };
    const cumulativeSplitFeasible = (poll, executionCount, executionDuration) => {
        if (!controllerSyncEvidenceAvailable || !controllerCallEvidenceAvailable ||
            executionAssignmentUnknownPolls[poll]) return true;
        const callDelta = controllerCallDeltas[poll];
        const syncDelta = controllerSyncDeltas[poll];
        const bucket = controllerExecutionBuckets[poll];
        const nextResidual = residualPrefix + syncDelta - bucket.durationMs - executionDuration;
        const nextUnobservedCalls = callPrefix + callDelta - executionPrefix - bucket.count - executionCount;
        if (!Number.isSafeInteger(nextUnobservedCalls) || nextUnobservedCalls < 0 ||
            maximumResidualPrefix - nextResidual > 1 && !withinTolerance(maximumResidualPrefix - nextResidual, 1)) return false;
        const range = residualRanges.get(nextUnobservedCalls);
        return !range || withinTolerance(Math.max(range.maximum, nextResidual) - Math.min(range.minimum, nextResidual), 1);
    };
    for (let boundary = 1; boundary < normalized.length; boundary++) {
        if (!controllerCallEvidenceAvailable) continue;
        const items = boundaryExecutionItems[boundary];
        const adjacentPolls = [boundary - 1, boundary]
            .filter(poll => poll >= 0 && poll < controllerCallDeltas.length);
        if (missingFirstCallBoundaryCounts[boundary]) {
            for (let index = 0; index < missingFirstCallBoundaryCounts[boundary]; index++) {
                const oneShortInferred = inferredFirstCallBoundary === boundary && index === 0;
                items.push({ inferred: true, oneShortInferred, executionIndex: oneShortInferred ? inferredExecutionIndex : null,
                    durationMs: oneShortInferred && inferredExecutionIndex !== null
                        ? controllerExecutionObservations[inferredExecutionIndex].durationMs : null,
                    allowedPolls: oneShortInferred ? inferredExecutionPolls ?? adjacentPolls :
                        partialPredecessorBoundaryPolls[boundary][index] ?? adjacentPolls });
            }
        }
        for (const intervalIndex of boundaryIntervalIndices[boundary]) {
            const executionIndex = intervalExecutionIndexes[intervalIndex];
            items.push({ intervalIndex, executionIndex, durationMs: executionIndex === null ? null :
                controllerExecutionObservations[executionIndex].durationMs, allowedPolls: adjacentPolls });
        }
        if (partialPredecessorBoundaryCounts[boundary] && items.length > partialPredecessorBoundaryCounts[boundary]) {
            markExecutionAssignmentUnknown(adjacentPolls);
        }
        if (standaloneBoundaryExecutions[boundary].length) {
            const cadenceItems = items.filter(item => item.intervalIndex !== undefined);
            const cadenceIsOrdered = cadenceItems.every(item => item.executionIndex !== null && item.executionIndex !== undefined);
            if (cadenceItems.length && items.some(item => item.inferred) ||
                standaloneBoundaryExecutions[boundary].length && cadenceItems.length && !cadenceIsOrdered) {
                const leftIndex = boundary - 1, rightIndex = boundary;
                const requiredCalls = items.length + standaloneBoundaryExecutions[boundary].length;
                const leftExists = leftIndex >= 0 && leftIndex < controllerCallDeltas.length;
                const rightExists = rightIndex >= 0 && rightIndex < controllerCallDeltas.length;
                const leftCapacity = leftExists ? intervalCallResiduals[leftIndex] : 0;
                const rightCapacity = rightExists ? intervalCallResiduals[rightIndex] : 0;
                const leftKnown = !leftExists || Number.isSafeInteger(leftCapacity);
                const rightKnown = !rightExists || Number.isSafeInteger(rightCapacity);
                const standaloneBoundaryItems = standaloneBoundaryExecutions[boundary].map(executionIndex => ({
                    executionIndex, durationMs: controllerExecutionObservations[executionIndex].durationMs,
                    allowedPolls: pollsForLocation(controllerExecutionLocations[executionIndex], normalized.length)
                        .filter(poll => standaloneExecutionFitsPoll(executionIndex, poll))
                }));
                const leftOnly = items.filter(item => item.allowedPolls.includes(leftIndex) &&
                    !item.allowedPolls.includes(rightIndex)).length + standaloneBoundaryItems.filter(item =>
                    item.allowedPolls.includes(leftIndex) && !item.allowedPolls.includes(rightIndex)).length;
                const rightOnly = items.filter(item => item.allowedPolls.includes(rightIndex) &&
                    !item.allowedPolls.includes(leftIndex)).length + standaloneBoundaryItems.filter(item =>
                    item.allowedPolls.includes(rightIndex) && !item.allowedPolls.includes(leftIndex)).length;
                const impossibleCallAssignment = items.some(item => !item.allowedPolls.includes(leftIndex) &&
                    !item.allowedPolls.includes(rightIndex)) || standaloneBoundaryItems.some(item =>
                    !item.allowedPolls.includes(leftIndex) && !item.allowedPolls.includes(rightIndex));
                const insufficientCalls = impossibleCallAssignment || leftKnown && rightKnown &&
                    (leftCapacity < leftOnly || rightCapacity < rightOnly ||
                        leftCapacity < requiredCalls && rightCapacity < requiredCalls - leftCapacity);
                const executionDurations = [...items, ...standaloneBoundaryItems]
                    .filter(item => item.executionIndex !== null && item.executionIndex !== undefined)
                    .map(item => ({ durationMs: item.durationMs, allowedPolls: item.allowedPolls }));
                const leftSync = !leftExists ? 0 : Number.isFinite(controllerSyncDeltas[leftIndex])
                    ? controllerSyncDeltas[leftIndex] - controllerExecutionBuckets[leftIndex].durationMs : null;
                const rightSync = !rightExists ? 0 : Number.isFinite(controllerSyncDeltas[rightIndex])
                    ? controllerSyncDeltas[rightIndex] - controllerExecutionBuckets[rightIndex].durationMs : null;
                const impossibleExecution = executionDurations.some(item => item.allowedPolls.every(poll => {
                    const calls = intervalCallResiduals[poll];
                    const syncDelta = controllerSyncDeltas[poll];
                    const sync = Number.isFinite(syncDelta) ? syncDelta - controllerExecutionBuckets[poll].durationMs : null;
                    return Number.isSafeInteger(calls) && calls <= 0 || Number.isFinite(sync) && item.durationMs > sync + 1;
                }));
                const syncRoundingAllowance = Number(leftExists) + Number(rightExists);
                let boundaryExecutionDuration = 0, boundaryExecutionCorrection = 0;
                for (const item of executionDurations) {
                    const adjustedDuration = item.durationMs - boundaryExecutionCorrection;
                    const nextDuration = boundaryExecutionDuration + adjustedDuration;
                    boundaryExecutionCorrection = (nextDuration - boundaryExecutionDuration) - adjustedDuration;
                    boundaryExecutionDuration = nextDuration;
                }
                const insufficientSync = Number.isFinite(leftSync) && Number.isFinite(rightSync) &&
                    boundaryExecutionDuration > leftSync + rightSync + syncRoundingAllowance;
                if (insufficientCalls || impossibleExecution || insufficientSync) executionAssignmentConsistent = false;
                else markExecutionAssignmentUnknown(adjacentPolls);
                commitResidualPoll(leftIndex);
                continue;
            }
            for (const executionIndex of standaloneBoundaryExecutions[boundary]) {
                items.push({ executionIndex, durationMs: controllerExecutionObservations[executionIndex].durationMs,
                    allowedPolls: pollsForLocation(controllerExecutionLocations[executionIndex], normalized.length), standalone: true });
            }
            if (cadenceItems.length && cadenceIsOrdered && !items.some(item => item.inferred)) {
                items.sort((a, b) => a.executionIndex - b.executionIndex);
            }
        }
        if (items.length === 0) {
            commitResidualPoll(boundary - 1);
            continue;
        }
        const prefixExecutionCounts = [0];
        const prefixExecutionDurations = [0];
        let prefixExecutionCorrection = 0;
        for (const item of items) {
            const isObserved = item.executionIndex !== null && item.executionIndex !== undefined;
            prefixExecutionCounts.push(prefixExecutionCounts.at(-1) + Number(isObserved));
            const adjustedDuration = (isObserved ? item.durationMs : 0) - prefixExecutionCorrection;
            const nextDuration = prefixExecutionDurations.at(-1) + adjustedDuration;
            prefixExecutionCorrection = (nextDuration - prefixExecutionDurations.at(-1)) - adjustedDuration;
            prefixExecutionDurations.push(nextDuration);
        }
        const leftIndex = boundary - 1;
        const rightIndex = boundary;
        let minimumSplit = 0;
        let maximumSplit = items.length;
        const feasibleItemPolls = items.map(item => ({
            left: item.allowedPolls.includes(leftIndex) &&
                (!item.standalone || standaloneExecutionFitsPoll(item.executionIndex, leftIndex)),
            right: item.allowedPolls.includes(rightIndex) &&
                (!item.standalone || standaloneExecutionFitsPoll(item.executionIndex, rightIndex))
        }));
        for (let index = 0; index < items.length; index++) {
            const { left: canLeft, right: canRight } = feasibleItemPolls[index];
            if (!canLeft && !canRight) {
                maximumSplit = -1;
                break;
            }
            if (canLeft && !canRight) minimumSplit = Math.max(minimumSplit, index + 1);
            if (canRight && !canLeft) maximumSplit = Math.min(maximumSplit, index);
        }
        if (boundaryRequiredLeftCounts[boundary] !== null) {
            minimumSplit = Math.max(minimumSplit, boundaryRequiredLeftCounts[boundary]);
            maximumSplit = Math.min(maximumSplit, boundaryRequiredLeftCounts[boundary]);
        }
        let chosenSplit = null;
        let locallyFeasibleSplitFound = false;
        for (let split = maximumSplit; split >= minimumSplit; split--) {
            const leftCalls = split;
            const rightCalls = items.length - split;
            if (!Number.isSafeInteger(intervalCallResiduals[leftIndex]) || intervalCallResiduals[leftIndex] < leftCalls ||
                rightCalls > 0 && (!Number.isSafeInteger(intervalCallResiduals[rightIndex]) || intervalCallResiduals[rightIndex] < rightCalls)) continue;
            const sides = [
                { index: leftIndex, calls: leftCalls, count: prefixExecutionCounts[split], duration: prefixExecutionDurations[split], finalized: true },
                { index: rightIndex, calls: rightCalls, count: prefixExecutionCounts.at(-1) - prefixExecutionCounts[split],
                    duration: prefixExecutionDurations.at(-1) - prefixExecutionDurations[split], finalized: false }
            ];
            const feasible = sides.every(side => {
                if (side.calls === 0) return true;
                const callDelta = controllerCallDeltas[side.index];
                const syncDelta = controllerSyncDeltas[side.index];
                const bucket = controllerExecutionBuckets[side.index];
                const count = bucket.count + side.count;
                const duration = bucket.durationMs + side.duration;
                return Number.isSafeInteger(callDelta) && count <= callDelta &&
                    (!controllerSyncEvidenceAvailable || Number.isFinite(syncDelta) && duration <= syncDelta + 1 &&
                        (count !== callDelta || Math.abs(duration - syncDelta) <= 1)) &&
                    (!side.finalized || !completeControllerExecution || count === callDelta);
            });
            if (feasible) locallyFeasibleSplitFound = true;
            if (feasible && cumulativeSplitFeasible(leftIndex, prefixExecutionCounts[split],
                prefixExecutionDurations[split])) {
                chosenSplit = split;
                break;
            }
        }
        if (chosenSplit === null) {
            if (items.some(item => item.intervalIndex !== undefined || item.inferred)) controlIntervalTimelineConsistent = false;
            if (items.some(item => item.executionIndex !== null && item.executionIndex !== undefined)) {
                executionAssignmentConsistent = false;
            }
            if (locallyFeasibleSplitFound && controllerSyncEvidenceAvailable && controllerCallEvidenceAvailable) {
                controllerSyncEvidenceConsistent = false;
            }
            commitResidualPoll(leftIndex);
            continue;
        }
        for (let index = 0; index < items.length; index++) {
            const item = items[index];
            const pollIndex = index < chosenSplit ? leftIndex : rightIndex;
            intervalCallResiduals[pollIndex]--;
            if (item.intervalIndex !== undefined) intervalPollAssignments[item.intervalIndex] = pollIndex;
            if (item.oneShortInferred) inferredFirstCallPoll = pollIndex;
            if (item.executionIndex !== null && item.executionIndex !== undefined) assignExecution(item.executionIndex, pollIndex);
        }
        commitResidualPoll(leftIndex);
    }
    const oneShortCadenceAssigned = oneShortControlIntervalSeries && controllerCalls !== null &&
        controlIntervalTimes.length === controllerCalls - 1 &&
        Number.isSafeInteger(inferredFirstCallPoll);
    let matchedCadenceCapacityConsistent = true;
    for (let index = 0; index < intervalExecutionIndexes.length; index++) {
        const executionIndex = intervalExecutionIndexes[index];
        const poll = intervalPollAssignments[index];
        if (executionIndex === null || !Number.isSafeInteger(poll)) continue;
        const intervalEndOffset = adjustedCadenceCompletionOffset(index);
        const intervalStartOffset = intervalEndOffset - controlIntervalDurations[index];
        const pollStartOffset = normalized[poll].at - first.at;
        const pollEndOffset = normalized[poll + 1].at - first.at;
        const overlap = Math.max(0, Math.min(intervalEndOffset, pollEndOffset) -
            Math.max(intervalStartOffset, pollStartOffset));
        if (controllerExecutionObservations[executionIndex].durationMs > overlap + 1) {
            matchedCadenceCapacityConsistent = false;
            break;
        }
    }
    if (inferredExecutionIndex !== null && Number.isSafeInteger(inferredFirstCallPoll)) {
        const poll = inferredFirstCallPoll;
        const pollStartOffset = normalized[poll].at - first.at;
        const pollEndOffset = normalized[poll + 1].at - first.at;
        const minimumCompletion = inferredExecutionMinimumOffsetMs;
        const maximumCompletion = inferredExecutionMaximumOffsetMs;
        if (minimumCompletion === null || maximumCompletion === null || minimumCompletion > maximumCompletion ||
            maximumCompletion < pollStartOffset || minimumCompletion > pollEndOffset) {
            controllerExecutionTimestampsConsistent = false;
            matchedCadenceCapacityConsistent = false;
        } else {
            const capacity = Math.max(0, Math.min(maximumCompletion, pollEndOffset) - pollStartOffset);
            if (controllerExecutionObservations[inferredExecutionIndex].durationMs > capacity + 1) {
                matchedCadenceCapacityConsistent = false;
            }
        }
    }
    for (let index = 0; index < controllerExecutionObservations.length; index++) {
        const poll = executionPollAssignments[index];
        if (controllerExecutionMatches[index] === null && Number.isSafeInteger(poll) &&
            !standaloneExecutionFitsPoll(index, poll)) standaloneExecutionPollCapacityConsistent = false;
    }
    if (!matchedCadenceCapacityConsistent || !standaloneExecutionPollCapacityConsistent) {
        controllerSyncEvidenceConsistent = false;
    }
    if (controllerSyncEvidenceAvailable && executionAssigned.some(Boolean)) {
        let residualPrefix = 0, maximumResidualPrefix = 0;
        for (let poll = 0; poll < controllerSyncDeltas.length; poll++) {
            if (executionAssignmentUnknownPolls[poll]) {
                residualPrefix = 0;
                maximumResidualPrefix = 0;
                continue;
            }
            residualPrefix += controllerSyncDeltas[poll] - controllerExecutionBuckets[poll].durationMs;
            if (residualPrefix - maximumResidualPrefix < -1) {
                controllerSyncEvidenceConsistent = false;
                break;
            }
            maximumResidualPrefix = Math.max(maximumResidualPrefix, residualPrefix);
        }
    }
    if (controllerSyncEvidenceAvailable && controllerExecutionObservations.length > 0) {
        let executionDurationMs = 0, correction = 0;
        for (const observation of controllerExecutionObservations) {
            const adjusted = observation.durationMs - correction;
            const next = executionDurationMs + adjusted;
            correction = (next - executionDurationMs) - adjusted;
            executionDurationMs = next;
        }
        if (executionDurationMs > controllerSyncMs + 1 || completeControllerExecution &&
            controllerCalls === controllerExecutionObservations.length && Math.abs(executionDurationMs - controllerSyncMs) > 1) {
            controllerSyncEvidenceConsistent = false;
        }
    }
    if (controllerSyncEvidenceConsistent !== false && controllerCallEvidenceAvailable &&
        (controlIntervalTimes.length === controllerCalls || oneShortCadenceAssigned) &&
        controlIntervalTimelineConsistent === true &&
        intervalPollAssignments.every(Number.isSafeInteger)) {
        const pollCallCounts = Array(normalized.length - 1).fill(0);
        for (let index = 0; index < intervalPollAssignments.length; index++) {
            const poll = intervalPollAssignments[index];
            pollCallCounts[poll]++;
        }
        if (oneShortCadenceAssigned) {
            const poll = inferredFirstCallPoll;
            pollCallCounts[poll]++;
        }
        for (let poll = 0; poll < pollCallCounts.length;) {
            const calls = controllerCallDeltas[poll], syncMs = controllerSyncDeltas[poll];
            if (calls !== pollCallCounts[poll] || !Number.isFinite(syncMs)) {
                poll++;
                continue;
            }
            if (calls === 0 && syncMs > 1) {
                controllerSyncEvidenceConsistent = false;
                break;
            }
            let spanCalls = calls;
            let spanSyncMs = syncMs;
            let spanElapsedMs = normalized[poll + 1].at - normalized[poll].at;
            let spanExecutionMs = controllerExecutionBuckets[poll].durationMs;
            let spanExecutionCount = controllerExecutionBuckets[poll].count;
            let next = poll + 1;
            while (next < pollCallCounts.length && controllerCallDeltas[next] === pollCallCounts[next] &&
                Number.isFinite(controllerSyncDeltas[next])) {
                spanCalls += controllerCallDeltas[next];
                spanSyncMs += controllerSyncDeltas[next];
                spanElapsedMs += normalized[next + 1].at - normalized[next].at;
                spanExecutionMs += controllerExecutionBuckets[next].durationMs;
                spanExecutionCount += controllerExecutionBuckets[next].count;
                if (controllerCallDeltas[next] === 0 && controllerSyncDeltas[next] > 1) {
                    controllerSyncEvidenceConsistent = false;
                    break;
                }
                next++;
            }
            if (controllerSyncEvidenceConsistent === false) break;
            if (spanSyncMs > spanElapsedMs + 1 || spanExecutionMs > spanSyncMs + 1 ||
                spanExecutionCount === spanCalls && Math.abs(spanExecutionMs - spanSyncMs) > 1) {
                controllerSyncEvidenceConsistent = false;
                break;
            }
            poll = next;
        }
    }
    let unobservedCadenceCapacityConsistent = true;
    const oneShortCadenceAvailable = oneShortControlIntervalSeries && controllerCalls !== null &&
        controlIntervalTimes.length === controllerCalls - 1 &&
        Number.isSafeInteger(inferredFirstCallPoll);
    if (controllerCallEvidenceAvailable && controllerSyncEvidenceAvailable && controllerCalls !== null &&
        controlIntervalTimelineConsistent === true) {
        const cadencePollCallCounts = Array(controllerCallDeltas.length).fill(0);
        const unobservedCadenceMs = Array(controllerCallDeltas.length).fill(0);
        for (let index = 0; index < intervalExecutionIndexes.length; index++) {
            const poll = intervalPollAssignments[index];
            if (!Number.isSafeInteger(poll)) continue;
            cadencePollCallCounts[poll]++;
            if (intervalExecutionIndexes[index] === null) {
                const intervalEndOffset = adjustedCadenceCompletionOffset(index);
                const intervalStartOffset = intervalEndOffset - controlIntervalDurations[index];
                const pollStartOffset = normalized[poll].at - first.at;
                const pollEndOffset = normalized[poll + 1].at - first.at;
                const overlap = Math.max(0, Math.min(intervalEndOffset, pollEndOffset) -
                    Math.max(intervalStartOffset, pollStartOffset));
                unobservedCadenceMs[poll] += overlap;
            }
        }
        if (oneShortCadenceAvailable) {
            const poll = inferredFirstCallPoll;
            cadencePollCallCounts[poll]++;
            if (inferredExecutionIndex === null) {
                const pollStartOffset = normalized[poll].at - first.at;
                const pollEndOffset = normalized[poll + 1].at - first.at;
                const feasibleEnd = Math.max(pollStartOffset,
                    Math.min(pollEndOffset, missingFirstCallMaximumOffsetMs));
                unobservedCadenceMs[poll] += feasibleEnd - pollStartOffset;
            }
        }
        let residualPrefix = 0, maximumResidualPrefix = 0;
        let capacityResidualPrefix = 0, minimumCapacityResidualPrefix = 0;
        unobservedCadenceCapacityConsistent = controllerExecutionBuckets.every((bucket, index) => {
            if (controllerCallDeltas[index] !== cadencePollCallCounts[index] || executionAssignmentUnknownPolls[index]) {
                residualPrefix = 0;
                maximumResidualPrefix = 0;
                capacityResidualPrefix = 0;
                minimumCapacityResidualPrefix = 0;
                return true;
            }
            const residual = controllerSyncDeltas[index] - bucket.durationMs;
            residualPrefix += residual;
            capacityResidualPrefix += residual - unobservedCadenceMs[index];
            const consistent = residualPrefix - maximumResidualPrefix >= -1 &&
                capacityResidualPrefix - minimumCapacityResidualPrefix <= 1;
            maximumResidualPrefix = Math.max(maximumResidualPrefix, residualPrefix);
            minimumCapacityResidualPrefix = Math.min(minimumCapacityResidualPrefix, capacityResidualPrefix);
            return consistent;
        });
        if (!unobservedCadenceCapacityConsistent) controllerSyncEvidenceConsistent = false;
    }
    if (controllerCallEvidenceAvailable && controllerSyncEvidenceAvailable &&
        (completeControlIntervalSeries || oneShortControlIntervalSeries) &&
        controlIntervalTimelineConsistent === true &&
        (!Number.isFinite(completeCadenceCapacityMs) || controllerSyncMs > completeCadenceCapacityMs + 1)) {
        unobservedCadenceCapacityConsistent = false;
        controllerSyncEvidenceConsistent = false;
    }
    const executionCapacityConsistent = executionAssignmentUnknown || !controllerCallEvidenceAvailable || !controllerSyncEvidenceAvailable ? null :
        controllerExecutionBuckets.every((bucket, index) => {
            const completeBucket = bucket.count === controllerCallDeltas[index];
            return bucket.count <= controllerCallDeltas[index] && bucket.durationMs <= controllerSyncDeltas[index] + 1 &&
                (!completeControllerExecution || completeBucket) &&
                (!completeBucket || Math.abs(bucket.durationMs - controllerSyncDeltas[index]) <= 1);
        }) && matchedCadenceCapacityConsistent && standaloneExecutionPollCapacityConsistent &&
        unobservedCadenceCapacityConsistent;
    let controllerExecutionConsistent = null;
    if (controllerExecution?.length > 0) {
        if (controllerCalls !== null && controllerExecution.length > controllerCalls ||
            !executionAssignmentConsistent || !controllerExecutionTimestampsConsistent) {
            controllerExecutionConsistent = false;
        } else if (executionAssignmentUnknown || !controllerCallEvidenceAvailable || !controllerSyncEvidenceAvailable) {
            controllerExecutionConsistent = null;
        } else {
            let totalExecutionMs = 0, totalExecutionCorrection = 0;
            for (const durationMs of controllerExecutionDurations) {
                const adjustedDuration = durationMs - totalExecutionCorrection;
                const nextDuration = totalExecutionMs + adjustedDuration;
                totalExecutionCorrection = (nextDuration - totalExecutionMs) - adjustedDuration;
                totalExecutionMs = nextDuration;
            }
            controllerExecutionConsistent = executionCapacityConsistent && totalExecutionMs <= controllerSyncMs + 1 &&
                (!completeControllerExecution || Math.abs(totalExecutionMs - controllerSyncMs) <= 1);
        }
    }
    const rollingStallsComplete = normalized.every(sample => Array.isArray(sample.stalls));
    const observedStallEvents = [...stalls.values()].filter(event => {
        const at = timestamp(event.at);
        return event.delayMs > 1000 && at > first.at && at <= last.at;
    }).sort((a, b) => timestamp(a.at) - timestamp(b.at) || a.delayMs - b.delayMs);
    const rollingDelayConsistent = !rollingStallsComplete || Number.isFinite(rollingStallDelayMs(observedStalls));
    let stallEvidenceInconsistent = false;
    if (counterStart.has('stallCount')) {
        let eventIndex = 0;
        for (let i = 1; i < normalized.length; i++) {
            const previousSample = normalized[i - 1];
            const sample = normalized[i];
            let intervalEvents = 0;
            while (eventIndex < observedStallEvents.length && timestamp(observedStallEvents[eventIndex].at) <= sample.at) {
                intervalEvents++;
                eventIndex++;
            }
            if (intervalEvents > sample.stallCount - previousSample.stallCount) {
                stallEvidenceInconsistent = true;
                break;
            }
        }
    }
    if (controlIntervalDurations !== null) {
        let correction = 0;
        const windowEndOffset = measuredSeconds * 1000;
        for (let index = 0; index < controlIntervalDurations.length; index++) {
            const completionOffset = completeControlIntervalSeries || oneShortControlIntervalSeries
                ? adjustedCadenceCompletionOffset(index) : controlIntervalTimes[index] - first.at;
            const intervalStart = completionOffset - controlIntervalDurations[index];
            const coveredDuration = Math.max(0, Math.min(windowEndOffset, completionOffset) - Math.max(0, intervalStart));
            const adjustedDuration = coveredDuration - correction;
            const nextDuration = measuredControlIntervalDurationMs + adjustedDuration;
            correction = (nextDuration - measuredControlIntervalDurationMs) - adjustedDuration;
            measuredControlIntervalDurationMs = nextDuration;
        }
        if (measuredControlIntervalDurationMs > windowEndOffset + 1) controlIntervalTimelineConsistent = false;
    }
    return { w, from, to, durationSeconds, expectedSamples, revision, samples: normalized, measuredSeconds, coverage,
        samplePollFraction, pollSamples: [...pollRepresentatives.values()].map(value => value.sample).sort((a, b) => a.at - b.at),
        coveredPolls: pollRepresentatives.size, counters: { counterStart, counterEnd }, stalls: observedStalls,
        rollingStallsComplete, rollingDelayConsistent, stallEvidenceInconsistent, workloadFrom, workloadTo, workloadScopeMatchesSamples,
        controlIntervalDurations, measuredControlIntervalDurationMs, controlIntervalTimelineConsistent, controllerExecutionConsistent,
        controllerSyncEvidenceConsistent, controllerExecutionUncertaintyNeeded, oneShortControlIntervalSeries,
        encoderSyncEvidenceConsistent };
}

function delta(counters, name) {
    const before = counters.counterStart.get(name), after = counters.counterEnd.get(name);
    return before === undefined || after === undefined ? null : after - before;
}

function rssTrend(samples, first, last) {
    if (samples.length < 4 || last <= first) return null;
    const span = last - first;
    const quarterMedians = Array.from({ length: 4 }, (_, quarter) => {
        const start = first + quarter * span / 4;
        const end = first + (quarter + 1) * span / 4;
        return percentile(samples.filter(sample => sample.at >= start && sample.at <= end)
            .map(sample => sample.rssBytes), 0.5);
    });
    if (quarterMedians.some(value => value === null)) return null;
    return { quarterMediansBytes: quarterMedians, sustainedGrowth: Math.min(quarterMedians[2], quarterMedians[3]) >
        quarterMedians[0] };
}

function rollingStallDelayMs(stalls) {
    let total = 0, correction = 0;
    for (const event of stalls.values()) {
        if (event.delayMs <= 1000) continue;
        const adjusted = event.delayMs - correction;
        const next = total + adjusted;
        correction = (next - total) - adjusted;
        total = next;
    }
    return total;
}

function analyzeCapture(capture) {
    const data = validateCapture(capture);
    const seconds = data.measuredSeconds;
    const calls = delta(data.counters, 'controller.calls');
    const syncMs = delta(data.counters, 'controller.syncMs');
    const publications = delta(data.counters, 'encoder.publications');
    const encoderMs = delta(data.counters, 'encoder.syncMs');
    const cpuTotal = delta(data.counters, 'cpu.totalTicks');
    const cpuIdle = delta(data.counters, 'cpu.idleTicks');
    const nodeErrors = delta(data.counters, 'nodeErrors');
    const fatalErrors = delta(data.counters, 'fatalErrors');
    const stalls = delta(data.counters, 'stallCount');
    const events = capture.events === undefined || capture.events === null ? {} : capture.events;
    const ctrlSamples = events.controllerExecutionMs?.map(observation => observation.durationMs);
    const intervalSamples = data.controlIntervalDurations;
    const loopSamples = events.eventLoopDelayMs;
    const controllerPercentiles = ctrlSamples?.length ? percentiles(ctrlSamples, [0.5, 0.95, 0.99]) : null;
    const cpuReady = cpuTotal > 0 && cpuIdle !== null && cpuIdle <= cpuTotal;
    const rssRows = data.pollSamples.map(sample => ({ at: sample.at, pid: sample.pid, since: sample.since,
        memoryUsage: { rss: sample.rssBytes } }));
    const rssAcceptanceEvidence = rssEvidence(rssRows, data.pollSamples[0].at, data.pollSamples.at(-1).at);
    const rss = rssTrend(data.pollSamples, data.pollSamples[0].at, data.pollSamples.at(-1).at);
    const initialControllerCalls = data.samples[0].controller?.calls ?? null;
    const controlIntervalSamplesExpected = calls === null || calls === 0 ? null :
        initialControllerCalls === 0 ? [calls - 1, calls] : [calls];
    const controlIntervalDurationMs = intervalSamples ? data.measuredControlIntervalDurationMs : null;
    const measuredSpanMs = seconds * 1000;
    const controlIntervalDurationToleranceMs = Number.EPSILON * Math.max(measuredSpanMs, controlIntervalDurationMs ?? 0) * 4;
    const maximumGapSeconds = Math.max(data.samples[0].at - data.from, data.to - data.samples.at(-1).at,
        data.samples.slice(1).reduce((max, sample, i) => Math.max(max, sample.at - data.samples[i].at), 0)) / 1000;
    const controlIntervalReady = intervalSamples?.length > 0 && data.controlIntervalTimelineConsistent === true &&
        controlIntervalSamplesExpected !== null &&
        (intervalSamples.length === calls || data.oneShortControlIntervalSeries && initialControllerCalls === 0 &&
            intervalSamples.length === calls - 1) &&
        controlIntervalDurationMs >= measuredSpanMs * 0.9 - controlIntervalDurationToleranceMs &&
        controlIntervalDurationMs <= measuredSpanMs + 1;
    const controlIntervalP95Ms = controlIntervalReady ? percentile(intervalSamples, 0.95) : null;
    const encoderAvailable = publications !== null || encoderMs !== null;
    const nodeErrorsAvailable = nodeErrors !== null || fatalErrors !== null;
    const stallEvents = [...data.stalls.values()].filter(event => event.delayMs > 1000)
        .sort((a, b) => a.at.localeCompare(b.at) || a.delayMs - b.delayMs);
    const sampledDelayMs = rollingStallDelayMs(data.stalls);
    const rollingDelayConsistent = data.rollingDelayConsistent && Number.isFinite(sampledDelayMs);
    const rollingEvents = data.rollingStallsComplete ? {
        status: rollingDelayConsistent ? 'available' : 'inconsistent', uniqueRecentEvents: stallEvents.length,
        sampledDelayMs: rollingDelayConsistent ? round(sampledDelayMs) : null,
        ...(!rollingDelayConsistent ? { needed: 'The sum of distinct recent stall delays must remain representable as a finite number.' } : {}),
        recentEventsAreCapped: stalls === null || data.stallEvidenceInconsistent ? null : stallEvents.length < stalls
    } : metric(null, 'Rolling stall-event arrays from every performance snapshot.');
    const workloadScopeMatchesSamples = data.workloadScopeMatchesSamples;
    const viewerFraction = workloadScopeMatchesSamples ? data.w.viewerSeconds / seconds : null;

    const report = {
        revision: data.revision,
        from: data.w.from,
        to: data.w.to,
        durationSeconds: round(data.durationSeconds),
        coverage: { samples: data.samples.length, expectedSamples: data.expectedSamples,
            coveredSamplePolls: data.coveredPolls, samplePollFraction: round(data.samplePollFraction),
            expectedSampleIntervalSeconds: data.w.expectedSampleIntervalSeconds,
            revisionPolls: data.w.revisionSamples,
            flagPolls: data.w.flagSamples, measuredSeconds: round(seconds), fraction: round(data.coverage),
            excludedIntervals: [],
            maximumGapSeconds: round(maximumGapSeconds) },
        workload: {
            viewerSeconds: data.w.viewerSeconds,
            viewerFraction: round(viewerFraction),
            evidenceFrom: data.w.workloadFrom,
            evidenceTo: data.w.workloadTo,
            evidenceMatchesMeasuredSamples: workloadScopeMatchesSamples,
            hourBudgetMode: data.w.hourBudgetMode,
            callsPerSecond: calls === null ? metric(null, 'Cumulative Battery + Grid Controller calls counter.')
                : metric(round(calls / seconds)),
            overTierSeconds: data.w.overTierSeconds,
            overTierFraction: data.w.overTierCoverageSeconds
                ? round(data.w.overTierSeconds / data.w.overTierCoverageSeconds) : null,
            overTierCoverageSeconds: data.w.overTierCoverageSeconds
        },
        controller: {
            executionMs: ctrlSamples?.length ? data.controllerExecutionConsistent === false ?
                { value: null, status: 'inconsistent',
                    needed: 'Distinct per-call execution observations must fit serial ordering, call counts, cadence and syncMs evidence.' } : {
                scope: 'observed-samples',
                ...(data.controllerExecutionConsistent === null ? { status: 'unverified',
                    needed: data.controllerExecutionUncertaintyNeeded ??
                        'Cumulative controller call and syncMs counters to reconcile observed execution samples.' } : {}),
                samples: ctrlSamples.length,
                p50: round(controllerPercentiles[0]), p95: round(controllerPercentiles[1]),
                p99: round(controllerPercentiles[2]), max: round(maximum(ctrlSamples))
            } : metric(null, 'Controller per-call duration distribution or event samples; snapshot averages are insufficient.'),
            calls: calls === null ? metric(null, 'Cumulative Battery + Grid Controller calls counter.') : metric(calls),
            syncMsPerSecond: syncMs === null ? metric(null, 'Cumulative Battery + Grid Controller syncMs counter.') :
                data.controllerSyncEvidenceConsistent === false ? { value: null, status: 'inconsistent',
                    needed: 'Controller syncMs deltas must fit elapsed time, process age, cadence capacity and execution spans.' } :
                    metric(round(syncMs / seconds)),
            meanSyncMsPerCall: data.controllerSyncEvidenceConsistent === false ? { value: null, status: 'inconsistent',
                needed: 'Controller syncMs deltas must fit elapsed time, process age, cadence capacity and execution spans.' } :
                calls === null || syncMs === null || calls === 0 ?
                metric(null, 'Cumulative controller call and syncMs deltas with at least one call.') : metric(round(syncMs / calls))
        },
        controlInterval: controlIntervalReady ? {
            samples: intervalSamples.length, expectedSamples: controlIntervalSamplesExpected,
            callCoverage: round(intervalSamples.length / calls),
            durationCoverage: round(controlIntervalDurationMs / measuredSpanMs),
            p95Ms: round(controlIntervalP95Ms),
            maxMs: round(maximum(intervalSamples))
        } : data.controlIntervalTimelineConsistent === false || controlIntervalDurationMs > measuredSpanMs + 1 ? { value: null, status: 'inconsistent',
            needed: 'Chronological control interval observations must agree with completion-time spacing, cumulative call counts and poll spans.' } :
            metric(null, 'Chronological control interval observations must fit adjacent call deltas and poll spans, cover at least 90% of measured elapsed time, and exceed it by no more than 1 ms.'),
        eventLoop: {
            delay: loopSamples?.length ? { scope: 'observed-samples', samples: loopSamples.length,
                p95Ms: round(percentile(loopSamples, 0.95)),
                maxMs: round(maximum(loopSamples)) } : metric(null, 'Event-loop delay event samples or histogram export.'),
            stalls: stalls === null ? { ...metric(null, 'Cumulative stallCount deltas from every performance snapshot.'), rollingEvents } :
                data.stallEvidenceInconsistent || stallEvents.length > stalls ? { value: null, status: 'inconsistent',
                    needed: 'Distinct in-window stall events must not exceed the cumulative stallCount delta in any sample interval.', rollingEvents } : {
                value: stalls, status: 'available', ratePerHour: round(stalls * 3600 / seconds),
                rollingEvents
            }
        },
        cpu: cpuReady ? metric(round(100 * (cpuTotal - cpuIdle) / cpuTotal)) :
            metric(null, 'Cumulative host CPU totalTicks and idleTicks deltas over the same window.'),
        rss: rss ? { status: 'available', quarterMediansBytes: rss.quarterMediansBytes,
            sustainedGrowth: rss.sustainedGrowth, acceptanceCoverage: rssAcceptanceEvidence.valid ? 'complete' : 'insufficient',
            samples: data.pollSamples.length } :
            metric(null, 'At least four process-consistent RSS samples spanning all four quarters.'),
        nodeErrors: {
            status: nodeErrorsAvailable ? nodeErrors !== null && fatalErrors !== null ? 'available' : 'partially-available' : 'unavailable',
            errors: nodeErrors === null ? metric(null, 'Cumulative timestamped node error counter for the window; do not export log text.') : metric(nodeErrors),
            fatals: fatalErrors === null ? metric(null, 'Cumulative timestamped fatal error counter for the window; do not export log text.') : metric(fatalErrors),
            errorsPerHour: nodeErrors === null ? metric(null, 'Cumulative timestamped node error counter for the window.') :
                metric(round(nodeErrors * 3600 / seconds)),
            fatalsPerHour: fatalErrors === null ? metric(null, 'Cumulative timestamped fatal error counter for the window.') :
                metric(round(fatalErrors * 3600 / seconds)),
            errorsPerThousandCalls: nodeErrors === null || calls === null || calls === 0 ?
                metric(null, 'Node error count and cumulative controller calls for the window.') :
                metric(round(1000 * nodeErrors / calls))
        },
        encoder: {
            status: data.encoderSyncEvidenceConsistent === false ? 'inconsistent' :
                encoderAvailable ? (publications !== null && encoderMs !== null ? 'available' : 'partially-available') : 'unavailable',
            publications: publications === null ? metric(null, 'Cumulative gridLiveHighResolution calls counter.') : metric(publications),
            syncMsPerPublication: data.encoderSyncEvidenceConsistent === false ? { value: null, status: 'inconsistent',
                needed: 'Encoder syncMs deltas must not exceed elapsed wall time and publication counters must reconcile.' } :
                publications === null || encoderMs === null ?
                metric(null, 'Cumulative gridLiveHighResolution calls and syncMs deltas; keep grid-stage-timing OFF.') :
                publications > 0 ? metric(round(encoderMs / publications)) :
                    metric(null, 'At least one gridLiveHighResolution publication is needed for ms/publication.'),
            syncMsPerSecond: encoderMs === null ?
                metric(null, 'Cumulative gridLiveHighResolution syncMs counter; keep grid-stage-timing OFF.') :
                data.encoderSyncEvidenceConsistent === false ? { value: null, status: 'inconsistent',
                    needed: 'Encoder syncMs deltas must not exceed elapsed wall time and publication counters must reconcile.' } :
                metric(round(encoderMs / seconds))
        },
        flagState: Object.fromEntries([...REQUIRED_FLAGS].sort().map(key => [key, data.w.flags[key]])),
        interveningRevisions: { status: data.w.interveningRevisions === undefined ? 'unknown' : 'reported',
            shas: [...(data.w.interveningRevisions || [])].sort() },
        confounders: { status: data.w.confounders === undefined ? 'none-reported' : 'reported',
            ids: [...(data.w.confounders || [])].sort() }
    };
    reportInternals.set(report, {
        window: {
            from: data.w.from,
            to: data.w.to,
            revision: { ...data.revision, verified: data.w.revision.verified,
                ...(data.w.revision.post298Verified === undefined ? {} : { post298Verified: data.w.revision.post298Verified }),
                ...(data.w.revision.post298EvidenceSha === undefined ? {} : { post298EvidenceSha: data.w.revision.post298EvidenceSha }) },
            revisionVerified: data.w.revisionVerified,
            flagsVerified: data.w.flagsVerified,
            flagSamples: data.w.flagSamples,
            flags: { ...data.w.flags },
            viewerSeconds: data.w.viewerSeconds,
            hourBudgetMode: data.w.hourBudgetMode,
            ...(data.w.interveningRevisions === undefined ? {} : { interveningRevisions: [...data.w.interveningRevisions] }),
            ...(data.w.confounders === undefined ? {} : { confounders: [...data.w.confounders] })
        },
        durationSeconds: data.durationSeconds,
        sampleCoverage: data.coverage,
        overTierCoverageFraction: workloadScopeMatchesSamples ? data.w.overTierCoverageSeconds / seconds : null,
        syncMs: data.controllerSyncEvidenceConsistent === false ? null : syncMs,
        measuredSeconds: seconds,
        calls,
        callsPerSecond: calls === null ? null : calls / seconds,
        viewerFraction,
        overTierNumerator: workloadScopeMatchesSamples ? data.w.overTierSeconds : null,
        overTierDenominator: workloadScopeMatchesSamples ? data.w.overTierCoverageSeconds : null,
        syncMsPerSecond: data.controllerSyncEvidenceConsistent === false || syncMs === null ? null : syncMs / seconds,
        controllerSyncEvidenceConsistent: data.controllerSyncEvidenceConsistent,
        encoderSyncEvidenceConsistent: data.encoderSyncEvidenceConsistent,
        controlIntervalP95Ms,
        rssAcceptanceEvidenceValid: rssAcceptanceEvidence.valid,
        workloadScopeMatchesSamples
    });
    return report;
}

function relativeDifference(a, b) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    return a === 0 ? (b === 0 ? 0 : Infinity) : Math.abs(a - b) / Math.abs(a);
}

function maximumRelativeFractionDifference(aNumerator, aDenominator, bNumerator, bDenominator) {
    if (![aNumerator, aDenominator, bNumerator, bDenominator].every(Number.isFinite) ||
        aNumerator < 0 || bNumerator < 0 || aDenominator <= 0 || bDenominator <= 0) return null;
    if (aNumerator === 0 || bNumerator === 0) return aNumerator === bNumerator ? 0 : 1;
    const aLog = Math.log(aNumerator) - Math.log(aDenominator);
    const bLog = Math.log(bNumerator) - Math.log(bDenominator);
    return -Math.expm1(Math.min(aLog, bLog) - Math.max(aLog, bLog));
}

function relativeFractionDifference(aNumerator, aDenominator, bNumerator, bDenominator) {
    if (aNumerator === 0 || bNumerator === 0) return aNumerator === bNumerator ? 0 : Infinity;
    return Math.abs(Math.expm1(Math.log(bNumerator) - Math.log(bDenominator) -
        Math.log(aNumerator) + Math.log(aDenominator)));
}

function withinTolerance(value, limit) {
    if (!Number.isFinite(value)) return false;
    const margin = Number.EPSILON * 4 * Math.max(1, Math.abs(value), Math.abs(limit));
    return value <= limit || value - limit <= margin;
}

function exactBinaryInteger(value) {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value);
    const bits = view.getBigUint64(0);
    const exponent = Number((bits >> 52n) & 0x7ffn);
    const fraction = bits & ((1n << 52n) - 1n);
    if (exponent === 0) return fraction;
    return ((1n << 52n) | fraction) << BigInt(exponent - 1);
}

function withinTenPercentOfBaseline(a, b) {
    if (![a, b].every(value => Number.isFinite(value) && value >= 0)) return false;
    const exactA = exactBinaryInteger(a);
    const exactB = exactBinaryInteger(b);
    const difference = exactA >= exactB ? exactA - exactB : exactB - exactA;
    return 10n * difference <= exactA;
}

function fractionsWithinTenPercent(aNumerator, aDenominator, bNumerator, bDenominator, reference = 'baseline') {
    if (![aNumerator, aDenominator, bNumerator, bDenominator].every(Number.isFinite) ||
        aNumerator < 0 || bNumerator < 0 || aDenominator <= 0 || bDenominator <= 0) return false;
    if (aNumerator === 0 || bNumerator === 0) return aNumerator === bNumerator;
    const a = exactBinaryInteger(aNumerator) * exactBinaryInteger(bDenominator);
    const b = exactBinaryInteger(bNumerator) * exactBinaryInteger(aDenominator);
    const difference = a >= b ? a - b : b - a;
    const comparison = reference === 'maximum' ? (a >= b ? a : b) : a;
    return 10n * difference <= comparison;
}

function atLeastThreshold(value, limit) {
    if (!Number.isFinite(value)) return false;
    const margin = Number.EPSILON * 4 * Math.max(1, Math.abs(value), Math.abs(limit));
    return value >= limit || limit - value <= margin;
}

function binaryParts(value) {
    const exponent = Math.floor(Math.log2(value));
    const scaledExponent = Math.min(exponent, 1023);
    const mantissa = value / (2 ** scaledExponent);
    return mantissa >= 2 ? { mantissa: mantissa / 2, exponent: scaledExponent + 1 } :
        { mantissa, exponent: scaledExponent };
}

function syncRateRatioParts(before, after, beforeSeconds, afterSeconds) {
    if (![before, after, beforeSeconds, afterSeconds].every(Number.isFinite) || before <= 0 || after < 0 ||
        beforeSeconds <= 0 || afterSeconds <= 0) return null;
    if (after === 0) return { mantissa: 0, exponent: 0 };
    let mantissa = 1, exponent = 0;
    for (const [value, direction] of [[after, 1], [beforeSeconds, 1], [before, -1], [afterSeconds, -1]]) {
        const parts = binaryParts(value);
        mantissa = direction > 0 ? mantissa * parts.mantissa : mantissa / parts.mantissa;
        exponent += direction * parts.exponent;
        while (mantissa >= 2) { mantissa /= 2; exponent++; }
        while (mantissa < 1) { mantissa *= 2; exponent--; }
    }
    return { mantissa, exponent };
}

function improvesByAtLeastTenPercent(before, after, beforeSeconds, afterSeconds) {
    const ratioParts = syncRateRatioParts(before, after, beforeSeconds, afterSeconds);
    if (ratioParts === null) return null;
    if (ratioParts.mantissa === 0) return true;
    const { mantissa, exponent } = ratioParts;
    if (exponent < -1) return true;
    if (exponent > -1) return false;
    const ratio = mantissa / 2;
    const margin = Number.EPSILON * 4 * Math.max(1, Math.abs(ratio));
    return ratio <= 0.9 || ratio - 0.9 <= margin;
}

function syncImprovementPercentage(before, after, beforeSeconds, afterSeconds) {
    const ratio = syncRateRatioParts(before, after, beforeSeconds, afterSeconds);
    if (ratio === null) return null;
    if (ratio.mantissa === 0 || ratio.exponent < -1074) return 100;
    if (ratio.exponent > 1023) return null;
    const rateRatio = ratio.mantissa * (2 ** ratio.exponent);
    const scaledRatio = rateRatio * 100;
    return Number.isFinite(scaledRatio) ? 100 - scaledRatio : null;
}

function compareCaptures(beforeCapture, afterCapture) {
    let before, after;
    let beforeRaw, afterRaw;
    const rejected = {};
    try { before = analyzeCapture(beforeCapture); } catch (error) {
        rejected.before = error instanceof CaptureValidationError ? error.message : 'Capture validation failed';
    }
    try { after = analyzeCapture(afterCapture); } catch (error) {
        rejected.after = error instanceof CaptureValidationError ? error.message : 'Capture validation failed';
    }
    beforeRaw = before && reportInternals.get(before);
    afterRaw = after && reportInternals.get(after);
    const match = { status: 'INCONCLUSIVE', checks: {}, tolerances: {
        durationRelative: 0.10, callsPerSecondRelative: 0.10, overTierFractionRelative: 0.10,
        viewerFractionRelative: 0.10, overTierCoverage: 0.90, sampleCoverage: 0.90
    } };
    if (before && after) {
        const a = beforeRaw.window, b = afterRaw.window;
        const callsA = beforeRaw.callsPerSecond;
        const callsB = afterRaw.callsPerSecond;
        const durationDiff = relativeDifference(beforeRaw.durationSeconds, afterRaw.durationSeconds);
        const measuredDurationDiff = relativeDifference(beforeRaw.measuredSeconds, afterRaw.measuredSeconds);
        const callDiff = callsA === null || callsB === null ? null : relativeDifference(callsA, callsB);
        const workloadScopesMatch = beforeRaw.workloadScopeMatchesSamples && afterRaw.workloadScopeMatchesSamples;
        const viewerDiff = !workloadScopesMatch ? null : relativeFractionDifference(a.viewerSeconds, beforeRaw.measuredSeconds,
            b.viewerSeconds, afterRaw.measuredSeconds);
        const tierDiff = !workloadScopesMatch ? null : maximumRelativeFractionDifference(beforeRaw.overTierNumerator,
            beforeRaw.overTierDenominator, afterRaw.overTierNumerator, afterRaw.overTierDenominator);
        const endpointRevisions = new Set([a.revision.sha, b.revision.sha]);
        const reportedIntervening = [...(a.interveningRevisions || []), ...(b.interveningRevisions || [])];
        const contradictoryIntervening = [...new Set(reportedIntervening.filter(sha => endpointRevisions.has(sha)))].sort();
        const revisionEvidenceConsistent = b.revision.post298EvidenceSha !== a.revision.sha &&
            contradictoryIntervening.length === 0;
        match.checks = {
            revisionsVerified: a.revisionVerified === true && b.revisionVerified === true && a.revision.verified === true &&
                b.revision.verified === true && a.revision.sha !== b.revision.sha &&
                versionNumber(a.revision.d, 'd#') === 312 && versionNumber(b.revision.d, 'd#') > 312,
            revisionEvidenceConsistent,
            pre298BaselineVerified: versionNumber(a.revision.d, 'd#') === 312 && a.revision.post298Verified !== true,
            post298AncestryVerified: b.revision.post298Verified === true,
            workloadScopeMatchesMeasuredSamples: workloadScopesMatch,
            windowsChronological: timestamp(a.to) <= timestamp(b.from),
            flagHistoryVerified: a.flagsVerified === true && b.flagsVerified === true && a.flagSamples > 0 && b.flagSamples > 0,
            requiredTimingFlagOff: a.flags['grid-stage-timing'] === false && b.flags['grid-stage-timing'] === false,
            flagsMatch: JSON.stringify(Object.entries(a.flags).sort()) === JSON.stringify(Object.entries(b.flags).sort()),
            hourBudgetModeMatches: a.hourBudgetMode === b.hourBudgetMode,
            durationWithinTolerance: withinTenPercentOfBaseline(beforeRaw.durationSeconds, afterRaw.durationSeconds),
            measuredDurationWithinTolerance: withinTenPercentOfBaseline(beforeRaw.measuredSeconds, afterRaw.measuredSeconds),
            viewerActivityWithinTolerance: viewerDiff === null ? null :
                fractionsWithinTenPercent(a.viewerSeconds, beforeRaw.measuredSeconds, b.viewerSeconds,
                    afterRaw.measuredSeconds),
            callsPerSecondWithinTolerance: callsA > 0 && callsB > 0 && callDiff !== null &&
                fractionsWithinTenPercent(beforeRaw.calls, beforeRaw.measuredSeconds, afterRaw.calls,
                    afterRaw.measuredSeconds),
            overTierWithinTolerance: tierDiff === null ? null : fractionsWithinTenPercent(beforeRaw.overTierNumerator,
                beforeRaw.overTierDenominator, afterRaw.overTierNumerator, afterRaw.overTierDenominator, 'maximum'),
            overTierCoverage: atLeastThreshold(beforeRaw.overTierCoverageFraction, match.tolerances.overTierCoverage) &&
                atLeastThreshold(afterRaw.overTierCoverageFraction, match.tolerances.overTierCoverage) &&
                atLeastThreshold(beforeRaw.sampleCoverage, match.tolerances.sampleCoverage) &&
                atLeastThreshold(afterRaw.sampleCoverage, match.tolerances.sampleCoverage),
            controllerExecutionEvidenceConsistent:
                before.controller.executionMs.status === 'inconsistent' || after.controller.executionMs.status === 'inconsistent' ? false :
                    before.controller.executionMs.status === 'unverified' || after.controller.executionMs.status === 'unverified' ? null : true,
            controllerSyncEvidenceConsistent:
                beforeRaw.controllerSyncEvidenceConsistent === false || afterRaw.controllerSyncEvidenceConsistent === false ? false : true,
            encoderSyncEvidenceConsistent: beforeRaw.encoderSyncEvidenceConsistent === false ||
                afterRaw.encoderSyncEvidenceConsistent === false ? false : true,
            controlIntervalEvidenceConsistent: before.controlInterval.status !== 'inconsistent' &&
                after.controlInterval.status !== 'inconsistent',
            stallEvidenceConsistent: before.eventLoop.stalls.status !== 'inconsistent' &&
                after.eventLoop.stalls.status !== 'inconsistent' &&
                before.eventLoop.stalls.rollingEvents.status !== 'inconsistent' &&
                after.eventLoop.stalls.rollingEvents.status !== 'inconsistent'
        };
        match.differences = {
            durationRelative: round(durationDiff), measuredDurationRelative: round(measuredDurationDiff),
            callsPerSecondRelative: round(callDiff),
            viewerFractionRelative: round(viewerDiff), overTierFractionRelative: round(tierDiff)
        };
        const hasInterveningList = Array.isArray(a.interveningRevisions) || Array.isArray(b.interveningRevisions);
        const explicitlyIntervening = [...new Set(reportedIntervening)].sort();
        match.revisions = { before: before.revision, after: after.revision,
            pre298Baseline: { status: versionNumber(a.revision.d, 'd#') !== 312 ? 'wrong-revision' :
                a.revision.post298Verified === true ? 'contradictory' : 'verified' },
            post298Ancestry: { status: b.revision.post298Verified !== true ? 'unknown' :
                b.revision.post298EvidenceSha === a.revision.sha ? 'contradictory' : 'verified',
                evidenceSha: b.revision.post298Verified === true ? b.revision.post298EvidenceSha : null },
            intervening: { status: contradictoryIntervening.length ? 'contradictory' : hasInterveningList ? 'reported' : 'unknown',
                shas: explicitlyIntervening } };
        match.confounders = [...new Set([...(b.confounders || []), ...(a.confounders || [])])].sort();
        match.status = Object.values(match.checks).every(Boolean) ? 'MATCHED' : 'INCONCLUSIVE';
    }

    const intervalBefore = beforeRaw?.controlIntervalP95Ms;
    const intervalAfter = afterRaw?.controlIntervalP95Ms;
    const rssAfter = after?.rss.sustainedGrowth;
    const improvement = beforeRaw?.syncMs !== null && beforeRaw?.syncMs !== undefined &&
        afterRaw?.syncMs !== null && afterRaw?.syncMs !== undefined ? syncImprovementPercentage(beforeRaw.syncMs,
            afterRaw.syncMs, beforeRaw.measuredSeconds, afterRaw.measuredSeconds) : null;
    const criteria = {
        syncImprovementAtLeast10Percent: beforeRaw?.syncMs !== null && beforeRaw?.syncMs !== undefined &&
            afterRaw?.syncMs !== null && afterRaw?.syncMs !== undefined ? improvesByAtLeastTenPercent(beforeRaw.syncMs,
                afterRaw.syncMs, beforeRaw.measuredSeconds, afterRaw.measuredSeconds) : null,
        controlIntervalP95NoWorse: evidenceSchema.cadence(intervalBefore) && evidenceSchema.cadence(intervalAfter)
            ? intervalAfter <= intervalBefore : null,
        noSustainedRssGrowth: beforeRaw?.rssAcceptanceEvidenceValid === true &&
            afterRaw?.rssAcceptanceEvidenceValid === true && typeof rssAfter === 'boolean' ? !rssAfter : null
    };
    const complete = ACCEPTANCE_REQUIRED_CRITERIA.every(name => criteria[name] !== null);
    const verdict = match.status === 'MATCHED' && complete
        ? Object.values(criteria).every(Boolean) ? 'PASS' : 'FAIL' : 'INCONCLUSIVE';
    const missing = new Set();
    if (rejected.before) missing.add(`before window rejected: ${rejected.before}`);
    if (rejected.after) missing.add(`after window rejected: ${rejected.after}`);
    for (const report of [before, after]) {
        if (!report) continue;
        for (const section of [report.controller.executionMs, report.controller.calls, report.controller.syncMsPerSecond,
            report.controller.meanSyncMsPerCall, report.controlInterval, report.eventLoop.delay, report.cpu, report.rss,
            report.nodeErrors.errors, report.nodeErrors.fatals, report.nodeErrors.errorsPerHour,
            report.nodeErrors.fatalsPerHour, report.nodeErrors.errorsPerThousandCalls,
            report.encoder.publications, report.encoder.syncMsPerPublication,
            report.encoder.syncMsPerSecond, report.eventLoop.stalls,
            report.eventLoop.stalls.rollingEvents]) {
            if (['unavailable', 'inconsistent', 'unverified'].includes(section?.status) && typeof section.needed === 'string') {
                missing.add(section.needed);
            }
        }
    }
    if (match.status !== 'MATCHED' && !rejected.before && !rejected.after) missing.add('Comparable verified workload, revision, flag, or coverage metadata.');
    if (before && after && !match.checks.workloadScopeMatchesMeasuredSamples) {
        missing.add('Viewer and over-tier totals measured over the first-to-last performance sample interval.');
    }
    if (beforeRaw && afterRaw && (!beforeRaw.rssAcceptanceEvidenceValid || !afterRaw.rssAcceptanceEvidenceValid)) {
        missing.add('At least 60 minutes of process-consistent RSS observations in both windows.');
    }
    for (const [label, cadenceP95] of [['before', intervalBefore], ['after', intervalAfter]]) {
        if (cadenceP95 !== null && cadenceP95 !== undefined && !evidenceSchema.cadence(cadenceP95)) {
            missing.add(`${label} control interval p95 ${String(cadenceP95)} ms is outside the valid cadence range (0, 10000] ms.`);
        }
    }
    if (beforeRaw?.syncMs === 0) missing.add('Positive before-window node 01 sync ms/s denominator.');
    return {
        schemaVersion: 1,
        verificationModel: 'exporter-attested',
        verdict,
        matching: match,
        windows: { before: before || null, after: after || null },
        acceptance: { syncImprovementPct: metric(improvement === null ? null : round(improvement),
            'Valid matched node 01 sync measurements whose relative improvement is representable as a finite percentage.'),
        metricClasses: { required: ACCEPTANCE_REQUIRED_CRITERIA, diagnosticOnly: DIAGNOSTIC_ONLY_METRICS },
        criteria, status: verdict },
        causalAttribution: 'Not established by this comparison. Different revisions and listed or unknown intervening changes prevent attributing any difference solely to #298.',
        missingEvidence: [...missing].sort()
    };
}

const compare = compareCaptures;

function assertUniqueJsonKeys(text, budget, depthOffset) {
    let position = 0;
    let tokens = budget.tokens;
    let containers = budget.containers;
    const countToken = () => {
        if (++tokens > MAX_JSON_TOKENS) fail('Capture JSON exceeds maximum token count');
    };
    const countContainer = () => {
        if (++containers > MAX_JSON_CONTAINERS) fail('Capture JSON exceeds maximum container count');
    };
    const whitespace = () => { while (/\s/.test(text[position] || '')) position++; };
    function stringValue() {
        const start = position++;
        while (position < text.length) {
            const character = text[position++];
            if (character === '\\') position++;
            else if (character === '"') {
                try { return JSON.parse(text.slice(start, position)); } catch { fail('Malformed capture JSON'); }
            }
        }
        fail('Malformed capture JSON');
    }
    function value(depth) {
        whitespace();
        countToken();
        if (text[position] === '"') { stringValue(); return; }
        if (text[position] === '{') {
            countContainer();
            if (depth >= MAX_JSON_DEPTH) fail('Capture JSON nesting exceeds maximum depth');
            position++;
            whitespace();
            const keys = new Set();
            if (text[position] === '}') { position++; return; }
            while (position < text.length) {
                whitespace();
                if (text[position] !== '"') fail('Malformed capture JSON');
                countToken();
                const key = stringValue();
                if (keys.has(key)) fail('Duplicate JSON object key');
                keys.add(key);
                whitespace();
                if (text[position++] !== ':') fail('Malformed capture JSON');
                value(depth + 1);
                whitespace();
                if (text[position] === '}') { position++; return; }
                if (text[position++] !== ',') fail('Malformed capture JSON');
            }
            fail('Malformed capture JSON');
        }
        if (text[position] === '[') {
            countContainer();
            if (depth >= MAX_JSON_DEPTH) fail('Capture JSON nesting exceeds maximum depth');
            position++;
            whitespace();
            if (text[position] === ']') { position++; return; }
            while (position < text.length) {
                value(depth + 1);
                whitespace();
                if (text[position] === ']') { position++; return; }
                if (text[position++] !== ',') fail('Malformed capture JSON');
            }
            fail('Malformed capture JSON');
        }
        const primitive = /^(?:true|false|null)/.exec(text.slice(position));
        if (primitive) { position += primitive[0].length; return; }
        const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(position));
        if (number) { position += number[0].length; return; }
        fail('Malformed capture JSON');
    }
    value(depthOffset);
    whitespace();
    if (position !== text.length) fail('Malformed capture JSON');
    budget.tokens = tokens;
    budget.containers = containers;
}

function readCapture(file) {
    let descriptor;
    try { descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0)); }
    catch { fail('Could not read capture file'); }
    let text;
    try {
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile()) fail('Capture file must be a regular file');
        if (stat.size > MAX_CAPTURE_BYTES) fail('Capture file exceeds maximum size');
        const buffer = Buffer.alloc(MAX_CAPTURE_BYTES + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
            const count = fs.readSync(descriptor, buffer, bytesRead, buffer.length - bytesRead, null);
            if (count === 0) break;
            bytesRead += count;
        }
        if (bytesRead > MAX_CAPTURE_BYTES) fail('Capture file exceeds maximum size');
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)); }
        catch { fail('Capture file is not valid UTF-8'); }
    } catch (error) {
        if (error instanceof Error && ['Capture file exceeds maximum size', 'Capture file must be a regular file',
            'Capture file is not valid UTF-8'].includes(error.message)) throw error;
        fail('Could not read capture file');
    } finally {
        fs.closeSync(descriptor);
    }
    return parseCaptureJson(text);
}

function parseCaptureJson(text, budget = { tokens: 0, containers: 0 }, depthOffset = 0) {
    try {
        assertUniqueJsonKeys(text, budget, depthOffset);
        return JSON.parse(text);
    } catch (error) {
        if (error instanceof Error && ['Duplicate JSON object key', 'Capture JSON nesting exceeds maximum depth',
            'Capture JSON exceeds maximum token count', 'Capture JSON exceeds maximum container count',
            'Malformed capture JSON'].includes(error.message)) throw error;
        fail('Malformed capture JSON');
    }
}

function parseCaptureJsonLines(lines) {
    if (!Array.isArray(lines)) fail('Invalid performance JSONL records');
    const budget = { tokens: 1, containers: 1 };
    return lines.map(line => {
        if (typeof line !== 'string') fail('Invalid performance JSONL record');
        const row = parseCaptureJson(line, budget, 1);
        if (!row || typeof row !== 'object' || Array.isArray(row)) fail('Invalid performance JSONL record');
        return row;
    });
}

if (require.main === module) {
    try {
        const [, , beforeFile, afterFile] = process.argv;
        if (!beforeFile || !afterFile) fail('Usage: node tools/perf/compare-live.js BEFORE.json AFTER.json');
        const report = compare(readCapture(beforeFile), readCapture(afterFile));
        console.log(JSON.stringify(report, null, 2));
        if (report.windows.before === null || report.windows.after === null) process.exitCode = 1;
    } catch (error) {
        console.error(`Live performance comparison failed: ${error.message}`);
        process.exitCode = 1;
    }
}

function validateCaptureStatus(capture) {
    return withCaptureApiError(() => {
        const data = validateCapture(capture);
        return { status: data.controllerSyncEvidenceConsistent === false || data.encoderSyncEvidenceConsistent === false ||
            data.controllerExecutionConsistent === false || data.controlIntervalTimelineConsistent === false ||
            data.stallEvidenceInconsistent || data.rollingDelayConsistent === false ? 'inconsistent' : 'valid' };
    });
}

function withCaptureApiError(action) {
    try { return action(); } catch (error) {
        if (error instanceof CaptureValidationError) throw error;
        fail('Capture validation failed');
    }
}

function analyzeCaptureApi(capture) {
    return withCaptureApiError(() => analyzeCapture(capture));
}

module.exports = { analyzeCapture: analyzeCaptureApi, compare, parseCaptureJson, parseCaptureJsonLines,
    percentile, validateCapture: validateCaptureStatus, validateWindowAttestation };
