'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { analyzeCapture, compare, validateCapture } = require('../tools/perf/compare-live');
const { rssEvidence } = require('../tools/gx/verify-ledger');

const start = Date.parse('2026-12-16T20:00:00Z');
const iso = offset => new Date(start + offset * 1000).toISOString();
const sha = c => c.repeat(40);
const boundedValidationProgram = `
const { analyzeCapture, validateCapture } = require(${JSON.stringify(require.resolve('../tools/perf/compare-live'))});
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
    const capture = JSON.parse(input);
    process.stdout.write(JSON.stringify({ validation: validateCapture(capture), report: analyzeCapture(capture) }));
});
`;
function validateInSubprocess(data, timeout = 10000) {
    const result = spawnSync(process.execPath, ['-e', boundedValidationProgram], {
        input: JSON.stringify(data), encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
}
const jsonTokenCount = value => {
    if (Array.isArray(value)) return 1 + value.reduce((sum, item) => sum + jsonTokenCount(item), 0);
    if (value && typeof value === 'object') return 1 + Object.entries(value).reduce((sum, [key, item]) =>
        sum + 1 + jsonTokenCount(item), 0);
    return 1;
};
const controlIntervals = (durations, offset = 0) => {
    let elapsedMs = 0;
    return durations.map(durationMs => {
        elapsedMs += durationMs;
        return { at: iso(offset + elapsedMs / 1000), durationMs };
    });
};
const executionObservations = (durations, observationsPerBucket = 120, offset = 0) => durations.map((durationMs, index) => ({
    at: iso(offset + Math.floor(index / observationsPerBucket) * 60 +
        (index % observationsPerBucket + 1) * 60 / observationsPerBucket + 0.0006), durationMs
}));
function cropCapture(data, polls) {
    data.samples = data.samples.slice(0, polls + 1);
    const end = iso(polls * 60);
    data.window.to = end;
    data.window.workloadTo = end;
    data.window.revisionSamples = data.samples.length;
    data.window.flagSamples = data.samples.length;
    data.window.overTierCoverageSeconds = polls * 60;
    data.window.overTierSeconds = Math.min(data.window.overTierSeconds, polls * 60);
    for (const key of ['controllerExecutionMs', 'controlIntervalMs']) {
        if (data.events?.[key]) data.events[key] = data.events[key].filter(event => Date.parse(event.at) <= Date.parse(end));
    }
    return data;
}

function capture({ after = false, callsScale = 1, rss = [], flags, hourBudgetMode,
    events = true, mutate, extras = {}, minutes = 10 } = {}) {
    const offset = after ? 3600 : 0;
    const initialCalls = events ? 1 : 0;
    const initialSyncMs = initialCalls * (after ? 9 : 10);
    const samples = Array.from({ length: minutes + 1 }, (_, i) => {
        const stamp = iso(offset + i * 60);
        return {
            at: stamp, pid: 123, since: iso(offset - 60), rssBytes: rss[i] ?? 1000,
            controller: { calls: initialCalls + i * 120 * callsScale,
                syncMs: initialSyncMs + i * (after ? 1080 : 1200) },
            encoder: { publications: i * 12, syncMs: i * 3 },
            cpu: { totalTicks: i * 1000, idleTicks: i * 600 },
            nodeErrors: i, fatalErrors: 0, stallCount: i >= 4 ? (i >= 7 ? 2 : 1) : 0,
            stalls: i >= 4 ? [{ at: iso(offset + 240), delayMs: 1100 }] : []
        };
    });
    if (mutate) mutate(samples);
    const flagsState = flags || { 'grid-stage-timing': false, 'perf-output-stage-reuse': false };
    const out = {
        schemaVersion: 1,
        window: {
            from: iso(offset), to: iso(offset + minutes * 60), expectedSampleIntervalSeconds: 60,
            workloadFrom: iso(offset), workloadTo: iso(offset + minutes * 60),
            revision: { sha: sha(after ? 'b' : 'a'), d: after ? 'd#330' : 'd#312',
                i: after ? 'i#187' : 'i#170', verified: true,
                ...(after ? { post298Verified: true, post298EvidenceSha: sha('c') } : {}) },
            revisionVerified: true, revisionSamples: samples.length, flagsVerified: true, flagSamples: samples.length,
            flags: flagsState, viewerSeconds: 60, hourBudgetMode: hourBudgetMode || 'enabled',
            overTierSeconds: 60, overTierCoverageSeconds: minutes * 60,
            ...(after ? { interveningRevisions: [sha('c')], confounders: ['known-revision-changes'] } : {})
        },
        samples,
        events: events ? {
            controllerExecutionMs: executionObservations(after ? [9, 10, 11, 12] : [10, 11, 12, 13], 120, offset),
            controlIntervalMs: controlIntervals(Array(minutes * 120).fill(500), offset),
            eventLoopDelayMs: [10, 20, 30, 40]
        } : undefined,
        ...extras
    };
    return out;
}

test('reports exact controller, encoder, CPU, error, RSS, cadence and deduplicated stall rates', () => {
    const report = analyzeCapture(capture());
    assert.equal(report.coverage.measuredSeconds, 600);
    assert.equal(report.workload.callsPerSecond.value, 2);
    assert.equal(report.controller.syncMsPerSecond.value, 20);
    assert.equal(report.controller.meanSyncMsPerCall.value, 10);
    assert.deepEqual(report.controller.executionMs,
        { scope: 'observed-samples', samples: 4, p50: 11, p95: 13, p99: 13, max: 13 });
    assert.equal(report.controlInterval.p95Ms, 500);
    assert.equal(report.controlInterval.callCoverage, 1);
    assert.equal(report.controlInterval.durationCoverage, 1);
    assert.equal(report.eventLoop.stalls.value, 2, 'same rolling-window event in multiple snapshots is counted once');
    assert.equal(report.eventLoop.stalls.rollingEvents.uniqueRecentEvents, 1);
    assert.equal(report.eventLoop.delay.scope, 'observed-samples');
    assert.equal(report.encoder.syncMsPerPublication.value, 0.25);
    assert.equal(report.encoder.syncMsPerSecond.value, 0.05);
    assert.equal(report.cpu.value, 40);
    assert.equal(report.nodeErrors.errors.value, 10);
    assert.equal(report.nodeErrors.fatals.value, 0);
    assert.equal(report.nodeErrors.errorsPerHour.value, 60);
    assert.equal(report.nodeErrors.fatalsPerHour.value, 0);
    assert.equal(report.nodeErrors.errorsPerThousandCalls.value, 8.333333);
    assert.equal(report.rss.sustainedGrowth, false);
});

test('accepts zero-call idle cadence and gates one-short p95 on a zero initial call count', () => {
    const idle = capture({ events: false });
    idle.samples.forEach(sample => {
        sample.controller.calls = 0;
        sample.controller.syncMs = 0;
    });
    idle.events = { controlIntervalMs: [] };
    assert.equal(validateCapture(idle).status, 'valid');
    assert.equal(analyzeCapture(idle).controlInterval.status, 'unavailable');

    function oneShortCadence(initialCalls) {
        const data = capture({ events: false });
        data.events = { controlIntervalMs: controlIntervals(Array(1200).fill(500)).slice(1) };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = initialCalls + index * 120;
            sample.controller.syncMs = initialCalls * 10 + index * 1200;
        });
        return data;
    }
    const zeroInitialCalls = analyzeCapture(oneShortCadence(0)).controlInterval;
    assert.equal(zeroInitialCalls.p95Ms, 500);
    const nonzeroInitialCalls = analyzeCapture(oneShortCadence(1)).controlInterval;
    assert.equal(nonzeroInitialCalls.status, 'unavailable');
    assert.equal(nonzeroInitialCalls.p95Ms, undefined,
        'a one-short distribution with pre-window calls cannot certify a whole-window percentile');

    function oneShortAcceptanceCapture(after) {
        const data = capture({ after, events: false });
        const offset = after ? 3600 : 0;
        const durations = [...Array(19).fill(29000), 48998];
        data.events = { controlIntervalMs: controlIntervals(durations, offset + 0.001) };
        data.samples.forEach(sample => {
            const eventCalls = data.events.controlIntervalMs.filter(interval =>
                Date.parse(interval.at) <= Date.parse(sample.at)).length;
            const inferredCall = Date.parse(sample.at) > Date.parse(data.window.from) ? 1 : 0;
            const measuredCalls = eventCalls + inferredCall;
            sample.controller.calls = 1 + measuredCalls;
            sample.controller.syncMs = 10 + measuredCalls * (after ? 9 : 10);
        });
        return data;
    }
    const before = oneShortAcceptanceCapture(false);
    const after = oneShortAcceptanceCapture(true);
    const orderedObserved = [...after.events.controlIntervalMs].map(interval => interval.durationMs).sort((a, b) => a - b);
    const nearestRank = values => values[Math.ceil(0.95 * values.length) - 1];
    assert.equal(nearestRank(orderedObserved), 29000,
        'the 19th of 20 observed intervals is ordinary when one slow interval is missing');
    assert.equal(nearestRank([...orderedObserved, 48998]), 48998,
        'the 20th of 21 intervals is slow if the missing observation is slow');
    const comparison = compare(before, after);
    assert.equal(comparison.matching.status, 'MATCHED');
    assert.equal(comparison.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(comparison.windows.after.controlInterval.status, 'unavailable');
    assert.equal(comparison.verdict, 'INCONCLUSIVE');
});

test('retries one-short cadence as partial when a later poll disproves the opening omission', () => {
    const data = cropCapture(capture({ events: false }), 3);
    data.events = { controlIntervalMs: [30, 60, 90].map(at => ({ at: iso(at), durationMs: 30000 })) };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = [1, 3, 4, 5][index];
        sample.controller.syncMs = [10, 30, 40, 50][index];
    });

    assert.equal(validateCapture(data).status, 'valid');
    const cadence = analyzeCapture(data).controlInterval;
    assert.equal(cadence.status, 'unavailable');
    assert.equal(cadence.p95Ms, undefined,
        'an omitted row not proven to be the opening predecessor cannot support a whole-series percentile');
});

test('uses measured elapsed seconds and unrounded sync cost for the exact 10% acceptance boundary', () => {
    const before = capture({ minutes: 60 });
    const after = capture({ after: true, minutes: 60 });
    const report = compare(before, after);
    assert.equal(report.windows.before.coverage.measuredSeconds, 3600);
    assert.equal(report.windows.before.workload.callsPerSecond.value, 2);
    assert.equal(report.acceptance.syncImprovementPct.value, 10);
    assert.equal(report.verdict, 'PASS');
    assert.equal(report.verificationModel, 'exporter-attested');
    assert.equal(report.causalAttribution.startsWith('Not established'), true);
    assert.deepEqual(report.matching.revisions.intervening, { status: 'reported', shas: [sha('c')] });
    const justUnder = capture({ after: true, minutes: 60 });
    for (const [index, sample] of justUnder.samples.entries()) {
        sample.controller.syncMs = sample.controller.calls * 9 + index * 0.000004;
    }
    const roundedBoundary = compare(capture({ minutes: 60 }), justUnder);
    assert.equal(roundedBoundary.acceptance.syncImprovementPct.value, 10);
    assert.equal(roundedBoundary.verdict, 'FAIL', 'the threshold uses unrounded measurements');
    const zeroViewerBefore = capture();
    const positiveSubnormalViewerAfter = capture({ after: true });
    zeroViewerBefore.window.viewerSeconds = 0;
    positiveSubnormalViewerAfter.window.viewerSeconds = Number.MIN_VALUE;
    const viewerBoundary = compare(zeroViewerBefore, positiveSubnormalViewerAfter);
    assert.equal(viewerBoundary.matching.checks.viewerActivityWithinTolerance, false,
        'a positive viewer duration cannot underflow into the exact-zero comparison case');
    assert.equal(viewerBoundary.verdict, 'INCONCLUSIVE');
    const positiveSubnormalBefore = capture();
    const unequalSubnormalAfter = capture({ after: true });
    positiveSubnormalBefore.window.viewerSeconds = Number.MIN_VALUE;
    unequalSubnormalAfter.window.viewerSeconds = Number.MIN_VALUE * 2;
    const positiveSubnormalBoundary = compare(positiveSubnormalBefore, unequalSubnormalAfter);
    assert.equal(positiveSubnormalBoundary.matching.differences.viewerFractionRelative, 1,
        'unequal positive viewer activity remains distinguishable when both fractions underflow');
    assert.equal(positiveSubnormalBoundary.matching.checks.viewerActivityWithinTolerance, false);
    assert.equal(positiveSubnormalBoundary.verdict, 'INCONCLUSIVE');
    const tinyBefore = capture({ minutes: 60 });
    const tinyAfter = capture({ after: true, minutes: 60 });
    delete tinyBefore.events.controllerExecutionMs;
    delete tinyAfter.events.controllerExecutionMs;
    for (const sample of tinyBefore.samples) sample.controller.syncMs = sample.controller.calls * 1e-20 / 120;
    for (const sample of tinyAfter.samples) sample.controller.syncMs = sample.controller.calls * 1e-20 / 120;
    const tinyEqual = compare(tinyBefore, tinyAfter);
    assert.equal(tinyEqual.acceptance.syncImprovementPct.value, 0);
    assert.equal(tinyEqual.acceptance.criteria.syncImprovementAtLeast10Percent, false);
    assert.equal(tinyEqual.verdict, 'FAIL');

    const overflowingBefore = capture({ events: false, minutes: 60 });
    const overflowingAfter = capture({ after: true, events: false, minutes: 60 });
    overflowingBefore.samples.forEach((sample, index) => { sample.controller.syncMs = index * 1e306; });
    overflowingAfter.samples.forEach((sample, index) => { sample.controller.syncMs = index * 8e305; });
    const overflow = compare(overflowingBefore, overflowingAfter);
    assert.equal(overflow.windows.before.controller.syncMsPerSecond.status, 'inconsistent');
    assert.equal(overflow.acceptance.syncImprovementPct.value, null);
    assert.equal(overflow.verdict, 'INCONCLUSIVE', 'impossible finite counters cannot produce a numeric FAIL');

    const extremeBefore = capture({ events: false, minutes: 60 });
    const extremeAfter = capture({ after: true, events: false, minutes: 60 });
    extremeBefore.samples.forEach((sample, index) => { sample.controller.syncMs = index * 1e-321; });
    extremeAfter.samples.forEach((sample, index) => { sample.controller.syncMs = index * 60; });
    const extremeRate = compare(extremeBefore, extremeAfter);
    assert.equal(extremeRate.acceptance.criteria.syncImprovementAtLeast10Percent, false,
        'a finite but overflowing rate ratio is still a definite failure to improve');

    const underflowBefore = capture({ events: false, minutes: 60 });
    const underflowAfter = capture({ after: true, events: false, minutes: 60 });
    for (const sample of underflowBefore.samples) sample.controller.syncMs = sample.controller.calls ? Number.MIN_VALUE : 0;
    for (const sample of underflowAfter.samples) sample.controller.syncMs = sample.controller.calls ? Number.MIN_VALUE : 0;
    const underflowRate = compare(underflowBefore, underflowAfter);
    assert.equal(underflowRate.windows.before.controller.syncMsPerSecond.value, 0,
        'the display rate can underflow even when its raw cumulative delta is positive');
    assert.equal(underflowRate.acceptance.syncImprovementPct.value, 0,
        'the percentage uses the raw deltas and elapsed times instead of dividing underflowed display rates');
    assert.equal(underflowRate.acceptance.criteria.syncImprovementAtLeast10Percent, false);

    const overlongBefore = capture({ events: false });
    overlongBefore.events = { controlIntervalMs: controlIntervals(Array(1200).fill(500)) };
    overlongBefore.samples.forEach((sample, index) => { sample.controller.syncMs = index * 120000; });
    assert.equal(validateCapture(overlongBefore).status, 'inconsistent');
    const overlong = compare(overlongBefore, capture({ after: true }));
    assert.equal(overlong.windows.before.controller.syncMsPerSecond.status, 'inconsistent');
    assert.equal(overlong.verdict, 'INCONCLUSIVE', 'complete cadence cannot legitimize synchronous work exceeding wall time');
});

test('compares match tolerances exactly at inclusive 10% boundaries', () => {
    const match = (before, after) => compare(before, after).matching.checks;
    const quiet = minutes => capture({ minutes, events: false });

    const baselineDuration = quiet(60);
    const shorterDuration = capture({ after: true, minutes: 54, events: false });
    assert.equal(match(baselineDuration, shorterDuration).durationWithinTolerance, true);
    assert.equal(match(baselineDuration, shorterDuration).measuredDurationWithinTolerance, true);
    const longerDuration = capture({ after: true, minutes: 66, events: false });
    assert.equal(match(baselineDuration, longerDuration).durationWithinTolerance, true);

    function setCalls(data, callsPerMinute) {
        data.samples.forEach((sample, index) => {
            sample.controller.calls = index * callsPerMinute;
            sample.controller.syncMs = index * callsPerMinute * 10;
        });
    }
    const baselineCalls = quiet(60);
    setCalls(baselineCalls, 120);
    for (const callsPerMinute of [108, 132]) {
        const changedCalls = quiet(60);
        setCalls(changedCalls, callsPerMinute);
        assert.equal(match(baselineCalls, changedCalls).callsPerSecondWithinTolerance, true,
            `call rate at ${callsPerMinute} calls/min is on the inclusive boundary`);
    }

    const baselineViewer = quiet(60);
    baselineViewer.window.viewerSeconds = 100;
    const unequalDenominatorViewer = capture({ after: true, minutes: 54, events: false });
    unequalDenominatorViewer.window.viewerSeconds = 99;
    assert.equal(match(baselineViewer, unequalDenominatorViewer).viewerActivityWithinTolerance, true,
        'fraction comparison handles unequal measured-duration denominators');

    const baselineTier = quiet(60);
    baselineTier.window.overTierSeconds = 100;
    baselineTier.window.overTierCoverageSeconds = 3600;
    const reproTier = capture({ after: true, minutes: 60, events: false });
    reproTier.window.overTierSeconds = 90;
    reproTier.window.overTierCoverageSeconds = 3600;
    const reproChecks = match(baselineTier, reproTier);
    assert.equal(reproChecks.overTierWithinTolerance, true,
        '100 vs 90 over-tier seconds across 3600 seconds is the inclusive boundary');
    assert.equal(compare(baselineTier, reproTier).matching.differences.overTierFractionRelative, 0.1,
        'the displayed difference remains rounded as before');

    const unequalDenominatorTier = capture({ after: true, minutes: 54, events: false });
    unequalDenominatorTier.window.overTierSeconds = 100;
    unequalDenominatorTier.window.overTierCoverageSeconds = 3240;
    assert.equal(match(baselineTier, unequalDenominatorTier).overTierWithinTolerance, true,
        'over-tier fraction comparison uses exact cross-products with unequal denominators');

    for (const [seconds, expected] of [[90.00000000000001, true], [89.99999999999999, false]]) {
        const edge = capture({ after: true, minutes: 60, events: false });
        edge.window.overTierSeconds = seconds;
        edge.window.overTierCoverageSeconds = 3600;
        assert.equal(match(baselineTier, edge).overTierWithinTolerance, expected,
            `over-tier value ${seconds} is ${expected ? 'just inside' : 'just outside'} the boundary`);
    }

    const zeroBefore = quiet(60);
    const zeroAfter = capture({ after: true, minutes: 60, events: false });
    zeroBefore.window.viewerSeconds = 0;
    zeroAfter.window.viewerSeconds = 0;
    assert.equal(match(zeroBefore, zeroAfter).viewerActivityWithinTolerance, true);
    zeroAfter.window.viewerSeconds = 1;
    assert.equal(match(zeroBefore, zeroAfter).viewerActivityWithinTolerance, false);

    const subnormalBefore = quiet(60);
    const subnormalAfter = capture({ after: true, minutes: 60, events: false });
    subnormalBefore.window.overTierSeconds = Number.MIN_VALUE * 100;
    subnormalAfter.window.overTierSeconds = Number.MIN_VALUE * 90;
    assert.equal(match(subnormalBefore, subnormalAfter).overTierWithinTolerance, true,
        'subnormal over-tier totals retain their exact 10% distinction');

    const verySmallBefore = quiet(60);
    const verySmallAfter = capture({ after: true, minutes: 60, events: false });
    verySmallBefore.window.overTierSeconds = 100 * (2 ** -1000);
    verySmallAfter.window.overTierSeconds = 90 * (2 ** -1000);
    assert.equal(match(verySmallBefore, verySmallAfter).overTierWithinTolerance, true,
        'very small normal values retain their exact 10% distinction');
});

test('requires at least 60 minutes of process-consistent RSS evidence in both windows', () => {
    const short = compare(capture({ minutes: 50 }), capture({ after: true, minutes: 50 }));
    assert.equal(short.windows.before.rss.acceptanceCoverage, 'insufficient');
    assert.equal(short.windows.after.rss.acceptanceCoverage, 'insufficient');
    assert.equal(short.acceptance.criteria.noSustainedRssGrowth, null);
    assert.equal(short.verdict, 'INCONCLUSIVE');

    const exact = compare(capture({ minutes: 60 }), capture({ after: true, minutes: 60 }));
    assert.equal(exact.windows.before.rss.acceptanceCoverage, 'complete');
    assert.equal(exact.windows.after.rss.acceptanceCoverage, 'complete');
    assert.equal(exact.verdict, 'PASS');

    const oneShort = compare(capture({ minutes: 60 }), capture({ after: true, minutes: 50 }));
    assert.equal(oneShort.windows.before.rss.acceptanceCoverage, 'complete');
    assert.equal(oneShort.windows.after.rss.acceptanceCoverage, 'insufficient');
    assert.equal(oneShort.acceptance.criteria.noSustainedRssGrowth, null);
    assert.equal(oneShort.verdict, 'INCONCLUSIVE');
});

test('uses the verifier RSS quarter medians and sustained-growth decision', () => {
    const rss = Array.from({ length: 61 }, (_, index) => index < 15 ? 1000 : index < 30 ? 1100 :
        index < 45 ? 1200 : 1300);
    const data = capture({ minutes: 60, rss });
    const report = analyzeCapture(data).rss;
    const rows = data.samples.map(sample => ({ at: Date.parse(sample.at), pid: sample.pid,
        since: Date.parse(sample.since), memoryUsage: { rss: sample.rssBytes } }));
    const verifier = rssEvidence(rows, rows[0].at, rows.at(-1).at);
    assert.equal(verifier.valid, true);
    assert.equal(report.acceptanceCoverage, 'complete');
    assert.equal(report.sustainedGrowth, verifier.growth > 0);
    assert.equal(report.sustainedGrowth, true);
});

test('requires every acceptance metric while diagnostic-only omissions stay unavailable', () => {
    const missingSync = [capture({ minutes: 60 }), capture({ after: true, minutes: 60 })];
    missingSync.forEach(data => data.samples.forEach(sample => { delete sample.controller.syncMs; }));
    const missingSyncReport = compare(...missingSync);
    assert.equal(missingSyncReport.acceptance.criteria.syncImprovementAtLeast10Percent, null);
    assert.equal(missingSyncReport.verdict, 'INCONCLUSIVE');

    const missingCadence = [capture({ minutes: 60 }), capture({ after: true, minutes: 60 })];
    missingCadence.forEach(data => { delete data.events.controlIntervalMs; });
    const missingCadenceReport = compare(...missingCadence);
    assert.equal(missingCadenceReport.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(missingCadenceReport.verdict, 'INCONCLUSIVE');

    const withoutDiagnostics = [capture({ minutes: 60 }), capture({ after: true, minutes: 60 })];
    withoutDiagnostics.forEach(data => {
        delete data.events.controllerExecutionMs;
        delete data.events.eventLoopDelayMs;
        for (const sample of data.samples) {
            delete sample.encoder;
            delete sample.cpu;
            delete sample.nodeErrors;
            delete sample.fatalErrors;
            delete sample.stallCount;
            delete sample.stalls;
        }
    });
    const diagnosticReport = compare(...withoutDiagnostics);
    assert.equal(diagnosticReport.verdict, 'PASS');
    assert.deepEqual(diagnosticReport.acceptance.metricClasses.required, [
        'syncImprovementAtLeast10Percent', 'controlIntervalP95NoWorse', 'noSustainedRssGrowth'
    ]);
    assert.equal(diagnosticReport.windows.before.controller.executionMs.status, 'unavailable');
    assert.equal(diagnosticReport.windows.before.controller.executionMs.value, null);
    assert.equal(diagnosticReport.windows.before.eventLoop.delay.status, 'unavailable');
    assert.equal(diagnosticReport.windows.before.eventLoop.delay.value, null);
    assert.equal(diagnosticReport.windows.before.cpu.status, 'unavailable');
    assert.equal(diagnosticReport.windows.before.cpu.value, null);
    assert.equal(diagnosticReport.windows.before.encoder.status, 'unavailable');
    assert.equal(diagnosticReport.windows.before.encoder.publications.value, null);
    assert.equal(diagnosticReport.windows.before.nodeErrors.status, 'unavailable');
    assert.equal(diagnosticReport.windows.before.nodeErrors.errors.value, null);
    assert.equal(diagnosticReport.windows.before.eventLoop.stalls.status, 'unavailable');
    assert.equal(diagnosticReport.windows.before.eventLoop.stalls.value, null);
});

test('requires valid cadence percentiles in both windows', () => {
    function highCadenceCapture(after) {
        const data = capture({ after, minutes: 60 });
        const offset = after ? 3600 : 0;
        data.events.controlIntervalMs = controlIntervals(Array(240).fill(15000), offset);
        delete data.events.controllerExecutionMs;
        data.samples.forEach((sample, index) => {
            sample.controller.calls = 1 + index * 4;
            sample.controller.syncMs = 10 + index * 40;
        });
        return data;
    }
    const overRange = compare(highCadenceCapture(false), highCadenceCapture(true));
    assert.equal(overRange.matching.status, 'MATCHED');
    assert.equal(overRange.windows.before.controlInterval.p95Ms, 15000);
    assert.equal(overRange.windows.after.controlInterval.p95Ms, 15000);
    assert.equal(overRange.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(overRange.verdict, 'INCONCLUSIVE');
    assert.ok(overRange.missingEvidence.includes(
        'before control interval p95 15000 ms is outside the valid cadence range (0, 10000] ms.'));
    assert.ok(overRange.missingEvidence.includes(
        'after control interval p95 15000 ms is outside the valid cadence range (0, 10000] ms.'));

    for (const invalid of [0, -1, Number.NaN]) {
        const before = highCadenceCapture(false);
        const after = highCadenceCapture(true);
        if (invalid === 0) {
            before.events.controlIntervalMs.forEach(observation => { observation.durationMs = 0; });
            after.events.controlIntervalMs.forEach(observation => { observation.durationMs = 0; });
        } else {
            before.events.controlIntervalMs[0].durationMs = invalid;
            after.events.controlIntervalMs[0].durationMs = invalid;
        }
        assert.equal(compare(before, after).verdict, 'INCONCLUSIVE', `invalid cadence ${invalid}`);
    }
});

test('requires ordered non-overlapping windows and complete polling coverage', () => {
    function shiftCapture(data, seconds) {
        const shift = value => new Date(Date.parse(value) + seconds * 1000).toISOString();
        data.window.from = shift(data.window.from);
        data.window.to = shift(data.window.to);
        data.window.workloadFrom = shift(data.window.workloadFrom);
        data.window.workloadTo = shift(data.window.workloadTo);
        for (const event of data.events?.controllerExecutionMs || []) event.at = shift(event.at);
        for (const interval of data.events?.controlIntervalMs || []) interval.at = shift(interval.at);
        for (const sample of data.samples) {
            sample.at = shift(sample.at);
            sample.since = shift(sample.since);
            for (const stall of sample.stalls || []) stall.at = shift(stall.at);
        }
        return data;
    }
    const overlapping = compare(capture(), shiftCapture(capture({ after: true }), -3200));
    assert.equal(overlapping.matching.checks.windowsChronological, false);
    assert.equal(overlapping.verdict, 'INCONCLUSIVE');
    const reversed = compare(capture(), shiftCapture(capture({ after: true }), -4800));
    assert.equal(reversed.matching.checks.windowsChronological, false);
    const sparse = capture();
    sparse.samples = [sparse.samples[0], sparse.samples.at(-1)];
    assert.throws(() => validateCapture(sparse), /Unique performance sample poll coverage/);
    const clustered = capture();
    const times = [0, 1, 60, 61, 120, 121, 480, 481, 540, 541, 600];
    clustered.samples.forEach((sample, index) => { sample.at = iso(times[index]); sample.stalls = []; });
    assert.throws(() => validateCapture(clustered), /Unique performance sample poll coverage/);
    const leadingGap = capture();
    leadingGap.window.to = iso(6600);
    leadingGap.window.expectedSampleIntervalSeconds = 600;
    delete leadingGap.events.controlIntervalMs;
    leadingGap.samples.forEach((sample, index) => { sample.at = iso(120 + index * 600); sample.stalls = []; });
    assert.throws(() => validateCapture(leadingGap), /window-edge polls/);
    const trailingGap = capture();
    trailingGap.window.to = iso(6600);
    trailingGap.window.expectedSampleIntervalSeconds = 600;
    delete trailingGap.events.controlIntervalMs;
    trailingGap.samples.forEach((sample, index) => { sample.at = iso(index * 600); sample.stalls = []; });
    assert.throws(() => validateCapture(trailingGap), /window-edge polls/);
    const unobservedTrailingEdge = capture({ events: false });
    unobservedTrailingEdge.window.to = iso(9899);
    unobservedTrailingEdge.window.expectedSampleIntervalSeconds = 900;
    unobservedTrailingEdge.samples.forEach((sample, index) => { sample.at = iso(index * 894); sample.stalls = []; });
    assert.throws(() => validateCapture(unobservedTrailingEdge), /window edge exceeds 15 minutes/,
        'poll-slot coverage and 90% time coverage cannot hide an overlong trailing edge gap');
    const validTrailingEdge = structuredClone(unobservedTrailingEdge);
    validTrailingEdge.window.to = iso(9840);
    assert.equal(validateCapture(validTrailingEdge).status, 'valid', 'a 900-second trailing gap is inclusive');
    assert.equal(analyzeCapture(validTrailingEdge).coverage.maximumGapSeconds, 900,
        'the reported maximum coverage gap includes a valid 900-second trailing edge');
    const unobservedLeadingEdge = capture({ events: false });
    unobservedLeadingEdge.window.from = iso(-901);
    unobservedLeadingEdge.window.to = iso(9000);
    unobservedLeadingEdge.window.expectedSampleIntervalSeconds = 900;
    unobservedLeadingEdge.samples.forEach((sample, index) => { sample.at = iso(index * 900); sample.stalls = []; });
    assert.throws(() => validateCapture(unobservedLeadingEdge), /window edge exceeds 15 minutes/,
        'missing an expected leading poll cannot be hidden by adequate time coverage');
    const underpolledFlags = capture();
    underpolledFlags.window.flagSamples = 1;
    assert.throws(() => validateCapture(underpolledFlags), /poll counts must cover every performance sample/);
});

test('inconclusive when distributions are missing; never estimates percentiles from averages', () => {
    const report = compare(capture({ events: false }), capture({ after: true, events: false }));
    assert.equal(report.verdict, 'INCONCLUSIVE');
    assert.equal(report.windows.before.controller.executionMs.status, 'unavailable');
    assert.equal(report.windows.before.controlInterval.status, 'unavailable');
    assert.ok(report.missingEvidence.some(value => value.includes('per-call duration distribution')));
});

test('one control interval observation cannot stand in for per-call cadence coverage', () => {
    const before = capture();
    before.events.controlIntervalMs = controlIntervals([1]);
    const report = compare(before, capture({ after: true }));
    assert.equal(report.windows.before.controlInterval.status, 'unavailable');
    assert.equal(report.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(report.verdict, 'INCONCLUSIVE');
    const impossible = capture();
    impossible.events.controlIntervalMs = controlIntervals(Array(1200).fill(500)).map(row => ({ ...row, durationMs: 502 }));
    const rejected = compare(capture(), impossible);
    assert.equal(rejected.windows.after.controlInterval.status, 'inconsistent');
    assert.equal(rejected.verdict, 'INCONCLUSIVE');
    const ordinaryRate = capture({ callsScale: 0.05 });
    ordinaryRate.events.controlIntervalMs = controlIntervals(Array(59).fill(10000), 5);
    const realistic = analyzeCapture(ordinaryRate).controlInterval;
    assert.equal(realistic.status, 'unavailable',
        'one-short cadence cannot establish a whole-window percentile when the initial call counter is nonzero');
    assert.equal(realistic.p95Ms, undefined);
    const highRate = capture({ callsScale: 500 });
    highRate.events = { controllerExecutionMs: Array(250001).fill(0) };
    assert.throws(() => analyzeCapture(highRate), /maximum distribution observation count/);
});

test('excludes pre-window time from control interval coverage', () => {
    const leading = capture({ events: false });
    leading.events = {
        controlIntervalMs: controlIntervals([540000, ...Array(1199).fill(25)], -510),
        controllerExecutionMs: []
    };
    leading.samples.forEach((sample, index) => {
        sample.since = iso(-510);
        sample.controller.calls = index === 0 ? 1 : 1201;
        sample.controller.syncMs = index === 0 ? 0 : 12000;
    });

    const controlInterval = analyzeCapture(leading).controlInterval;
    assert.equal(controlInterval.status, 'unavailable');
    assert.equal(controlInterval.p95Ms, undefined);
    const report = compare(leading, capture({ after: true }));
    assert.equal(report.windows.before.controlInterval.status, 'unavailable');
    assert.equal(report.verdict, 'INCONCLUSIVE');
});

test('measures fractional cadence coverage without epoch-scale subtraction error', () => {
    const data = capture({ events: false });
    data.window.to = iso(520);
    data.window.workloadTo = iso(520);
    data.window.expectedSampleIntervalSeconds = 52;
    data.window.overTierCoverageSeconds = 520;
    data.samples.forEach((sample, index) => { sample.at = iso(index * 52); sample.stalls = []; });
    const intervals = Array.from({ length: 200000 }, (_, index) => ({
        at: new Date(start + Math.floor((index + 1) * 2.6)).toISOString(), durationMs: 2.6
    }));
    data.events = { controlIntervalMs: intervals };
    let completed = 0;
    data.samples.forEach(sample => {
        while (completed < intervals.length && Date.parse(intervals[completed].at) <= Date.parse(sample.at)) completed++;
        sample.controller.calls = completed + 1;
        sample.controller.syncMs = Math.round(completed / 10);
    });

    const report = analyzeCapture(data);
    assert.equal(report.controlInterval.samples, 200000);
    assert.equal(report.controlInterval.durationCoverage, 0.999999);
});

test('keeps the inclusive cadence-coverage cutoff stable under fractional summation', () => {
    function cutoffCapture(firstDurationMs) {
        const data = cropCapture(capture({ events: false }), 2);
        const intervals = [{ at: iso(107.8), durationMs: firstDurationMs }];
        for (let index = 1; index <= 1000; index++) {
            intervals.push({ at: iso(107.8 + Math.round(index * 0.2) / 1000), durationMs: 0.2 });
        }
        data.events = { controlIntervalMs: intervals };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = [1, 1, 1002][index];
            sample.controller.syncMs = 0;
            sample.stallCount = 0;
            sample.stalls = [];
        });
        return data;
    }

    const exact = analyzeCapture(cutoffCapture(107800.5)).controlInterval;
    assert.ok(exact.durationCoverage >= 0.9 && exact.durationCoverage <= 0.900002,
        'coverage at the inclusive 90% cutoff remains available despite adding 1,000 fractional durations');
    assert.equal(analyzeCapture(cutoffCapture(107799.9999)).controlInterval.status, 'unavailable',
        'a real shortfall below the threshold is not hidden by the numeric tolerance');
});

test('clips complete-series cadence coverage after shared timestamp adjustment', () => {
    const data = capture({ events: false });
    data.samples = [data.samples[0], data.samples.at(-1)];
    data.samples.forEach((sample, index) => {
        const atSeconds = index * 600;
        sample.at = iso(atSeconds);
        sample.controller = { calls: index === 0 ? 1 : 4, syncMs: index === 0 ? 0 : 540000 };
        sample.stalls = [];
    });
    data.window.expectedSampleIntervalSeconds = 600;
    data.window.to = iso(600);
    data.window.workloadTo = iso(600);
    data.window.revisionSamples = data.samples.length;
    data.window.flagSamples = data.samples.length;
    data.window.overTierCoverageSeconds = 600;
    data.events = { controlIntervalMs: [
        { at: iso(180), durationMs: 180000 },
        { at: iso(360), durationMs: 180001 },
        { at: iso(540), durationMs: 179999 }
    ] };

    assert.equal(validateCapture(data).status, 'valid', 'the poll and sync evidence remains internally consistent');
    const report = analyzeCapture(data);
    assert.equal(report.coverage.measuredSeconds, 600);
    assert.equal(report.controlInterval.status, 'unavailable');
    assert.equal(report.controlInterval.p95Ms, undefined,
        'the shared -0.5 ms adjustment clips coverage below the inclusive cutoff');
});

test('accepts the inclusive 1 ms cadence residual boundary despite fractional summation', () => {
    function residualCapture(lastAt) {
        const data = capture({ events: false });
        data.events = { controlIntervalMs: [
            { at: iso(10), durationMs: 0.1 },
            ...Array.from({ length: 10 }, () => ({ at: iso(10), durationMs: 0.1 })),
            ...Array.from({ length: 10 }, () => ({ at: lastAt, durationMs: 0.1 }))
        ] };
        return data;
    }

    assert.equal(validateCapture(residualCapture(iso(10.001))).status, 'valid');
    assert.equal(validateCapture(residualCapture(iso(10))).status, 'inconsistent',
        'a genuine residual spread greater than 1 ms remains inconsistent');
});

test('compensates fractional execution duration sums at the inclusive poll boundary', () => {
    function executionCapture(syncMs) {
        const data = cropCapture(capture({ events: false }), 1);
        data.samples.forEach((sample, index) => {
            sample.controller.calls = index === 0 ? 0 : 120;
            sample.controller.syncMs = index === 0 ? 0 : syncMs;
        });
        data.events = { controllerExecutionMs: Array.from({ length: 120 }, (_, index) => ({
            at: iso(index * 0.5 + 0.5), durationMs: 0.1
        })) };
        return data;
    }

    assert.equal(validateCapture(executionCapture(13)).status, 'valid',
        '120 executions of 0.1 ms exactly fit a 13 ms cumulative sync delta with a 1 ms allowance');
    assert.equal(validateCapture(executionCapture(13.0001)).status, 'inconsistent',
        'fractional summation must not mask a real excess beyond the 1 ms allowance');
});

test('bounds complete cadence intervals by process age, initial calls and timestamp precision', () => {
    function compactCompleteCapture(firstDurationMs, initialCalls = 0) {
        const data = capture({ events: false });
        const intervals = [
            { at: iso(60), durationMs: firstDurationMs },
            { at: iso(210), durationMs: 150000 },
            { at: iso(360), durationMs: 150000 },
            { at: iso(510), durationMs: 150000 },
            { at: iso(600), durationMs: 90000 }
        ];
        data.events = { controllerExecutionMs: [], controlIntervalMs: intervals };
        data.samples.forEach(sample => {
            const completed = intervals.filter(interval => Date.parse(interval.at) <= Date.parse(sample.at)).length;
            sample.controller.calls = initialCalls + completed;
            sample.controller.syncMs = completed * 10;
        });
        return data;
    }

    assert.equal(validateCapture(compactCompleteCapture(121000, 1)).status, 'inconsistent',
        'the preceding call cannot start before the Node-RED process existed');
    assert.equal(validateCapture(compactCompleteCapture(60002)).status, 'inconsistent',
        'a preceding call inside the measured window cannot be hidden by a zero initial call counter');

    function roundedFirstStartCapture(firstDurationMs, initialCalls = 1) {
        const data = capture({ events: false });
        const intervals = [
            { at: iso(0.01), durationMs: firstDurationMs },
            { at: iso(10.01), durationMs: 10000 }
        ];
        data.events = { controllerExecutionMs: [], controlIntervalMs: intervals };
        data.samples.forEach(sample => {
            const calls = initialCalls + (Date.parse(sample.at) === start ? 0 : 2);
            sample.controller.calls = calls;
            sample.controller.syncMs = calls;
        });
        return data;
    }

    assert.equal(validateCapture(roundedFirstStartCapture(9.6)).status, 'valid',
        'a complete series with its predecessor counted before the window is feasible within timestamp rounding');
    assert.equal(validateCapture(roundedFirstStartCapture(9.6, 0)).status, 'inconsistent',
        'a complete series cannot hide its predecessor when the initial call counter is zero');
    assert.equal(validateCapture(roundedFirstStartCapture(8.6)).status, 'inconsistent',
        'a 1.4 ms inferred start is genuinely inside the measured window');

    const roundedCompleteStart = capture({ after: true });
    roundedCompleteStart.events.controlIntervalMs[0].durationMs = 499.2;
    assert.equal(validateCapture(roundedCompleteStart).status, 'inconsistent',
        'the shared rounding range cannot place a complete-series predecessor after the first sample');
    const roundedCompletePredecessorBeforeWindow = capture({ after: true });
    roundedCompletePredecessorBeforeWindow.events.controlIntervalMs[0].durationMs = 501;
    roundedCompletePredecessorBeforeWindow.samples.forEach(sample => { sample.controller.calls--; });
    assert.equal(validateCapture(roundedCompletePredecessorBeforeWindow).status, 'inconsistent',
        'zero initial calls cannot hide a predecessor forced before the first sample by shared rounding');

    const predecessorAtBirthWithInitialWork = capture({ events: false });
    predecessorAtBirthWithInitialWork.events = {
        controllerExecutionMs: [], controlIntervalMs: [{ at: iso(60), durationMs: 61000 }]
    };
    predecessorAtBirthWithInitialWork.samples.forEach((sample, index) => {
        sample.since = iso(-1);
        sample.controller.calls = index === 0 ? 1 : 2;
        sample.controller.syncMs = index === 0 ? 10 : 20;
    });
    assert.equal(validateCapture(predecessorAtBirthWithInitialWork).status, 'inconsistent',
        'the predecessor cannot complete at process birth when initial sync work already occurred');
});

test('assigns fractional one-short inferred calls by feasible range and counters at distant dates', () => {
    function nearBoundaryCapture(daysFromBase, side, firstDurationMs = 0.6, laterOffsetMs = 0) {
        const data = capture({ events: false });
        const dateOffsetMs = daysFromBase * 86400000;
        const stamp = seconds => new Date(start + dateOffsetMs + seconds * 1000).toISOString();
        for (const key of ['from', 'to', 'workloadFrom', 'workloadTo']) {
            const relativeSeconds = (Date.parse(data.window[key]) - start) / 1000;
            data.window[key] = stamp(relativeSeconds);
        }
        data.samples.forEach((sample, index) => {
            sample.at = stamp(index * 60);
            sample.since = stamp(-60);
            sample.stalls = (sample.stalls || []).map(event => ({ ...event,
                at: stamp((Date.parse(event.at) - start) / 1000) }));
        });
        const intervals = [{ at: stamp(60.001), durationMs: firstDurationMs }];
        for (let index = 0; index < 1198; index++) {
            intervals.push({ at: stamp(60.451 + laterOffsetMs / 1000 + index * 0.45), durationMs: 450 });
        }
        data.events = { controllerExecutionMs: [], controlIntervalMs: intervals };
        data.samples.forEach(sample => {
            const elapsedSeconds = (Date.parse(sample.at) - Date.parse(data.samples[0].at)) / 1000;
            const observed = intervals.filter(interval => laterOffsetMs < 0
                ? Date.parse(interval.at) < Date.parse(sample.at)
                : Date.parse(interval.at) <= Date.parse(sample.at)).length;
            const inferred = Number(elapsedSeconds > 60 || side === 'left' && elapsedSeconds === 60);
            sample.controller.calls = observed + inferred;
            sample.controller.syncMs = sample.controller.calls;
        });
        return data;
    }

    for (const day of [0, 10000]) {
        for (const side of ['left', 'right']) {
            const report = analyzeCapture(nearBoundaryCapture(day, side));
            assert.notEqual(report.controlInterval.status, 'inconsistent', `${side} poll assignment at day ${day}`);
            assert.notEqual(report.controller.syncMsPerSecond.status, 'inconsistent', `${side} sync assignment at day ${day}`);
        }
    }
    assert.equal(validateCapture(nearBoundaryCapture(10000, 'left', 0.4999)).status, 'inconsistent',
        'counters cannot place an inferred call left of a boundary when its entire feasible range is right of it');
    assert.equal(validateCapture(nearBoundaryCapture(10000, 'right', 1.5001)).status, 'inconsistent',
        'counters cannot place an inferred call right of a boundary when its entire feasible range is left of it');
    assert.equal(validateCapture(nearBoundaryCapture(0, 'left', 0.6, 1)).status, 'inconsistent',
        'later cadence intervals can force an inferred call to the other side of a poll boundary');
    assert.notEqual(validateCapture(nearBoundaryCapture(0, 'right', 0.6, 1)).status, 'inconsistent',
        'the side forced by later cadence intervals remains feasible');
    assert.notEqual(validateCapture(nearBoundaryCapture(0, 'left', 1, -1)).status, 'inconsistent',
        'a later residual forcing the inferred call just before a boundary is included in its left-poll counters');
    assert.equal(validateCapture(nearBoundaryCapture(0, 'right', 1, -1)).status, 'inconsistent',
        'counters cannot place a narrowed inferred call after a boundary when its feasible range is before it');

    function oneShortBoundaryCapture(shiftBoundaryNeighbor) {
        const data = capture({ events: false });
        const intervals = controlIntervals(Array(1200).fill(500)).slice(1);
        if (shiftBoundaryNeighbor) {
            const shifted = intervals[40];
            intervals[40] = { ...shifted, at: new Date(Date.parse(shifted.at) + 1).toISOString() };
        }
        data.events = { controlIntervalMs: intervals, controllerExecutionMs: [] };
        data.samples.forEach(sample => {
            const at = Date.parse(sample.at);
            const inferred = Number(at > start);
            const observed = intervals.filter(interval => Date.parse(interval.at) <= at).length;
            sample.controller.calls = inferred + observed;
            sample.controller.syncMs = inferred + observed;
        });
        return data;
    }
    assert.equal(validateCapture(oneShortBoundaryCapture(false)).status, 'valid');
    assert.equal(compare(oneShortBoundaryCapture(true), capture({ after: true })).verdict, 'INCONCLUSIVE',
        'later timestamp rounding cannot force a recorded boundary call after the poll whose counter includes it');
    const inferredCallAtWindowStart = capture({ after: true });
    inferredCallAtWindowStart.samples.forEach((sample, index) => {
        if (index > 0) sample.controller.calls++;
    });
    assert.equal(validateCapture(inferredCallAtWindowStart).status, 'inconsistent',
        'poll-boundary assignments cannot force the inferred first call to or before the first sample');

    function completeBoundaryCapture(shiftBoundaryNeighbor) {
        const data = capture({ events: false });
        const intervals = controlIntervals(Array(1200).fill(500));
        if (shiftBoundaryNeighbor) {
            const shifted = intervals[40];
            intervals[40] = { ...shifted, at: new Date(Date.parse(shifted.at) + 1).toISOString() };
        }
        data.events = { controlIntervalMs: intervals, controllerExecutionMs: [] };
        data.samples.forEach(sample => {
            const at = Date.parse(sample.at);
            const calls = 1 + intervals.filter(interval => Date.parse(interval.at) <= at).length;
            sample.controller.calls = calls;
            sample.controller.syncMs = calls;
        });
        return data;
    }
    assert.equal(validateCapture(completeBoundaryCapture(false)).status, 'valid');
    assert.equal(validateCapture(completeBoundaryCapture(true)).status, 'inconsistent',
        'complete-series boundary calls must follow the poll side forced by common timestamp rounding');

    const conflictingBoundaryAssignments = cropCapture(capture({ events: false }), 3);
    const conflictingIntervals = controlIntervals(Array(241).fill(500));
    conflictingIntervals[1].durationMs = 499.8;
    conflictingIntervals[120].durationMs = 499.8;
    conflictingBoundaryAssignments.events = { controlIntervalMs: conflictingIntervals, controllerExecutionMs: [] };
    conflictingBoundaryAssignments.samples.forEach(sample => {
        const at = Date.parse(sample.at);
        const calls = conflictingIntervals.filter(interval => Date.parse(interval.at) < at ||
            Date.parse(interval.at) === at && at !== start + 120000).length;
        sample.controller.calls = calls + 1;
        sample.controller.syncMs = calls;
    });
    const feasibleBoundaryAssignments = structuredClone(conflictingBoundaryAssignments);
    feasibleBoundaryAssignments.events.controlIntervalMs.forEach(interval => { interval.durationMs = 500; });
    assert.equal(validateCapture(feasibleBoundaryAssignments).status, 'valid',
        'the nonzero initial call counter allows a complete series with feasible shared rounding');
    assert.equal(validateCapture(conflictingBoundaryAssignments).status, 'inconsistent',
        'two boundary assignments that separately fit timestamp rounding must share one feasible adjustment');

    const conflictingInferredBoundaryAssignments = cropCapture(capture({ events: false }), 3);
    const inferredIntervals = controlIntervals(Array(240).fill(500), 60);
    inferredIntervals[1].durationMs = 500.2;
    conflictingInferredBoundaryAssignments.events = { controlIntervalMs: inferredIntervals, controllerExecutionMs: [] };
    conflictingInferredBoundaryAssignments.samples.forEach(sample => {
        const at = Date.parse(sample.at);
        const observed = inferredIntervals.filter(interval => Date.parse(interval.at) <= at).length;
        const inferred = Number(at > start + 60000);
        const calls = observed + inferred;
        sample.controller.calls = calls;
        sample.controller.syncMs = calls;
    });
    assert.equal(validateCapture(conflictingInferredBoundaryAssignments).status, 'inconsistent',
        'the inferred first call and a recorded boundary call cannot require opposite adjustments');

    const executionOutsideNarrowedRange = nearBoundaryCapture(10000, 'right', 0.6, 1);
    const distantBoundaryAt = new Date(start + 10000 * 86400000 + 60000).toISOString();
    executionOutsideNarrowedRange.events.controllerExecutionMs = [{ at: distantBoundaryAt, durationMs: 0 }];
    assert.equal(validateCapture(executionOutsideNarrowedRange).status, 'inconsistent',
        'an execution timestamp cannot match the one-short call outside the cadence-narrowed timestamp range');

    const oversizedInferredExecution = nearBoundaryCapture(0, 'right');
    oversizedInferredExecution.events.controllerExecutionMs = [{ at: iso(60.001), durationMs: 10 }];
    assert.equal(analyzeCapture(oversizedInferredExecution).controller.executionMs.status, 'inconsistent',
        'inferred executions must fit cadence capacity clipped to their counter-assigned poll');
});

test('control interval evidence must align with per-poll call counts and elapsed spans', () => {
    const lateCalls = capture();
    lateCalls.samples.forEach(sample => { sample.controller.calls = 0; sample.controller.syncMs = 0; });
    lateCalls.samples.at(-1).controller = { calls: 1200, syncMs: 1200 };
    const report = compare(lateCalls, capture({ after: true }));
    assert.equal(report.windows.before.controlInterval.status, 'inconsistent');
    assert.equal(report.matching.checks.controlIntervalEvidenceConsistent, false);
    assert.equal(report.verdict, 'INCONCLUSIVE');

    const partialLateCalls = capture();
    partialLateCalls.samples.forEach(sample => { sample.controller.calls = 0; sample.controller.syncMs = 0; });
    partialLateCalls.samples.at(-1).controller = { calls: 1200, syncMs: 1200 };
    partialLateCalls.events.controlIntervalMs = partialLateCalls.events.controlIntervalMs.slice(0, 120);
    const partialReport = compare(partialLateCalls, capture({ after: true }));
    assert.equal(partialReport.windows.before.controlInterval.status, 'inconsistent');
    assert.equal(partialReport.matching.status, 'INCONCLUSIVE');
    assert.equal(partialReport.verdict, 'INCONCLUSIVE');

    const missingLastCadence = capture();
    missingLastCadence.events.controlIntervalMs.pop();
    const missingLastReport = compare(missingLastCadence, capture({ after: true }));
    assert.notEqual(missingLastReport.windows.before.controlInterval.status, 'inconsistent',
        'a feasible export missing its final cadence row is partial evidence, not contradictory evidence');
    assert.equal(missingLastReport.windows.before.controlInterval.status, 'unavailable');
    assert.equal(missingLastReport.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(missingLastReport.verdict, 'INCONCLUSIVE');

    const missingLastAfterOpening = capture();
    missingLastAfterOpening.events.controlIntervalMs = controlIntervals([
        2500, ...Array(1199).fill(499)
    ], -2).slice(0, -1);
    missingLastAfterOpening.events.controllerExecutionMs = [];
    const observedCadenceTimes = missingLastAfterOpening.events.controlIntervalMs.map(interval => Date.parse(interval.at));
    missingLastAfterOpening.samples.forEach((sample, index) => {
        const observedCalls = observedCadenceTimes.filter(at => at <= Date.parse(sample.at)).length;
        sample.controller.calls = 1 + observedCalls + Number(index === missingLastAfterOpening.samples.length - 1);
        sample.controller.syncMs = 10 + sample.controller.calls - 1;
    });
    assert.equal(validateCapture(missingLastAfterOpening).status, 'valid',
        'a pre-window predecessor disproves an opening-only omission but remains feasible partial evidence');
    const missingLastAfterOpeningReport = compare(missingLastAfterOpening, capture({ after: true }));
    assert.equal(missingLastAfterOpeningReport.windows.before.controlInterval.status, 'unavailable');
    assert.equal(missingLastAfterOpeningReport.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(missingLastAfterOpeningReport.verdict, 'INCONCLUSIVE');

    const missingLastWithOpeningTie = capture();
    missingLastWithOpeningTie.events.controlIntervalMs = controlIntervals(Array(1200).fill(499.6), 0.0004).slice(0, -1);
    missingLastWithOpeningTie.events.controllerExecutionMs = [];
    const tiedCadenceTimes = missingLastWithOpeningTie.events.controlIntervalMs.map(interval => Date.parse(interval.at));
    missingLastWithOpeningTie.samples.forEach((sample, index) => {
        const observedCalls = tiedCadenceTimes.filter(at => at <= Date.parse(sample.at)).length;
        sample.controller.calls = 1 + observedCalls + Number(index === missingLastWithOpeningTie.samples.length - 1);
        sample.controller.syncMs = 10 + sample.controller.calls - 1;
    });
    assert.equal(validateCapture(missingLastWithOpeningTie).status, 'valid',
        'a rounded opening predecessor that straddles the window does not overfill a fully accounted first poll');
    const missingLastWithOpeningTieReport = compare(missingLastWithOpeningTie, capture({ after: true }));
    assert.equal(missingLastWithOpeningTieReport.windows.before.controlInterval.status, 'unavailable');
    assert.equal(missingLastWithOpeningTieReport.acceptance.criteria.controlIntervalP95NoWorse, null);

    const missingInteriorCadence = capture();
    missingInteriorCadence.events.controlIntervalMs.splice(600, 1);
    const missingInteriorValidation = validateCapture(missingInteriorCadence);
    const missingInteriorReport = compare(missingInteriorCadence, capture({ after: true }));
    assert.equal(missingInteriorValidation.status, 'valid',
        'a single interior omission falls back to feasible partial-series reconciliation');
    assert.equal(missingInteriorReport.windows.before.controlInterval.status, 'unavailable');
    assert.equal(missingInteriorReport.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(missingInteriorReport.verdict, 'INCONCLUSIVE');

    function partialOpeningCadence(firstPollCalls) {
        const data = capture({ events: false });
        data.events = { controlIntervalMs: [
            { at: iso(10), durationMs: 10 },
            { at: iso(180), durationMs: 170 }
        ] };
        const additionalCalls = 4 - firstPollCalls;
        data.samples.forEach((sample, index) => {
            const elapsedSeconds = index * 60;
            const calls = (index > 0 ? firstPollCalls : 0) +
                (elapsedSeconds >= 180 ? 1 : 0) + (elapsedSeconds >= 240 ? additionalCalls - 1 : 0);
            sample.controller.calls = calls;
            sample.controller.syncMs = calls;
        });
        return data;
    }
    assert.equal(validateCapture(partialOpeningCadence(1)).status, 'inconsistent',
        'one call cannot represent both the predecessor at the opening boundary and the first observed completion');
    assert.equal(validateCapture(partialOpeningCadence(2)).status, 'valid',
        'two first-poll calls provide a feasible predecessor and first observed completion');

    function partialIntervalGapCapture(interiorCalls) {
        const data = capture({ events: false });
        data.events = { controlIntervalMs: [
            { at: iso(190), durationMs: 180000 },
            { at: iso(220), durationMs: 30000 }
        ] };
        data.samples.forEach((sample, index) => {
            const calls = 1 + Number(index >= 1) + (index >= 2 ? interiorCalls : 0) +
                (index >= 4 ? 3 - interiorCalls : 0);
            sample.controller.calls = calls;
            sample.controller.syncMs = 10 + calls - 1;
        });
        return data;
    }
    const noInteriorCall = partialIntervalGapCapture(0);
    assert.equal(validateCapture(noInteriorCall).status, 'valid',
    'zero call delta is feasible in a poll wholly inside the observed 180-second cadence interval');
    assert.equal(validateCapture(partialIntervalGapCapture(1)).status, 'inconsistent',
        'a positive call delta cannot occur wholly inside a known inter-completion interval');

    function openingCompletion(firstPollCalls) {
        const data = capture();
        data.events.controlIntervalMs = [{ at: iso(0), durationMs: 1 }];
        data.events.controllerExecutionMs = [];
        data.samples[1].controller.calls = data.samples[0].controller.calls + firstPollCalls;
        data.samples[1].controller.syncMs = data.samples[0].controller.syncMs + firstPollCalls;
        if (firstPollCalls === 0) {
            for (let index = 2; index < data.samples.length; index++) {
                data.samples[index].controller.calls = data.samples[index - 1].controller.calls + 120;
            }
        }
        return data;
    }
    assert.equal(validateCapture(openingCompletion(1)).status, 'valid',
        'a cadence completion rounded to the opening sample can use available first-poll call capacity');
    assert.equal(validateCapture(openingCompletion(0)).status, 'inconsistent',
        'a cadence completion rounded to the opening sample cannot use a poll with no call capacity');

    const impossibleOpeningCadence = capture();
    impossibleOpeningCadence.events.controlIntervalMs = [
        { at: iso(0), durationMs: 500 },
        { at: iso(0.499), durationMs: 500 },
        ...Array.from({ length: 1198 }, (_, index) => ({ at: iso(0.999 + index * 0.5), durationMs: 500 }))
    ];
    impossibleOpeningCadence.events.controllerExecutionMs = [];
    impossibleOpeningCadence.samples.forEach((sample, index) => {
        const observedCalls = impossibleOpeningCadence.events.controlIntervalMs
            .filter(interval => Date.parse(interval.at) <= Date.parse(sample.at)).length;
        sample.controller.calls = index === 0 ? 1 : 1 + observedCalls;
        sample.controller.syncMs = 10 + sample.controller.calls - 1;
    });
    assert.equal(validateCapture(impossibleOpeningCadence).status, 'inconsistent',
        'a complete series cannot place its opening completion before the measured window to satisfy later cadence spacing');

    function openingExecution(firstPollCalls, durationMs) {
        const data = capture({ events: false });
        data.events = { controllerExecutionMs: [{ at: iso(0), durationMs }] };
        data.samples[1].controller.calls = firstPollCalls;
        data.samples[1].controller.syncMs = data.samples[0].controller.syncMs +
            (firstPollCalls > 0 ? durationMs : 0);
        if (firstPollCalls === 0) {
            for (let index = 2; index < data.samples.length; index++) {
                data.samples[index].controller.calls = data.samples[index - 1].controller.calls + 120;
            }
        }
        return data;
    }
    assert.equal(validateCapture(openingExecution(1, 0.25)).status, 'valid',
        'an execution rounded to the opening sample can use available first-poll call capacity');
    assert.equal(validateCapture(openingExecution(0, 0)).status, 'inconsistent',
        'an execution rounded to the opening sample cannot use a poll with no call capacity');
    assert.equal(validateCapture(openingExecution(1, 0.75)).status, 'inconsistent',
        'an opening-rounded execution too long to start inside the window is inconsistent');
    const serialExecutionsAtOpening = capture({ events: false });
    serialExecutionsAtOpening.events = { controllerExecutionMs: [
        { at: iso(0), durationMs: 0.5 }, { at: iso(0), durationMs: 0.5 }
    ] };
    assert.equal(validateCapture(serialExecutionsAtOpening).status, 'inconsistent',
        'multiple opening-rounded executions must fit a serial schedule wholly inside the measured window');

    const noBoundaryCalls = capture();
    noBoundaryCalls.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 0 : index < 10 ? 1 : 1200;
        sample.controller.syncMs = index === 0 ? 0 : index < 10 ? 1 : 1200;
    });
    noBoundaryCalls.events.controlIntervalMs = [{ at: iso(300), durationMs: 1 }];
    const boundaryReport = compare(noBoundaryCalls, capture({ after: true }));
    assert.equal(boundaryReport.windows.before.controlInterval.status, 'inconsistent');
    assert.equal(boundaryReport.matching.checks.controlIntervalEvidenceConsistent, false);
    assert.equal(boundaryReport.verdict, 'INCONCLUSIVE');

    const boundaryCall = capture();
    boundaryCall.samples.forEach((sample, index) => {
        const calls = index === 0 ? 0 : index * 120;
        sample.controller.calls = calls;
        sample.controller.syncMs = index === 0 ? 0 : index === 1 ? 1190 : index * 1200;
    });
    boundaryCall.events.controllerExecutionMs = [
        ...executionObservations([10, 11, 12, 13]), { at: iso(60), durationMs: 10 }
    ];
    assert.equal(analyzeCapture(boundaryCall).controller.executionMs.samples, 5);
    boundaryCall.samples[1].controller.syncMs = 5;
    assert.equal(analyzeCapture(boundaryCall).controller.executionMs.status, 'inconsistent');

    const oversubscribedBoundaries = capture();
    oversubscribedBoundaries.events.controllerExecutionMs = [];
    oversubscribedBoundaries.samples.forEach((sample, index) => {
        const calls = index === 0 ? 0 : index < 10 ? 2 : 3;
        sample.controller.calls = calls;
        sample.controller.syncMs = calls * 10;
    });
    oversubscribedBoundaries.events.controlIntervalMs = [
        { at: iso(540), durationMs: 500 }, { at: iso(600), durationMs: 60000 }
    ];
    const oversubscribed = analyzeCapture(oversubscribedBoundaries).controlInterval;
    assert.equal(oversubscribed.status, 'inconsistent');

    const impossibleTimeline = capture();
    impossibleTimeline.events.controlIntervalMs.forEach((observation, index) => {
        observation.at = iso((Math.floor(index / 120) + 1) * 60);
    });
    const impossibleReport = compare(impossibleTimeline, capture({ after: true }));
    assert.equal(impossibleReport.windows.before.controlInterval.status, 'inconsistent');
    assert.equal(impossibleReport.matching.status, 'INCONCLUSIVE');
    assert.equal(impossibleReport.matching.checks.controlIntervalEvidenceConsistent, false);
    assert.equal(impossibleReport.verdict, 'INCONCLUSIVE');

    const cumulativeDrift = capture();
    cumulativeDrift.events.controlIntervalMs.forEach(observation => { observation.durationMs = 499; });
    const drift = compare(cumulativeDrift, capture({ after: true }));
    assert.equal(drift.windows.before.controlInterval.status, 'inconsistent');
    assert.equal(drift.matching.status, 'INCONCLUSIVE');
    assert.equal(drift.verdict, 'INCONCLUSIVE');

    const alternatingRounding = capture();
    alternatingRounding.events.controlIntervalMs[1].durationMs = 499;
    alternatingRounding.events.controlIntervalMs[2].durationMs = 502;
    const alternating = compare(alternatingRounding, capture({ after: true }));
    assert.equal(alternating.windows.before.controlInterval.status, 'inconsistent');
    assert.equal(alternating.verdict, 'INCONCLUSIVE');

    const totalOverrun = capture();
    totalOverrun.events.controlIntervalMs[1].durationMs = 502;
    assert.equal(validateCapture(totalOverrun).status, 'inconsistent');
    const overrun = compare(totalOverrun, capture({ after: true }));
    assert.equal(overrun.windows.before.controlInterval.status, 'inconsistent');
    assert.equal(overrun.matching.status, 'INCONCLUSIVE');
    assert.equal(overrun.verdict, 'INCONCLUSIVE');

    const inferredCallOutsideCounters = capture();
    inferredCallOutsideCounters.events.controllerExecutionMs = [];
    const durations = [2000, ...Array(117).fill(4570), 4310];
    inferredCallOutsideCounters.events.controlIntervalMs = controlIntervals(durations);
    inferredCallOutsideCounters.samples.forEach((sample, index) => {
        const at = sample.at;
        const observedCalls = inferredCallOutsideCounters.events.controlIntervalMs
            .filter(observation => Date.parse(observation.at) <= Date.parse(at)).length;
        const calls = observedCalls + (index === 10 ? 1 : 0);
        sample.controller.calls = calls;
        sample.controller.syncMs = calls * 10;
    });
    const inferredCall = analyzeCapture(inferredCallOutsideCounters).controlInterval;
    assert.equal(inferredCall.status, 'inconsistent');

    function partialLeadingInterval(firstPollCalls) {
        const data = capture({ events: false });
        data.events = { controlIntervalMs: [{ at: iso(10), durationMs: 500 }] };
        data.samples.forEach((sample, index) => {
            const calls = index === 0 ? 0 : index === 1 ? firstPollCalls : 1200;
            sample.controller.calls = calls;
            sample.controller.syncMs = calls * 10;
        });
        return data;
    }
    assert.equal(validateCapture(partialLeadingInterval(1)).status, 'inconsistent',
        'a partial series cannot omit the preceding call when its first recorded interval starts in the measured poll');
    assert.equal(validateCapture(partialLeadingInterval(2)).status, 'valid',
        'the predecessor may be supplied by the counter even when its interval observation is omitted');

    const impossiblePartialPredecessor = cropCapture(capture({ events: false }), 2);
    impossiblePartialPredecessor.events = { controlIntervalMs: [
        { at: iso(10), durationMs: 1000 }, { at: iso(80), durationMs: 10000 }
    ], controllerExecutionMs: [] };
    impossiblePartialPredecessor.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 10, 11][index];
        sample.controller.syncMs = [0, 10, 11][index];
    });
    assert.equal(validateCapture(impossiblePartialPredecessor).status, 'inconsistent',
        'every implied predecessor must fit its own poll call capacity');

    function partialCallStartingBeforeCapture(initialCalls) {
        const data = cropCapture(capture({ events: false }), 2);
        data.events = { controlIntervalMs: [{ at: iso(10), durationMs: 20000 }] };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = initialCalls + (index > 0 ? 1 : 0);
            sample.controller.syncMs = initialCalls ? [10000, 20000, 20000][index] : [0, 10000, 10000][index];
        });
        return data;
    }
    assert.equal(validateCapture(partialCallStartingBeforeCapture(0)).status, 'inconsistent',
        'a call starting before the capture cannot fit a zero initial-call counter');
    const initialCall = validateCapture(partialCallStartingBeforeCapture(1));
    assert.notEqual(initialCall.status, 'inconsistent',
        'an initial call can account for a partial interval whose start predates the capture');

    const representedPartialPredecessor = cropCapture(capture({ events: false }), 2);
    representedPartialPredecessor.events = { controlIntervalMs: [
        { at: iso(9), durationMs: 9000 }, { at: iso(10), durationMs: 1000 }
    ], controllerExecutionMs: [] };
    representedPartialPredecessor.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 3, 3][index];
        sample.controller.syncMs = [0, 10, 10][index];
    });
    assert.equal(validateCapture(representedPartialPredecessor).status, 'valid',
        'a predecessor coincident with an observed cadence completion is counted only once');

    const wrongPollExecutionDedup = cropCapture(capture({ events: false }), 2);
    wrongPollExecutionDedup.events = {
        controlIntervalMs: [{ at: iso(80), durationMs: 19999.2 }],
        controllerExecutionMs: [{ at: iso(60), durationMs: 10 }]
    };
    wrongPollExecutionDedup.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 3, 4][index];
        sample.controller.syncMs = [0, 10, 10][index];
    });
    assert.equal(validateCapture(wrongPollExecutionDedup).status, 'inconsistent',
        'a completion assigned to the left poll cannot stand in for a predecessor that must consume the right poll');

    const wrongPollCadenceDedup = cropCapture(capture({ events: false }), 3);
    wrongPollCadenceDedup.events = {
        controlIntervalMs: [
            { at: iso(60), durationMs: 60000 }, { at: iso(80), durationMs: 19999.2 }
        ], controllerExecutionMs: []
    };
    wrongPollCadenceDedup.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 1, 2, 4][index];
        sample.controller.syncMs = 0;
    });
    assert.equal(validateCapture(wrongPollCadenceDedup).status, 'inconsistent',
        'a boundary cadence completion forced left by the residual call capacity cannot represent a right-poll predecessor');

    const boundaryRowWithLaterExecution = cropCapture(capture({ events: false }), 3);
    boundaryRowWithLaterExecution.events = {
        controlIntervalMs: [
            { at: iso(60), durationMs: 60000 }, { at: iso(80), durationMs: 19999.2 }
        ],
        controllerExecutionMs: [{ at: iso(90), durationMs: 0 }]
    };
    boundaryRowWithLaterExecution.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 1, 3, 5][index];
        sample.controller.syncMs = 0;
    });
    assert.equal(validateCapture(boundaryRowWithLaterExecution).status, 'inconsistent',
        'an interior unmatched execution consumes poll capacity before a boundary cadence row can be reused');

    const zeroDurationSelfPredecessor = cropCapture(capture({ events: false }), 2);
    zeroDurationSelfPredecessor.events = {
        controlIntervalMs: [{ at: iso(80), durationMs: 0 }], controllerExecutionMs: []
    };
    zeroDurationSelfPredecessor.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 3, 4][index];
        sample.controller.syncMs = 0;
    });
    assert.equal(validateCapture(zeroDurationSelfPredecessor).status, 'inconsistent',
        'an interval cannot reuse its own zero-duration completion as its preceding call');

    zeroDurationSelfPredecessor.events.controllerExecutionMs = [{ at: iso(80), durationMs: 0 }];
    assert.equal(validateCapture(zeroDurationSelfPredecessor).status, 'inconsistent',
        'an execution matched to the interval itself is not an earlier predecessor completion');

    const orderedSameTimePredecessor = cropCapture(capture({ events: false }), 2);
    orderedSameTimePredecessor.events = {
        controlIntervalMs: [{ at: iso(10), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(10), durationMs: 0 }, { at: iso(10), durationMs: 0 }]
    };
    orderedSameTimePredecessor.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 2, 4][index];
        sample.controller.syncMs = 0;
    });
    assert.equal(validateCapture(orderedSameTimePredecessor).status, 'valid',
        'the earlier same-time execution can be the predecessor while the later one matches the cadence row');

    const laterOutOfGroupPredecessor = cropCapture(capture({ events: false }), 2);
    laterOutOfGroupPredecessor.events = {
        controlIntervalMs: [{ at: iso(10), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(10), durationMs: 0 }, { at: iso(10.001), durationMs: 1 }]
    };
    laterOutOfGroupPredecessor.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 2, 4][index];
        sample.controller.syncMs = [0, 1, 1][index];
    });
    assert.equal(validateCapture(laterOutOfGroupPredecessor).status, 'inconsistent',
        'a later nearby execution cannot serve as the earlier predecessor after timestamp-group rematching');

    const extraPrecedingCall = capture();
    extraPrecedingCall.events.controllerExecutionMs = [];
    const fullDurations = [500, ...Array(1198).fill(500), 400];
    extraPrecedingCall.events.controlIntervalMs = controlIntervals(fullDurations, 0.1);
    extraPrecedingCall.samples.forEach(sample => {
        sample.controller.calls = extraPrecedingCall.events.controlIntervalMs
            .filter(observation => Date.parse(observation.at) <= Date.parse(sample.at)).length;
        sample.controller.syncMs = sample.controller.calls * 10;
    });
    assert.equal(analyzeCapture(extraPrecedingCall).controlInterval.status, 'inconsistent');

    const zeroIntervalOneShort = capture();
    zeroIntervalOneShort.events.controllerExecutionMs = [];
    zeroIntervalOneShort.events.controlIntervalMs = controlIntervals([0, ...Array(1198).fill(500)], 1);
    const zeroIntervalFirstAt = Date.parse(zeroIntervalOneShort.events.controlIntervalMs[0].at);
    zeroIntervalOneShort.samples.forEach(sample => {
        const at = Date.parse(sample.at);
        const calls = zeroIntervalOneShort.events.controlIntervalMs
            .filter(observation => Date.parse(observation.at) <= at).length + (zeroIntervalFirstAt <= at ? 1 : 0);
        sample.controller.calls = calls;
        sample.controller.syncMs = calls * 10;
    });
    assert.equal(analyzeCapture(zeroIntervalOneShort).controlInterval.samples, 1199);

    const zeroIntervalFull = capture();
    zeroIntervalFull.events.controllerExecutionMs = [];
    zeroIntervalFull.events.controlIntervalMs = controlIntervals([0, ...Array(1198).fill(500), 0], 1);
    zeroIntervalFull.samples.forEach(sample => {
        const at = Date.parse(sample.at);
        sample.controller.calls = zeroIntervalFull.events.controlIntervalMs
            .filter(observation => Date.parse(observation.at) <= at).length;
        sample.controller.syncMs = sample.controller.calls * 10;
    });
    assert.equal(analyzeCapture(zeroIntervalFull).controlInterval.status, 'inconsistent');
});

test('keeps boundary execution order and constrains inferred timestamps to both polls', () => {
    const reversedBudget = capture({ events: false });
    reversedBudget.events = { controllerExecutionMs: [
        { at: iso(60), durationMs: 0 }, { at: iso(60), durationMs: 2 }
    ] };
    reversedBudget.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 0 : index < 3 ? index : 2;
        sample.controller.syncMs = index === 0 ? 0 : index === 1 ? 2 : 2;
    });
    assert.equal(analyzeCapture(reversedBudget).controller.executionMs.status, 'inconsistent',
        'chronological boundary calls cannot be reordered to fit the sync budgets');

    const completeSide = capture({ events: false });
    completeSide.events = { controllerExecutionMs: [{ at: iso(60), durationMs: 1 }] };
    completeSide.samples.forEach((sample, index) => {
        sample.controller.calls = index < 2 ? 0 : 1;
        sample.controller.syncMs = index < 2 ? 0 : 1;
    });
    assert.equal(analyzeCapture(completeSide).controller.executionMs.scope, 'observed-samples',
        'a rounded boundary execution fits the right poll when its latest feasible completion covers its duration');

    const tooLongForRightPoll = capture({ events: false });
    tooLongForRightPoll.events = { controllerExecutionMs: [{ at: iso(60), durationMs: 10 }] };
    tooLongForRightPoll.samples.forEach((sample, index) => {
        sample.controller.calls = index < 2 ? 0 : 1;
        sample.controller.syncMs = index < 2 ? 0 : 10;
    });
    assert.equal(validateCapture(tooLongForRightPoll).status, 'inconsistent',
        'a boundary completion cannot charge a full execution to the right poll when only 0.5 ms is available');

    const splitCompletePolls = capture({ events: false });
    splitCompletePolls.events = { controllerExecutionMs: [
        { at: iso(60), durationMs: 1 }, { at: iso(60), durationMs: 1 },
        { at: iso(120), durationMs: 1 }, { at: iso(120), durationMs: 1 }
    ] };
    splitCompletePolls.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 0 : index === 1 ? 1 : index === 2 ? 3 : 4;
        sample.controller.syncMs = index === 0 ? 0 : index === 1 ? 1 : index === 2 ? 3 : 4;
    });
    assert.equal(analyzeCapture(splitCompletePolls).controller.executionMs.scope, 'observed-samples',
        'the right side of a split may be completed by the next boundary');

    const partialBoundary = capture({ events: false });
    partialBoundary.events = {
        controlIntervalMs: [{ at: iso(60), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(60), durationMs: 10 }, { at: iso(60), durationMs: 0 }]
    };
    assert.equal(analyzeCapture(partialBoundary).controller.executionMs.scope, 'observed-samples',
        'an extra execution at a partial-cadence boundary is counted against the remaining call capacity');

    function inferredBoundaryCapture(firstPollCalls) {
        const inferredBoundary = capture({ events: false });
        inferredBoundary.events = {
            controlIntervalMs: controlIntervals(Array(1080).fill(500), 60),
            controllerExecutionMs: [{ at: iso(firstPollCalls ? 60.001 : 60), durationMs: 1 }]
        };
        inferredBoundary.samples.forEach(sample => {
            const at = Date.parse(sample.at);
            const observed = inferredBoundary.events.controlIntervalMs
                .filter(observation => Date.parse(observation.at) <= at).length;
            sample.controller.calls = at === start + 60000 ? firstPollCalls :
                observed + (at > start + 60000 ? 1 : 0);
            sample.controller.syncMs = at >= start + 120000 ? 1 : 0;
        });
        return inferredBoundary;
    }
    const inferredBoundary = inferredBoundaryCapture(0);
    assert.equal(analyzeCapture(inferredBoundary).controller.executionMs.scope, 'observed-samples',
        'an execution at the inferred boundary is assigned to the right poll');
    assert.equal(analyzeCapture(inferredBoundaryCapture(1)).controller.executionMs.status, 'inconsistent',
        'a left-only counter assignment cannot be reconciled with a timestamp that permits only the right poll');

    const zeroDurationInference = capture({ events: false });
    zeroDurationInference.events = {
        controlIntervalMs: controlIntervals([0, ...Array(1079).fill(500)], 60),
        controllerExecutionMs: [{ at: iso(60), durationMs: 1 }, { at: iso(60), durationMs: 0 }]
    };
    zeroDurationInference.samples.forEach(sample => {
        const at = Date.parse(sample.at);
        const observed = zeroDurationInference.events.controlIntervalMs
            .filter(observation => Date.parse(observation.at) <= at).length;
        sample.controller.calls = observed + (at > start + 60000 ? 1 : 0);
        sample.controller.syncMs = sample.controller.calls;
    });
    assert.equal(analyzeCapture(zeroDurationInference).controller.executionMs.scope, 'observed-samples',
        'same-time executions match the inferred call and zero-duration record in call order');

    const inferredOnlyBudget = capture({ events: false });
    const intervals = controlIntervals([1, ...Array(1079).fill(500)], 59.999);
    inferredOnlyBudget.events = {
        controlIntervalMs: intervals,
        controllerExecutionMs: [{ at: iso(60), durationMs: 2 }]
    };
    inferredOnlyBudget.samples.forEach(sample => {
        const at = Date.parse(sample.at);
        sample.controller.calls = Number(at >= start + 60000) + intervals.filter(interval => Date.parse(interval.at) < at).length;
        sample.controller.syncMs = at >= start + 60000 ? 2 : 0;
    });
    const inferredOnlyReport = analyzeCapture(inferredOnlyBudget);
    assert.notEqual(inferredOnlyReport.controller.executionMs.status, 'inconsistent',
        'the sole execution matches the inferred left-poll call rather than the zero-budget recorded call');
    assert.equal(inferredOnlyReport.controller.executionMs.scope, 'observed-samples');

    const bothPollBudgets = capture({ events: false });
    bothPollBudgets.events = { controlIntervalMs: intervals, controllerExecutionMs: [{ at: iso(60), durationMs: 2 }] };
    bothPollBudgets.samples.forEach((sample, index) => {
        const at = Date.parse(sample.at);
        sample.controller.calls = Number(at >= start + 60000) + intervals.filter(interval => Date.parse(interval.at) < at).length;
        sample.controller.syncMs = index === 0 ? 0 : index === 1 ? 2 : 4;
    });
    const bothPollReport = analyzeCapture(bothPollBudgets).controller;
    assert.notEqual(bothPollReport.executionMs.status, 'inconsistent',
        'timestamp and clipped capacity select the feasible inferred call even when both polls have sync budget');
    assert.equal(bothPollReport.executionMs.scope, 'observed-samples');

    const tiedZeroExecution = capture({ events: false });
    tiedZeroExecution.events = {
        controlIntervalMs: [
            ...controlIntervals(Array(119).fill(500)),
            { at: iso(60), durationMs: 500 }, { at: iso(60), durationMs: 0 },
            ...controlIntervals(Array(119).fill(500), 60),
            ...controlIntervals(Array.from({ length: 960 }, (_, index) => index % 2 ? 499 : 501), 119.5)
        ],
        controllerExecutionMs: [{ at: iso(60), durationMs: 0 }]
    };
    tiedZeroExecution.samples.forEach((sample, index) => {
        sample.controller.calls = 1 + index * 120;
        sample.controller.syncMs = index === 0 ? 0 : index === 1 ? 60000 : 119500 + (index - 2) * 59500;
    });
    const tiedZeroReport = analyzeCapture(tiedZeroExecution);
    const tiedZeroValidation = validateCapture(tiedZeroExecution);
    assert.equal(tiedZeroValidation.status, 'valid');
    assert.equal(tiedZeroReport.controller.syncMsPerSecond.status, 'available');
    assert.equal(tiedZeroReport.controller.executionMs.samples, 1);
    assert.notEqual(tiedZeroReport.controller.executionMs.status, 'inconsistent',
        `the tied zero-duration observation goes to the right call so all 60000 ms fit the left cadence capacity: ${JSON.stringify(tiedZeroReport)}`);
});

test('partial cadence at a boundary does not contradict an unmatched feasible execution', () => {
    const partial = capture({ events: false });
    partial.events = {
        controlIntervalMs: [{ at: iso(60), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(60), durationMs: 10 }]
    };
    const report = analyzeCapture(partial);
    assert.equal(report.controller.executionMs.scope, 'observed-samples');
    assert.equal(report.controller.executionMs.status, 'unverified');
    assert.match(report.controller.executionMs.needed, /Call identifiers or higher-resolution timestamps/);
    assert.notEqual(report.controlInterval.status, 'inconsistent');
});

test('rejects ambiguous boundary evidence when neither adjacent poll has mandatory call capacity', () => {
    const partial = cropCapture(capture({ events: false }), 3);
    partial.events = {
        controlIntervalMs: [{ at: iso(120), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(120), durationMs: 10 }]
    };
    partial.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 3, 3, 3][index];
        sample.controller.syncMs = [0, 10, 10, 10][index];
    });
    const report = analyzeCapture(partial);
    assert.equal(report.controller.executionMs.status, 'inconsistent',
        'unverified ordering must not bypass zero call capacity on both sides of the boundary');

    const lastBoundary = cropCapture(capture({ events: false }), 2);
    lastBoundary.events = {
        controlIntervalMs: [{ at: iso(120), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(120), durationMs: 10 }]
    };
    lastBoundary.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 3, 4][index];
        sample.controller.syncMs = [0, 0, 10][index];
    });
    assert.equal(analyzeCapture(lastBoundary).controller.executionMs.status, 'inconsistent',
        'a nonexistent poll after the final sample has zero call capacity, not unknown capacity');

    const finalBoundarySync = cropCapture(capture({ events: false }), 2);
    finalBoundarySync.events = {
        controlIntervalMs: [
            { at: iso(120), durationMs: 0 }, { at: iso(120), durationMs: 0 }
        ],
        controllerExecutionMs: [
            { at: iso(120), durationMs: 10.8 }, { at: iso(120), durationMs: 0.8 }
        ]
    };
    finalBoundarySync.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 3, 6][index];
        sample.controller.syncMs = [0, 5, 15][index];
    });
    assert.equal(analyzeCapture(finalBoundarySync).controller.executionMs.status, 'inconsistent',
        'a final-boundary execution group receives one poll’s sync allowance, not two');
});

test('chooses a boundary execution split that preserves cumulative poll sync feasibility', () => {
    const data = cropCapture(capture({ events: false }), 4);
    data.events = { controllerExecutionMs: [
        { at: iso(90), durationMs: 10 }, { at: iso(180), durationMs: 1 }
    ] };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = index * 2;
        sample.controller.syncMs = [0, 0, 9, 9, 10][index];
    });
    const report = analyzeCapture(data);
    assert.equal(report.controller.executionMs.scope, 'observed-samples',
        'the boundary execution fits the right poll and avoids a cumulative two-millisecond overrun');
    assert.equal(report.controller.executionMs.samples, 2);
    assert.equal(report.controller.executionMs.p95, 10);
    assert.equal(report.controller.syncMsPerSecond.status, 'available');
    assert.equal(report.controller.syncMsPerSecond.value, 0.041667);
});

test('keeps assignment-independent execution contradictions when a boundary assignment is ambiguous', () => {
    const partial = capture({ events: false });
    partial.events = {
        controlIntervalMs: [{ at: iso(60), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(60), durationMs: 10 }]
    };
    partial.samples.forEach(sample => { sample.controller.syncMs = 0; });
    const report = analyzeCapture(partial);
    assert.equal(report.controller.syncMsPerSecond.status, 'inconsistent',
        'observed execution duration cannot exceed total sync time plus one rounding allowance');

    const assignedSpan = cropCapture(capture({ events: false }), 4);
    assignedSpan.events = {
        controlIntervalMs: [{ at: iso(60), durationMs: 0 }],
        controllerExecutionMs: [
            { at: iso(60), durationMs: 10 },
            { at: iso(150), durationMs: 11 },
            { at: iso(210), durationMs: 11 }
        ]
    };
    assignedSpan.samples.forEach((sample, index) => {
        sample.controller.calls = index * 2;
        sample.controller.syncMs = index * 10;
    });
    assert.equal(analyzeCapture(assignedSpan).controller.syncMsPerSecond.status, 'inconsistent',
        'an ambiguous boundary observation cannot hide the known two-millisecond overrun in later polls');

    const unexplainedLaterSpan = cropCapture(capture({ events: false }), 4);
    unexplainedLaterSpan.events = {
        controlIntervalMs: [{ at: iso(60), durationMs: 0 }],
        controllerExecutionMs: [
            { at: iso(60), durationMs: 10 },
            { at: iso(150), durationMs: 9 }, { at: iso(210), durationMs: 9 }
        ]
    };
    unexplainedLaterSpan.samples.forEach((sample, index) => {
        sample.controller.calls = index;
        sample.controller.syncMs = index * 10;
    });
    assert.equal(validateCapture(unexplainedLaterSpan).status, 'inconsistent',
        'an earlier ambiguous boundary cannot suppress cumulative unexplained sync in a later definite run');
});

test('allows an unmatched interior execution only when call count and sync budget permit it', () => {
    function interiorCapture(calls, intervalDurationsMs = [0]) {
        const data = cropCapture(capture({ events: false }), 2);
        data.events = {
            controlIntervalMs: intervalDurationsMs.map(durationMs => ({ at: iso(10), durationMs })),
            controllerExecutionMs: [{ at: iso(10), durationMs: 10 }]
        };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = index === 0 ? 0 : index === 1 ? calls : calls + 2;
            sample.controller.syncMs = index === 0 ? 0 : 10;
        });
        return data;
    }

    assert.notEqual(analyzeCapture(interiorCapture(2)).controller.executionMs.status, 'inconsistent',
        'the execution and zero-duration cadence call can be distinct when two calls fit the sync budget');
    assert.equal(analyzeCapture(interiorCapture(2, [5])).controller.executionMs.status, 'inconsistent',
        'two distinct calls with 5 ms and 10 ms durations cannot share one rounded completion time');
    assert.equal(analyzeCapture(interiorCapture(1)).controller.executionMs.status, 'inconsistent',
        'one call cannot account for both records even when the sync duration fits');
    assert.equal(analyzeCapture(interiorCapture(3, [0.6, 0.6])).controller.executionMs.status, 'inconsistent',
        'two later 0.6 ms calls cannot both finish after a 10 ms call inside one rounded completion range');

    const standaloneOutsidePoll = cropCapture(capture({ events: false }), 2);
    standaloneOutsidePoll.events = { controllerExecutionMs: [{ at: iso(60.002), durationMs: 10 }] };
    standaloneOutsidePoll.samples.forEach((sample, index) => {
        sample.controller.calls = index < 2 ? 0 : 2;
        sample.controller.syncMs = index < 2 ? 0 : 10;
    });
    const standaloneReport = analyzeCapture(standaloneOutsidePoll);
    assert.equal(standaloneReport.controller.executionMs.status, 'inconsistent',
        'standalone execution percentiles cannot claim an execution that cannot fit its assigned poll');
    assert.equal(standaloneReport.controller.syncMsPerSecond.status, 'inconsistent');

    const impossibleBoundaryStandalone = cropCapture(capture({ events: false }), 2);
    impossibleBoundaryStandalone.events = {
        controlIntervalMs: [{ at: iso(60), durationMs: 0 }],
        controllerExecutionMs: [{ at: iso(60), durationMs: 10 }]
    };
    impossibleBoundaryStandalone.samples.forEach((sample, index) => {
        sample.controller.calls = index < 2 ? 0 : 2;
        sample.controller.syncMs = index < 2 ? 0 : 10;
    });
    assert.equal(analyzeCapture(impossibleBoundaryStandalone).controller.executionMs.status, 'inconsistent',
        'the rejected ambiguous observation must not retain reconciled execution percentiles');
    assert.equal(validateCapture(impossibleBoundaryStandalone).status, 'inconsistent',
        'an ambiguous boundary cannot assign an execution to a poll with no feasible completion-time capacity');

    const executionInsideKnownCadence = cropCapture(capture({ events: false }), 2);
    executionInsideKnownCadence.events = {
        controlIntervalMs: [{ at: iso(20), durationMs: 10000 }],
        controllerExecutionMs: [{ at: iso(15), durationMs: 1 }]
    };
    executionInsideKnownCadence.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 0 : 4;
        sample.controller.syncMs = index === 0 ? 0 : 10;
    });

    assert.equal(analyzeCapture(executionInsideKnownCadence).controller.executionMs.status, 'inconsistent',
        'an unmatched completion cannot occur inside a known cadence interval even with spare counter and sync budget');
    const executionOutsideKnownCadence = structuredClone(executionInsideKnownCadence);
    executionOutsideKnownCadence.events.controllerExecutionMs[0].at = iso(5);
    assert.equal(validateCapture(executionOutsideKnownCadence).status, 'valid',
        'an unmatched execution outside the known cadence interval remains admissible');
});

test('constrains unmatched executions by preceding cadence completions', () => {
    function executionAfterCadence(durationMs) {
        const data = cropCapture(capture({ events: false }), 2);
        data.events = {
            controlIntervalMs: [{ at: iso(10), durationMs: 1000 }],
            controllerExecutionMs: [{ at: iso(10.010), durationMs }]
        };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = [0, 3, 4][index];
            sample.controller.syncMs = index === 0 ? 0 : durationMs;
        });
        return data;
    }

    assert.equal(validateCapture(executionAfterCadence(100)).status, 'inconsistent',
        'an execution cannot start before and cross a known serial completion');
    assert.equal(validateCapture(executionAfterCadence(5)).status, 'valid',
        'a shorter execution fits after the known completion within timestamp rounding');

    const laterCompletion = executionAfterCadence(100);
    laterCompletion.events.controlIntervalMs.push({ at: iso(10.011), durationMs: 0 });
    laterCompletion.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 5, 5][index];
        sample.controller.syncMs = index === 0 ? 0 : 100;
    });
    assert.equal(analyzeCapture(laterCompletion).controller.executionMs.status, 'inconsistent',
        'a nearby later completion cannot hide the known completion that the execution crosses');

    const crossedEarlierCompletion = cropCapture(capture({ events: false }), 2);
    crossedEarlierCompletion.events = {
        controlIntervalMs: [
            { at: iso(10), durationMs: 1 },
            { at: iso(10.010), durationMs: 0 }
        ],
        controllerExecutionMs: [{ at: iso(10.011), durationMs: 100 }]
    };
    crossedEarlierCompletion.samples.forEach((sample, index) => {
        sample.controller.calls = [0, 2, 3][index];
        sample.controller.syncMs = [0, 100, 100][index];
    });
    assert.equal(analyzeCapture(crossedEarlierCompletion).controller.executionMs.status, 'inconsistent',
        'a nearby ambiguous completion cannot hide an earlier completion definitely crossed by an execution');
});

test('checks cadence capacity in locally complete polls of a partial series', () => {
    function partialPoll(syncMs) {
        const data = cropCapture(capture({ events: false }), 2);
        data.events = { controlIntervalMs: [{ at: iso(61), durationMs: 2000 }] };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = [0, 3, 4][index];
            sample.controller.syncMs = [0, 0, syncMs][index];
        });
        return data;
    }

    assert.equal(validateCapture(partialPoll(1000)).status, 'valid',
        'one second of work fits the one second of this interval inside the fully accounted poll');
    assert.equal(validateCapture(partialPoll(3000)).status, 'inconsistent',
        'global partial cadence must not hide excess sync time in a poll whose call count is fully observed');
});

test('does not treat a partial cadence predecessor as a missing opening call', () => {
    const data = cropCapture(capture({ events: false }), 2);
    data.events = { controlIntervalMs: [
        { at: iso(30), durationMs: 30000 },
        { at: iso(80), durationMs: 20000 }
    ] };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = [1, 3, 4][index];
        sample.controller.syncMs = [0, 10, 10][index];
    });

    assert.equal(validateCapture(data).status, 'valid',
        'the omitted row’s predecessor at the poll boundary must not be assigned zero opening-call capacity');
});

test('bounds a partial pre-window predecessor by initial controller sync work', () => {
    const data = capture({ events: false });
    data.events = { controlIntervalMs: [
        { at: iso(40), durationMs: 100000 },
        { at: iso(100), durationMs: 60000 }
    ] };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 1 : index === 1 ? 2 : 5;
        sample.controller.syncMs = index === 0 ? 10 : index === 1 ? 10 : 20;
    });

    assert.equal(validateCapture(data).status, 'inconsistent',
        'a pre-window cadence predecessor at process birth cannot account for positive initial sync time');
});

test('keeps serial execution completions inside the measured window', () => {
    const data = capture({ events: false });
    data.events = { controllerExecutionMs: [
        { at: iso(600), durationMs: 1 }, { at: iso(600), durationMs: 1 }
    ] };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = index === 10 ? 2 : 0;
        sample.controller.syncMs = index === 10 ? 2 : 0;
    });

    assert.equal(analyzeCapture(data).controller.executionMs.status, 'inconsistent',
        'two serial executions at the final rounded timestamp cannot place the second completion after the window');
});

test('bounds partial cadence intervals by process age before clipping coverage', () => {
    const partial = cropCapture(capture({ events: false }), 2);
    partial.events = {
        controllerExecutionMs: [],
        controlIntervalMs: [{ at: iso(10), durationMs: 120000 }]
    };
    assert.equal(validateCapture(partial).status, 'inconsistent',
        'the supplied interval starts before the process existed even though its clipped part is in-window');
});

test('rejects overlapping controller execution observations without cadence evidence', () => {
    const data = capture({ events: false });
    data.events = { controllerExecutionMs: [
        { at: iso(10), durationMs: 100 }, { at: iso(10.001), durationMs: 100 }
    ] };
    assert.equal(analyzeCapture(data).controller.executionMs.status, 'inconsistent');
    assert.equal(validateCapture(data).status, 'inconsistent');

    data.events.controllerExecutionMs = Array.from({ length: 10 }, () => ({ at: iso(10), durationMs: 1 }));
    assert.equal(analyzeCapture(data).controller.executionMs.status, 'inconsistent',
        'rounded timestamps cannot contain ten serial one-millisecond executions');

    data.events.controllerExecutionMs = Array.from({ length: 2 }, () => ({ at: iso(10), durationMs: 2 }));
    assert.equal(analyzeCapture(data).controller.executionMs.status, 'inconsistent',
        'two serial 2 ms executions cannot fit inside one 1 ms timestamp-rounding range');

    data.events.controllerExecutionMs = Array.from({ length: 20000 }, () => ({ at: iso(10), durationMs: 0.0001 }));
    assert.equal(analyzeCapture(data).controller.executionMs.status, 'inconsistent',
        'fractional serial work must be accumulated relative to the timestamp, not the epoch');
});

test('resolves a duplicate-time boundary execution from the counter split and poll sync budget', () => {
    const before = capture();
    const intervals = before.events.controlIntervalMs;
    intervals[120].at = intervals[119].at;
    intervals[120].durationMs = 0;
    intervals[121].durationMs = 1000;
    before.events.controllerExecutionMs = intervals.slice(0, 119).map(interval => ({ at: interval.at, durationMs: 1 }));
    before.events.controllerExecutionMs.push({ at: intervals[119].at, durationMs: 0 });
    before.samples.forEach((sample, index) => {
        sample.controller.calls = 1 + index * 120;
        sample.controller.syncMs = index === 0 ? 10 : index === 1 ? 139 : 139 + (index - 1) * 1200;
    });

    const comparison = compare(before, capture({ after: true }));
    assert.equal(comparison.matching.checks.controllerExecutionEvidenceConsistent, true);
    assert.equal(comparison.matching.status, 'MATCHED');
});

test('matches equal-time executions to the cadence interval that preserves feasible residual work', () => {
    const data = capture();
    const intervals = data.events.controlIntervalMs;
    intervals[11].at = intervals[10].at;
    intervals[11].durationMs = 0;
    intervals[12].durationMs = 1000;
    data.events.controllerExecutionMs = intervals.filter((_, index) => index !== 10)
        .map(interval => ({ at: interval.at, durationMs: 0 }));
    data.samples.forEach((sample, index) => {
        sample.controller.calls = 1 + index * 120;
        sample.controller.syncMs = index === 0 ? 0 : 500;
    });

    const report = analyzeCapture(data).controller;
    assert.equal(report.syncMsPerSecond.status, 'available');
    assert.equal(report.executionMs.scope, 'observed-samples');
});

test('resolves equal-time execution matches across a feasible complete cadence group', () => {
    const data = cropCapture(capture({ events: false }), 2);
    data.events = {
        controlIntervalMs: [
            { at: iso(0.5), durationMs: 500 },
            { at: iso(1.5), durationMs: 1000 }, { at: iso(1.5), durationMs: 0.75 }, { at: iso(1.5), durationMs: 0 }
        ],
        controllerExecutionMs: [{ at: iso(1.5), durationMs: 0 }]
    };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 1 : 5;
        sample.controller.syncMs = index === 0 ? 0 : 1500.75;
    });
    assert.equal(validateCapture(data).status, 'valid');
    const report = analyzeCapture(data);
    assert.equal(report.controller.executionMs.scope, 'observed-samples',
        'the matching execution can be assigned to the third exact-time cadence row');
    assert.equal(report.controller.executionMs.samples, 1);
    assert.equal(report.controller.executionMs.p95, 0);
    assert.equal(report.controller.syncMsPerSecond.status, 'available',
        'the feasible match leaves the remaining sync work within cadence capacity');
    assert.equal(report.controller.syncMsPerSecond.value, 12.50625);

    const noFeasibleTie = structuredClone(data);
    noFeasibleTie.events.controllerExecutionMs[0].durationMs = 1002;
    assert.equal(validateCapture(noFeasibleTie).status, 'inconsistent',
        'when no equal-time cadence row can match, the extra execution exceeds the complete call capacity');
});

test('keeps equal-time observed executions assigned when another execution is unobserved', () => {
    const data = capture();
    const intervals = data.events.controlIntervalMs;
    intervals[11].at = intervals[10].at;
    intervals[11].durationMs = 0;
    intervals[12].durationMs = 1000;
    data.events.controllerExecutionMs = intervals.filter((_, index) => index !== 20)
        .map(interval => ({ at: interval.at, durationMs: 0 }));
    data.samples.forEach((sample, index) => {
        sample.controller.calls = 1 + index * 120;
        sample.controller.syncMs = index === 0 ? 0 : 500;
    });

    const report = analyzeCapture(data).controller;
    assert.equal(validateCapture(data).status, 'valid');
    assert.equal(report.executionMs.scope, 'observed-samples');
    assert.equal(report.syncMsPerSecond.status, 'available');
});

test('matches partial execution observations across a dense one-short boundary cadence', () => {
    const data = capture({ events: false });
    data.events = {
        controlIntervalMs: Array.from({ length: 1199 }, () => ({ at: iso(60), durationMs: 0 })),
        controllerExecutionMs: Array.from({ length: 601 }, () => ({ at: iso(60), durationMs: 0 }))
    };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 0 : index === 1 ? 600 : 1200;
        sample.controller.syncMs = 0;
    });

    assert.equal(validateCapture(data).status, 'valid');
    const execution = analyzeCapture(data).controller.executionMs;
    assert.equal(execution.scope, 'observed-samples');
    assert.equal(execution.samples, 601);
});

test('bounds distribution observations and analyzes a valid series at the limit', () => {
    const atLimit = capture();
    atLimit.samples.forEach((sample, index) => {
        sample.controller.calls = index * 25000;
        sample.controller.syncMs = index * 60000;
    });
    const observations = executionObservations(Array(250000).fill(2.4), 25000);
    observations.at(-1).durationMs = 2.3;
    atLimit.events = { controllerExecutionMs: observations };
    const report = analyzeCapture(atLimit).controller.executionMs;
    assert.equal(report.samples, 250000, JSON.stringify(report));
    assert.equal(report.p95, 2.4);
    const oversized = capture();
    oversized.events = { controllerExecutionMs: Array(250001).fill(1) };
    assert.throws(() => validateCapture(oversized), /maximum distribution observation count/);
});

test('matches dense execution observations across many performance polls', () => {
    const data = capture({ events: false });
    data.window.expectedSampleIntervalSeconds = 1;
    data.window.revisionSamples = 601;
    data.window.flagSamples = 601;
    const base = data.samples[0];
    data.samples = Array.from({ length: 601 }, (_, index) => ({
        ...base,
        at: iso(index),
        controller: { calls: index * 400, syncMs: index * 400 }
    }));
    const executionCount = 240000;
    data.events = { controllerExecutionMs: Array.from({ length: executionCount }, (_, index) => ({
        at: new Date(start + Math.floor((index + 1) * 600000 / executionCount)).toISOString(), durationMs: 1
    })) };
    const report = analyzeCapture(data).controller.executionMs;
    assert.equal(report.samples, executionCount);
    assert.equal(report.p95, 1);
});

test('reconciles ten thousand poll-boundary executions within a bounded runtime', { timeout: 15000 }, () => {
    const pollCount = 10000;
    const data = capture({ events: false });
    const sample = data.samples[0];
    data.samples = Array.from({ length: pollCount + 1 }, (_, index) => ({
        ...sample,
        at: iso(index * 60),
        controller: { calls: index, syncMs: index * 10 }
    }));
    data.window.to = iso(pollCount * 60);
    data.window.workloadTo = data.window.to;
    data.window.revisionSamples = data.samples.length;
    data.window.flagSamples = data.samples.length;
    data.window.overTierCoverageSeconds = pollCount * 60;
    data.events = { controllerExecutionMs: Array.from({ length: pollCount }, (_, index) => ({
        at: iso((index + 1) * 60), durationMs: 10
    })) };

    const { validation, report } = validateInSubprocess(data);
    assert.equal(validation.status, 'valid');
    assert.equal(report.controller.executionMs.samples, pollCount);
    assert.equal(report.controller.syncMsPerSecond.value, 0.166667);
});

test('reconciles many polls and cadence observations within a bounded runtime', { timeout: 20000 }, () => {
    const pollCount = 20000;
    const data = capture({ events: false });
    const sample = data.samples[0];
    data.samples = Array.from({ length: pollCount + 1 }, (_, index) => ({
        ...sample,
        at: iso(index * 60),
        controller: { calls: 1 + index, syncMs: index * 10 }
    }));
    data.window.to = iso(pollCount * 60);
    data.window.workloadTo = data.window.to;
    data.window.revisionSamples = data.samples.length;
    data.window.flagSamples = data.samples.length;
    data.window.overTierCoverageSeconds = pollCount * 60;
    data.events = { controlIntervalMs: Array.from({ length: pollCount }, (_, index) => ({
        at: iso((index + 1) * 60), durationMs: 60000
    })) };

    const { validation, report } = validateInSubprocess(data, 15000);
    assert.equal(validation.status, 'valid');
    assert.equal(report.controller.syncMsPerSecond.value, 0.166667);
});

test('bounds candidate evaluation for a large tied standalone boundary group', { timeout: 15000 }, () => {
    const executionCount = 10000;
    const data = cropCapture(capture({ events: false }), 2);
    data.samples.forEach((sample, index) => {
        sample.controller.calls = index * executionCount;
        sample.controller.syncMs = 0;
    });
    data.events = { controllerExecutionMs: Array.from({ length: executionCount }, (_, index) => ({
        at: iso(60), durationMs: index === 0 ? 1.5 : 1 / (executionCount - 1)
    })) };

    const { validation } = validateInSubprocess(data);
    assert.equal(validation.status, 'inconsistent',
        'the impossible sync totals reject this stress capture after bounded split evaluation');
});

test('bounds a failed tied-candidate search in a subprocess', { timeout: 45000 }, () => {
    const intervalCount = 68;
    const executionCount = 23;
    const data = cropCapture(capture({ events: false }), 1);
    data.samples[0].controller = { calls: 1, syncMs: 0 };
    data.samples[1].controller = { calls: 1 + intervalCount, syncMs: 1001.49 };
    data.events = {
        controlIntervalMs: Array.from({ length: intervalCount }, (_, index) =>
            ({ at: iso(1), durationMs: index === 0 ? 1000 : 0.0149 })),
        controllerExecutionMs: Array.from({ length: executionCount }, () => ({ at: iso(1), durationMs: 0 }))
    };

    assert.equal(data.samples.at(-1).controller.calls - data.samples[0].controller.calls, intervalCount,
        'the tied cadence rows exercise complete-series tie reconciliation');
    const { validation, report } = validateInSubprocess(data, 20000);
    assert.equal(validation.status, 'valid');
    assert.equal(report.controller.executionMs.status, 'unverified',
        'the 1024-check budget leaves execution assignments unknown rather than guessing');
    assert.match(report.controller.executionMs.needed, /identifiers or higher-resolution timestamps/,
        'the diagnostic requests evidence that can resolve tied candidates instead of counters already supplied');

    const belowBudget = structuredClone(data);
    belowBudget.events.controllerExecutionMs.pop();
    const negativeControl = validateInSubprocess(belowBudget, 20000).report.controller.executionMs;
    assert.equal(negativeControl.status, 'inconsistent',
        '22 tied observations use 1012 candidate checks, stay below budget, and expose the unexplained sync work');
});

test('CLI rejects oversized capture files with a fixed diagnostic', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-live-'));
    const file = path.join(directory, 'oversized.json');
    try {
        const exactCapture = JSON.stringify(capture());
        const exactSize = 16 * 1024 * 1024;
        const paddedCapture = exactCapture + ' '.repeat(exactSize - Buffer.byteLength(exactCapture));
        assert.equal(Buffer.byteLength(paddedCapture), exactSize);
        fs.writeFileSync(file, paddedCapture);
        const accepted = spawnSync(process.execPath, [require.resolve('../tools/perf/compare-live'), file, file],
            { encoding: 'utf8' });
        assert.equal(accepted.status, 0, 'a valid capture exactly at the byte limit is accepted');
        assert.ok(JSON.parse(accepted.stdout).windows.before);

        fs.appendFileSync(file, ' ');
        const result = spawnSync(process.execPath, [require.resolve('../tools/perf/compare-live'), file, file],
            { encoding: 'utf8' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Capture file exceeds maximum size/);
        assert.doesNotMatch(result.stderr, /oversized\.json/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('CLI returns nonzero with diagnostic JSON for rejected captures only', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-rejected-capture-'));
    const beforeFile = path.join(directory, 'before.json');
    const afterFile = path.join(directory, 'after.json');
    try {
        fs.writeFileSync(beforeFile, JSON.stringify(capture({ events: false })));
        fs.writeFileSync(afterFile, '{}');
        const cli = require.resolve('../tools/perf/compare-live');
        const rejected = spawnSync(process.execPath, [cli, beforeFile, afterFile], { encoding: 'utf8' });
        assert.equal(rejected.status, 1);
        const rejectedReport = JSON.parse(rejected.stdout);
        assert.ok(rejectedReport.windows.before);
        assert.equal(rejectedReport.windows.after, null);
        assert.ok(rejectedReport.missingEvidence.some(item => item.startsWith('after window rejected:')));

        fs.writeFileSync(afterFile, JSON.stringify(capture({ after: true, events: false })));
        const inconclusive = spawnSync(process.execPath, [cli, beforeFile, afterFile], { encoding: 'utf8' });
        assert.equal(inconclusive.status, 0, 'missing optional evidence is a valid inconclusive comparison');
        const inconclusiveReport = JSON.parse(inconclusive.stdout);
        assert.ok(inconclusiveReport.windows.before && inconclusiveReport.windows.after);
        assert.equal(inconclusiveReport.verdict, 'INCONCLUSIVE');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('CLI rejects extreme partial cadence durations without hanging', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-extreme-duration-'));
    const file = path.join(directory, 'capture.json');
    try {
        const data = cropCapture(capture({ events: false }), 2);
        data.events = { controlIntervalMs: [{ at: iso(10), durationMs: Number.MAX_VALUE }] };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = index === 0 ? 0 : 1;
            sample.controller.syncMs = 0;
        });
        fs.writeFileSync(file, JSON.stringify(data));
        const result = spawnSync(process.execPath, [require.resolve('../tools/perf/compare-live'), file, file],
            { encoding: 'utf8', timeout: 3000 });
        assert.equal(result.error, undefined, 'an impossible input range must not stall the CLI');
        assert.equal(result.status, 0, result.stderr);
        assert.equal(JSON.parse(result.stdout).windows.before.controlInterval.status, 'inconsistent');
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('CLI bounds bytes read even when the initial file size is understated', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-read-limit-'));
    const file = path.join(directory, 'capture.json');
    const preload = path.join(directory, 'understate-size.js');
    try {
        fs.writeFileSync(file, '{}');
        fs.writeFileSync(preload, [
            "const fs = require('node:fs');",
            'const fstat = fs.fstatSync.bind(fs);',
            'fs.fstatSync = fd => ({ size: 0, isFile: () => fstat(fd).isFile() });',
            'fs.readSync = (fd, buffer, offset, length) => { buffer.fill(32, offset, offset + length); return length; };'
        ].join('\n'));
        const result = spawnSync(process.execPath, ['-r', preload, require.resolve('../tools/perf/compare-live'), file, file],
            { encoding: 'utf8' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Capture file exceeds maximum size/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('CLI rejects duplicate JSON keys before evidence validation', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-duplicate-key-'));
    const beforeFile = path.join(directory, 'before.json');
    const afterFile = path.join(directory, 'after.json');
    try {
        fs.writeFileSync(beforeFile, JSON.stringify(capture()));
        const raw = JSON.stringify(capture({ after: true })).replace(
            '"grid-stage-timing":false', '"grid-stage-timing":false,"grid-\\u0073tage-timing":true');
        assert.notEqual(raw, JSON.stringify(capture({ after: true })));
        fs.writeFileSync(afterFile, raw);
        const result = spawnSync(process.execPath, [require.resolve('../tools/perf/compare-live'), beforeFile, afterFile],
            { encoding: 'utf8' });
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Duplicate JSON object key/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('CLI rejects non-regular files without blocking on FIFOs', t => {
    if (process.platform === 'win32') return t.skip('FIFOs are not available on Windows');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-fifo-'));
    const fifo = path.join(directory, 'capture.fifo');
    try {
        const created = spawnSync('mkfifo', [fifo], { encoding: 'utf8' });
        if (created.error || created.status !== 0) return t.skip('mkfifo is unavailable');
        const result = spawnSync(process.execPath, [require.resolve('../tools/perf/compare-live'), fifo, fifo],
            { encoding: 'utf8', timeout: 2000 });
        assert.equal(result.error, undefined, 'FIFO open must not block');
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Capture file must be a regular file/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('CLI rejects invalid UTF-8 and enforces JSON token and container-depth limits', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-json-limits-'));
    const file = path.join(directory, 'capture.json');
    const cli = require.resolve('../tools/perf/compare-live');
    const run = () => spawnSync(process.execPath, [cli, file, file], { encoding: 'utf8' });
    try {
        const invalid = Buffer.from(JSON.stringify(capture({ extras: { ignored: 'INVALID_UTF8_SENTINEL' } })));
        const marker = invalid.indexOf(Buffer.from('INVALID_UTF8_SENTINEL'));
        assert.notEqual(marker, -1);
        invalid[marker] = 0xff;
        fs.writeFileSync(file, invalid);
        const badEncoding = run();
        assert.equal(badEncoding.status, 1);
        assert.match(badEncoding.stderr, /Capture file is not valid UTF-8/);

        let mixedAtLimit = 0;
        for (let index = 0; index < 63; index++) mixedAtLimit = index % 2 ? { nested: mixedAtLimit } : [mixedAtLimit];
        const atLimit = capture({ extras: { ignored: mixedAtLimit } });
        fs.writeFileSync(file, JSON.stringify(atLimit));
        const depthResult = run();
        assert.equal(depthResult.status, 0, '64 nested containers, including the root object, are accepted');
        const depthReport = JSON.parse(depthResult.stdout);
        assert.ok(depthReport.windows.before && depthReport.windows.after, 'the depth-limit capture passes schema validation');
        let mixedOverLimit = 0;
        for (let index = 0; index < 64; index++) mixedOverLimit = index % 2 ? { nested: mixedOverLimit } : [mixedOverLimit];
        const overDepth = capture({ extras: { ignored: mixedOverLimit } });
        fs.writeFileSync(file, JSON.stringify(overDepth));
        const deep = run();
        assert.equal(deep.status, 1);
        assert.match(deep.stderr, /Capture JSON nesting exceeds maximum depth/);

        let objectAtLimit = 0;
        for (let index = 0; index < 63; index++) objectAtLimit = { nested: objectAtLimit };
        fs.writeFileSync(file, JSON.stringify(capture({ extras: { ignored: objectAtLimit } })));
        const objectDepthResult = run();
        assert.equal(objectDepthResult.status, 0, '64 nested object containers, including the root, are accepted');
        assert.ok(JSON.parse(objectDepthResult.stdout).windows.before);

        let objectOverLimit = 0;
        for (let index = 0; index < 64; index++) objectOverLimit = { nested: objectOverLimit };
        fs.writeFileSync(file, JSON.stringify(capture({ extras: { ignored: objectOverLimit } })));
        const objectDeep = run();
        assert.equal(objectDeep.status, 1);
        assert.match(objectDeep.stderr, /Capture JSON nesting exceeds maximum depth/);

        const exactLimit = capture({ extras: { ignored: [] } });
        const extraValues = 4000000 - jsonTokenCount(exactLimit);
        exactLimit.ignored = Array(extraValues).fill(0);
        fs.writeFileSync(file, JSON.stringify(exactLimit));
        const exactResult = run();
        assert.equal(exactResult.status, 0, 'exactly 4,000,000 tokens are accepted');
        const exactReport = JSON.parse(exactResult.stdout);
        assert.ok(exactReport.windows.before && exactReport.windows.after, 'the exact-limit capture passes schema validation');

        exactLimit.ignored.push(0);
        fs.writeFileSync(file, JSON.stringify(exactLimit));
        const tooWide = run();
        assert.equal(tooWide.status, 1);
        assert.match(tooWide.stderr, /Capture JSON exceeds maximum token count/);

        const containerHeavy = JSON.stringify(capture()).slice(0, -1) +
            `,"ignored":[${Array(200001).fill('[]').join(',')}]}`;
        assert.ok(Buffer.byteLength(containerHeavy) < 16 * 1024 * 1024);
        fs.writeFileSync(file, containerHeavy);
        const tooManyContainers = spawnSync(process.execPath,
            ['--max-old-space-size=64', cli, file, file], { encoding: 'utf8' });
        assert.equal(tooManyContainers.status, 1);
        assert.match(tooManyContainers.stderr, /Capture JSON exceeds maximum container count/);

        const keyedProperties = Array.from({ length: 250000 }, (_, index) => `${JSON.stringify(String(index))}:0`).join(',');
        const numberedValues = `${'0,'.repeat(3499999)}0`;
        const keyHeavy = JSON.stringify(capture()).slice(0, -1) +
            `,"extra":{"items":[${numberedValues}],"keys":{${keyedProperties}}}}`;
        assert.ok(Buffer.byteLength(keyHeavy) < 16 * 1024 * 1024);
        fs.writeFileSync(file, keyHeavy);
        const keyOverflow = run();
        assert.equal(keyOverflow.status, 1);
        assert.match(keyOverflow.stderr, /Capture JSON exceeds maximum token count/);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('bounds metadata cardinality and requires safely representable revision labels', () => {
    const atLimit = capture();
    for (let index = 0; index < 254; index++) atLimit.window.flags[`extra-${index}`] = false;
    atLimit.window.interveningRevisions = Array.from({ length: 1000 }, (_, index) =>
        (index + 1).toString(16).padStart(40, '0'));
    atLimit.window.confounders = ['known-revision-changes', 'viewer-activity', 'hour-budget', 'call-rate', 'over-tier'];
    atLimit.window.revision.d = 'd#9007199254740991';
    atLimit.window.revision.i = 'i#9007199254740991';
    assert.equal(validateCapture(atLimit).status, 'valid');

    const tooManyFlags = capture();
    for (let index = 0; index < 255; index++) tooManyFlags.window.flags[`extra-${index}`] = false;
    assert.throws(() => validateCapture(tooManyFlags), /maximum feature flag count/);
    const tooManyRevisions = capture();
    tooManyRevisions.window.interveningRevisions = Array(1001).fill(sha('c'));
    assert.throws(() => validateCapture(tooManyRevisions), /Invalid intervening revision list/);
    const tooManyConfounders = capture();
    tooManyConfounders.window.confounders = Array(6).fill('call-rate');
    assert.throws(() => validateCapture(tooManyConfounders), /Invalid confounder list/);
    const unsafeRevision = capture();
    unsafeRevision.window.revision.d = 'd#9007199254740992';
    assert.throws(() => validateCapture(unsafeRevision), /Invalid or unverified revision/);
    const longFlag = capture();
    longFlag.window.flags['x'.repeat(81)] = false;
    assert.throws(() => validateCapture(longFlag), /Invalid or incomplete feature flag state/);
    const sparseRevisions = capture();
    sparseRevisions.window.interveningRevisions = Array(1);
    assert.throws(() => validateCapture(sparseRevisions), /Invalid intervening revision list/);
    const sparseExecution = capture();
    sparseExecution.events.controllerExecutionMs = Array(1);
    assert.throws(() => validateCapture(sparseExecution), /Invalid controllerExecutionMs distribution/);
});

test('partial cadence evidence cannot hide a regression in omitted intervals', () => {
    const completeAfter = capture({ after: true, minutes: 60 });
    const perMinuteIntervals = Array.from({ length: 60 }, () => [
        ...Array(4).fill(200), ...Array(108).fill(500), ...Array(8).fill(650)
    ]).flat();
    completeAfter.events.controlIntervalMs = controlIntervals(perMinuteIntervals, 3600);
    completeAfter.events.controllerExecutionMs = executionObservations([9, 10, 11, 12], 120, 3600)
        .map((observation, index) => ({ ...observation,
            at: completeAfter.events.controlIntervalMs[index].at }));
    const full = compare(capture({ minutes: 60 }), completeAfter);
    assert.equal(full.windows.after.controlInterval.p95Ms, 650);
    assert.equal(full.verdict, 'FAIL');
    const droppedFinal = capture({ after: true });
    droppedFinal.events.controlIntervalMs = droppedFinal.events.controlIntervalMs.slice(0, -1).map(observation => ({
        ...observation, at: new Date(Date.parse(observation.at) - 1).toISOString()
    }));
    droppedFinal.events.controllerExecutionMs = [];
    assert.equal(validateCapture(droppedFinal).status, 'valid',
        'an infeasible opening-only omission is retried as feasible partial evidence');
    const dropped = compare(capture(), droppedFinal);
    assert.equal(dropped.windows.after.controlInterval.status, 'unavailable');
    assert.equal(dropped.acceptance.criteria.controlIntervalP95NoWorse, null);
    assert.equal(dropped.verdict, 'INCONCLUSIVE');
    const partialAfter = capture({ after: true });
    partialAfter.events.controlIntervalMs = controlIntervals(Array(1080).fill(500), 3600);
    const partial = compare(capture(), partialAfter);
    assert.equal(partial.windows.after.controlInterval.status, 'unavailable');
    assert.equal(partial.verdict, 'INCONCLUSIVE');

    const duplicateCompletionTime = capture();
    duplicateCompletionTime.events.controllerExecutionMs.forEach(observation => { observation.at = iso(30); });
    const duplicateTimeReport = analyzeCapture(duplicateCompletionTime).controller.executionMs;
    assert.equal(duplicateTimeReport.status, 'inconsistent');

    const oneMillisecondOffset = capture();
    oneMillisecondOffset.events.controllerExecutionMs[0].at =
        new Date(Date.parse(oneMillisecondOffset.events.controllerExecutionMs[0].at) - 1).toISOString();
    assert.equal(analyzeCapture(oneMillisecondOffset).controller.executionMs.status, 'inconsistent');

    const locallyCompleteExecution = capture();
    locallyCompleteExecution.events.controllerExecutionMs = executionObservations(Array(120).fill(0));
    const localBudget = analyzeCapture(locallyCompleteExecution).controller.executionMs;
    assert.equal(localBudget.status, 'inconsistent');

    const partialCadenceExecution = capture();
    partialCadenceExecution.events.controlIntervalMs = partialCadenceExecution.events.controlIntervalMs.slice(0, -2);
    assert.notEqual(analyzeCapture(partialCadenceExecution).controller.executionMs.status, 'inconsistent',
        'the unchanged partial-cadence evidence is not contradictory');
    partialCadenceExecution.events.controllerExecutionMs = executionObservations([10, 11, 12, 13]);
    partialCadenceExecution.events.controllerExecutionMs[3].durationMs = 600;
    partialCadenceExecution.events.controllerExecutionMs[3].at =
        partialCadenceExecution.events.controlIntervalMs[120].at;
    assert.equal(analyzeCapture(partialCadenceExecution).controller.executionMs.status, 'inconsistent',
        'a 600 ms execution cannot be a distinct serial call beside a 200 ms interval at the same rounded time');

    const omittedInteriorCadence = capture();
    omittedInteriorCadence.events.controllerExecutionMs = [];
    omittedInteriorCadence.events.controlIntervalMs.splice(200, 2);
    assert.equal(analyzeCapture(omittedInteriorCadence).controlInterval.status, 'unavailable',
        'interior omissions make cadence percentiles unavailable, not contradictory');
});

test('inconclusive when workload or flags do not match', () => {
    const higherRateAfter = capture({ after: true, callsScale: 1.25 });
    higherRateAfter.events.controlIntervalMs = controlIntervals(Array(1500).fill(400), 3600);
    higherRateAfter.events.controllerExecutionMs = higherRateAfter.events.controllerExecutionMs.map((observation, index) => ({
        ...observation,
        at: higherRateAfter.events.controlIntervalMs[index * 300].at
    }));
    const mismatch = compare(capture(), higherRateAfter);
    assert.equal(mismatch.matching.checks.callsPerSecondWithinTolerance, false);
    assert.deepEqual(Object.entries(mismatch.matching.checks).filter(([, result]) => result === false)
        .map(([name]) => name), ['callsPerSecondWithinTolerance']);
    assert.equal(mismatch.verdict, 'INCONCLUSIVE');
    const flagMismatch = compare(capture(), capture({ after: true,
        flags: { 'grid-stage-timing': false, 'perf-output-stage-reuse': true } }));
    assert.equal(flagMismatch.matching.checks.flagsMatch, false);
    assert.equal(flagMismatch.verdict, 'INCONCLUSIVE');
    const budgetMismatch = compare(capture(), capture({ after: true, hourBudgetMode: 'disabled' }));
    assert.equal(budgetMismatch.matching.checks.hourBudgetModeMatches, false);
});

test('requires workload totals to cover the exact performance sample span', () => {
    function sparseCapture(after = false) {
        const offset = after ? 3600 : 0;
        const data = capture({ after });
        data.window.expectedSampleIntervalSeconds = 135;
        data.samples = Array.from({ length: 5 }, (_, index) => ({
            at: iso(offset + index * 135), since: iso(offset - 60), pid: 123, rssBytes: 1000,
            controller: { calls: index * 270, syncMs: index * (after ? 2430 : 2700) },
            encoder: { publications: index * 27, syncMs: index * 6.75 },
            cpu: { totalTicks: index * 1000, idleTicks: index * 600 },
            nodeErrors: index, fatalErrors: 0, stallCount: 0, stalls: []
        }));
        data.window.revisionSamples = data.window.flagSamples = data.samples.length;
        data.events.controlIntervalMs = controlIntervals(Array(1080).fill(500), offset);
        return data;
    }
    const report = compare(sparseCapture(), sparseCapture(true));
    assert.equal(report.windows.before.coverage.measuredSeconds, 540);
    assert.equal(report.matching.checks.workloadScopeMatchesMeasuredSamples, false);
    assert.equal(report.verdict, 'INCONCLUSIVE');
    assert.ok(report.missingEvidence.some(item => item.includes('first-to-last performance sample interval')));

    const unscoped = capture();
    unscoped.window.workloadFrom = iso(1);
    unscoped.window.workloadTo = iso(599);
    unscoped.window.overTierCoverageSeconds = 598;
    const unscopedReport = compare(unscoped, capture({ after: true }));
    assert.equal(unscopedReport.matching.differences.viewerFractionRelative, null);
    assert.equal(unscopedReport.matching.differences.overTierFractionRelative, null);
    assert.equal(unscopedReport.matching.checks.viewerActivityWithinTolerance, null);
    assert.equal(unscopedReport.matching.checks.overTierWithinTolerance, null);
    assert.equal(unscopedReport.verdict, 'INCONCLUSIVE');

    const undersizedWorkload = capture();
    undersizedWorkload.window.workloadTo = iso(1);
    assert.throws(() => validateCapture(undersizedWorkload), /Invalid workload duration metadata/);
    const workloadOutsideWindow = capture();
    workloadOutsideWindow.window.to = iso(480);
    assert.throws(() => validateCapture(workloadOutsideWindow), /Invalid workload evidence timestamps/);
});

test('missing controller counters make execution reconciliation unavailable, not inconsistent', () => {
    const noCounters = capture();
    for (const sample of noCounters.samples) delete sample.controller;
    const report = analyzeCapture(noCounters);
    assert.equal(report.controller.executionMs.status, 'unverified');
    assert.equal(report.controlInterval.status, 'unavailable');
    assert.equal(report.controller.syncMsPerSecond.status, 'unavailable');
    const comparison = compare(noCounters, capture({ after: true }));
    assert.equal(comparison.matching.checks.controllerExecutionEvidenceConsistent, null);
    assert.equal(comparison.verdict, 'INCONCLUSIVE');
    assert.equal(validateCapture(noCounters).status, 'valid', 'absent optional counters are not contradictions');
});

test('rejects impossible encoder sync evidence and reports validator contradictions', () => {
    const overlong = capture({ events: false });
    overlong.samples.forEach((sample, index) => { sample.encoder.syncMs = index * 120000; });
    assert.equal(validateCapture(overlong).status, 'inconsistent');
    const overlongReport = analyzeCapture(overlong).encoder;
    assert.equal(overlongReport.status, 'inconsistent');
    assert.equal(overlongReport.publications.value, 120, 'publication deltas remain independently reportable');
    assert.equal(overlongReport.syncMsPerPublication.status, 'inconsistent');
    assert.equal(overlongReport.syncMsPerPublication.value, null);
    assert.equal(overlongReport.syncMsPerSecond.status, 'inconsistent');
    const after = capture({ after: true, events: false });
    after.samples.forEach((sample, index) => { sample.encoder.syncMs = index * 120000; });
    const comparison = compare(overlong, after);
    assert.equal(comparison.matching.checks.encoderSyncEvidenceConsistent, false);
    assert.equal(comparison.verdict, 'INCONCLUSIVE');

    const zeroPublications = capture({ events: false });
    zeroPublications.samples.forEach(sample => { sample.encoder.syncMs += 10; });
    assert.equal(validateCapture(zeroPublications).status, 'inconsistent');

    const initialControllerSync = capture({ events: false });
    initialControllerSync.samples.forEach((sample, index) => {
        sample.since = iso(-1);
        sample.controller.calls = 1 + index * 120;
        sample.controller.syncMs = 60000 + index * 1200;
    });
    assert.equal(analyzeCapture(initialControllerSync).controller.syncMsPerSecond.status, 'inconsistent',
        'the initial sync counter must fit controller process age even when calls have already occurred');

    const initialEncoderSync = capture({ events: false });
    initialEncoderSync.samples.forEach((sample, index) => {
        sample.since = iso(-1);
        sample.encoder.publications = 1 + index * 12;
        sample.encoder.syncMs = 60000 + index * 3;
    });
    assert.equal(analyzeCapture(initialEncoderSync).encoder.syncMsPerSecond.status, 'inconsistent',
        'the initial encoder sync counter must fit process age even when publications have occurred');

    const accumulatedSyncOverrun = capture({ events: false });
    accumulatedSyncOverrun.samples.forEach((sample, index) => {
        const syncMs = index === 0 ? 0 : index === 1 ? 60001 : 120002;
        sample.controller.syncMs = syncMs;
        sample.encoder.syncMs = syncMs;
        sample.encoder.publications = index;
    });
    const accumulatedReport = analyzeCapture(accumulatedSyncOverrun);
    assert.equal(accumulatedReport.controller.syncMsPerSecond.status, 'inconsistent',
        'per-poll rounding allowance cannot accumulate across busy polls and a later idle poll');
    assert.equal(accumulatedReport.encoder.syncMsPerSecond.status, 'inconsistent',
        'encoder sync work is also bounded across every observed cumulative span');

    const impossibleStalls = capture();
    impossibleStalls.samples[4].stallCount = 0;
    assert.equal(validateCapture(impossibleStalls).status, 'inconsistent');
});

test('bounds controller sync work by a complete cadence concentrated within one poll', () => {
    const concentrated = capture({ events: false });
    const durations = [...Array(60).fill(500), 30500, ...Array(1079).fill(500)];
    concentrated.events = { controlIntervalMs: controlIntervals(durations) };
    for (const sample of concentrated.samples) {
        const at = Date.parse(sample.at);
        const completed = concentrated.events.controlIntervalMs.filter(interval => Date.parse(interval.at) <= at).length;
        sample.controller.calls = completed + 1;
        sample.controller.syncMs = completed <= 60 ? completed * 1000 : 60000 + (completed - 60) * 500;
    }
    assert.equal(analyzeCapture(concentrated).controller.syncMsPerSecond.status, 'inconsistent',
        'a complete cadence shows that the first poll’s calls completed in only 30 seconds');
    assert.equal(validateCapture(concentrated).status, 'inconsistent');
    const oneShort = capture({ events: false });
    const completeIntervals = controlIntervals(durations);
    oneShort.events = { controlIntervalMs: completeIntervals.slice(1) };
    for (const sample of oneShort.samples) {
        const at = Date.parse(sample.at);
        const calls = completeIntervals.filter(interval => Date.parse(interval.at) <= at).length;
        sample.controller.calls = calls;
        sample.controller.syncMs = calls <= 60 ? calls * 1000 : 60000 + (calls - 60) * 500;
    }
    assert.equal(analyzeCapture(oneShort).controller.syncMsPerSecond.status, 'inconsistent',
        'the inferred first call keeps a one-short cadence bound to its measured poll span');
    const report = compare(concentrated, capture({ after: true }));
    assert.equal(report.verdict, 'INCONCLUSIVE');
});

test('uses one shared timestamp adjustment for complete-series poll capacity', () => {
    const data = cropCapture(capture({ events: false }), 10);
    data.events = { controlIntervalMs: Array.from({ length: 9 }, (_, index) => ({
        at: iso((index + 1) * 60), durationMs: index === 0 ? 60001 : 60000
    })) };
    data.samples.forEach((sample, index) => {
        const calls = Math.max(0, index - 1);
        sample.controller.calls = 1 + calls;
        sample.controller.syncMs = calls * 0.5;
    });

    assert.equal(validateCapture(data).status, 'valid',
        'shared +0.5 ms rounding places each boundary call and its 0.5 ms sync work in the right poll');
    const report = analyzeCapture(data);
    assert.equal(report.controller.syncMsPerSecond.value, 0.0075);
    assert.equal(report.controlInterval.p95Ms, 60001);
});

test('bounds complete-series capacity by the feasible predecessor adjustment', () => {
    const data = cropCapture(capture({ events: false }), 4);
    data.events = { controlIntervalMs: [
        { at: iso(0.002), durationMs: 2 },
        { at: iso(60.002), durationMs: 60000 },
        { at: iso(120.002), durationMs: 60000 },
        { at: iso(180.002), durationMs: 60000 }
    ] };
    data.samples.forEach((sample, index) => {
        const calls = Math.min(index, 4);
        sample.controller.calls = 1 + calls;
        sample.controller.syncMs = 1 + (calls === 0 ? 0 : 2 + (calls - 1) * 2.5);
    });

    assert.equal(validateCapture(data).status, 'inconsistent',
        'the +0.5 ms adjustment would move the predecessor after the capture and overstate each later poll capacity');
});

test('reconciles cadence capacity and execution time across poll spans', () => {
    const clippedCapacity = cropCapture(capture({ events: false }), 2);
    clippedCapacity.events = {
        controlIntervalMs: [{ at: iso(61), durationMs: 31000 }],
        controllerExecutionMs: []
    };
    clippedCapacity.samples.forEach((sample, index) => {
        sample.controller.calls = index;
        sample.controller.syncMs = index === 2 ? 20000 : 0;
    });
    assert.equal(analyzeCapture(clippedCapacity).controller.syncMsPerSecond.status, 'inconsistent',
        'the interval contributes only its one-second overlap with the poll containing its completion');
    const observedClippedCapacity = {
        ...clippedCapacity,
        events: { ...clippedCapacity.events, controllerExecutionMs: [{ at: iso(61), durationMs: 20000 }] }
    };
    const observedClippedReport = analyzeCapture(observedClippedCapacity).controller;
    assert.equal(observedClippedReport.executionMs.status, 'inconsistent',
        'a matched execution cannot claim more than the cadence capacity clipped to its assigned poll');
    assert.equal(observedClippedReport.syncMsPerSecond.status, 'inconsistent');

    function spanCapture(syncDeltas, partialExecutions) {
        const data = cropCapture(capture({ events: false }), 4);
        const intervals = controlIntervals(Array(480).fill(500));
        data.events = {
            controlIntervalMs: intervals,
            controllerExecutionMs: intervals.flatMap((interval, index) => partialExecutions && index % 120 === 119
                ? [] : [{ at: interval.at, durationMs: 100 }])
        };
        let syncMs = 0;
        data.samples.forEach((sample, index) => {
            sample.controller.calls = 1 + index * 120;
            if (index > 0) syncMs += syncDeltas[index - 1];
            sample.controller.syncMs = syncMs;
        });
        return data;
    }

    const completeDrift = analyzeCapture(spanCapture([12001, 12001, 11999, 11999], false));
    assert.equal(completeDrift.controller.syncMsPerSecond.status, 'inconsistent',
        'later compensating polls cannot hide a two-millisecond complete-execution span overrun');
    const partialDrift = analyzeCapture(spanCapture([12401, 12401, 12399, 12399], true));
    assert.equal(partialDrift.controller.syncMsPerSecond.status, 'inconsistent',
        'bounded omitted-call capacity and one rounding allowance cannot accumulate across polls');
});

test('checks every observed execution-sync span even without cadence assignments', () => {
    function noCadenceCapture(partial) {
        const data = cropCapture(capture({ events: false }), 5);
        const durations = [10, 11, 11, 9, 9];
        data.events = { controllerExecutionMs: durations.flatMap((durationMs, poll) =>
            partial && poll === 0 ? [] : [{ at: iso(poll * 60 + 30), durationMs }]) };
        data.samples.forEach((sample, index) => {
            sample.controller.calls = index;
            sample.controller.syncMs = index * 10;
        });
        return data;
    }

    assert.equal(analyzeCapture(noCadenceCapture(false)).controller.syncMsPerSecond.status, 'inconsistent',
        'poll residuals 0,-1,-1,+1,+1 contain a two-millisecond overrun despite a balanced total');
    assert.equal(analyzeCapture(noCadenceCapture(true)).controller.syncMsPerSecond.status, 'inconsistent',
        'partial observed executions retain the same contiguous-span lower bound');

    const completeExecutionOverrun = cropCapture(capture({ events: false }), 4);
    const overrunDeltas = [11, 11, 9, 10];
    completeExecutionOverrun.events = {
        controllerExecutionMs: Array.from({ length: 4 }, (_, poll) => ({ at: iso(poll * 60 + 30), durationMs: 10 }))
    };
    completeExecutionOverrun.samples.forEach((sample, index) => {
        sample.controller.calls = index;
        sample.controller.syncMs = overrunDeltas.slice(0, index).reduce((sum, value) => sum + value, 0);
    });
    assert.equal(analyzeCapture(completeExecutionOverrun).controller.syncMsPerSecond.status, 'inconsistent',
        'complete execution spans cannot leave more than 1 ms of unexplained sync time');
});

test('reconciles dense partial tied execution observations', () => {
    const cadenceCount = 20000;
    const callCount = cadenceCount * 2;
    const durationMs = 0.00001;
    const data = cropCapture(capture({ events: false }), 2);
    data.events = {
        controlIntervalMs: Array.from({ length: cadenceCount }, () => ({ at: iso(30), durationMs: 0 })),
        controllerExecutionMs: Array.from({ length: callCount }, () => ({ at: iso(30), durationMs }))
    };
    data.samples.forEach((sample, index) => {
        sample.controller.calls = index === 0 ? 0 : callCount;
        sample.controller.syncMs = index === 0 ? 0 : callCount * durationMs;
    });
    const report = analyzeCapture(data);
    assert.notEqual(report.controller.executionMs.status, 'inconsistent',
        'dense, partial cadence ties with unmatched executions fit their timestamp and sync evidence');
});

test('rejects malformed supplied optional counter containers', () => {
    for (const [key, value] of [['encoder', false], ['cpu', '']]) {
        const malformed = capture();
        for (const sample of malformed.samples) sample[key] = value;
        assert.throws(() => validateCapture(malformed), new RegExp(`Invalid ${key === 'cpu' ? 'CPU' : key} counter group`));
    }
    const explicitNull = capture();
    explicitNull.samples[0].controller = null;
    assert.throws(() => validateCapture(explicitNull), /Invalid controller counter group/);
});

test('FAIL only when valid matched evidence breaks the sync, cadence or RSS criterion', () => {
    const slowerIntervals = capture({ after: true, minutes: 60 });
    const slowerPerMinute = Array.from({ length: 60 }, () => [
        ...Array(4).fill(200), ...Array(108).fill(54400 / 108), ...Array(8).fill(600)
    ]).flat();
    slowerIntervals.events.controlIntervalMs = controlIntervals(slowerPerMinute, 3600);
    slowerIntervals.events.controllerExecutionMs = executionObservations([9, 10, 11, 12], 120, 3600)
        .map((observation, index) => ({ ...observation,
            at: slowerIntervals.events.controlIntervalMs[index].at }));
    assert.equal(compare(capture({ minutes: 60 }), slowerIntervals).verdict, 'FAIL');
    const growing = Array.from({ length: 61 }, (_, index) => index < 15 ? 1000 : index < 30 ? 1100 :
        index < 45 ? 1200 : 1300);
    const report = compare(capture({ minutes: 60 }), capture({ after: true, minutes: 60, rss: growing }));
    assert.equal(report.windows.after.rss.sustainedGrowth, true);
    assert.equal(report.verdict, 'FAIL');
    assert.equal(compare(capture({ minutes: 60 }), capture({ after: true, minutes: 60, callsScale: 1 }))
        .acceptance.syncImprovementPct.value, 10);
});

test('extra snapshots in one slot cannot reweight the RSS trend', () => {
    const rss = [1000, 1000, 1000, 1100, 1100, 1100, 1200, 1200, 1200, 1300, 1300];
    const baseline = capture({ rss });
    const extraPolls = capture({ rss });
    const template = extraPolls.samples[5];
    const extras = Array.from({ length: 100 }, (_, index) => ({ ...template,
        at: new Date(Date.parse(template.at) + index + 1).toISOString(), rssBytes: 1 }));
    extraPolls.samples.splice(6, 0, ...extras);
    extraPolls.window.revisionSamples += extras.length;
    extraPolls.window.flagSamples += extras.length;
    const expected = analyzeCapture(baseline).rss;
    const actual = analyzeCapture(extraPolls).rss;
    assert.deepEqual(actual.quarterMediansBytes, expected.quarterMediansBytes);
    assert.equal(actual.sustainedGrowth, expected.sustainedGrowth);
    assert.equal(actual.samples, expected.samples);
    const profile = [75, 75, 75, 75, 75, 1000, 1, 100, 200, 200, 200];
    const edgeBase = capture({ rss: profile });
    const extraEdge = capture({ rss: profile });
    edgeBase.window.to = extraEdge.window.to = iso(610);
    extraEdge.samples.push({ ...extraEdge.samples.at(-1), at: iso(605) });
    extraEdge.window.revisionSamples++;
    extraEdge.window.flagSamples++;
    assert.equal(analyzeCapture(edgeBase).rss.sustainedGrowth, true);
    assert.equal(analyzeCapture(extraEdge).rss.sustainedGrowth, true);
});

test('rejects counter resets, process restarts, excessive gaps and malformed records', () => {
    const reset = capture({ mutate: rows => { rows[5].controller.calls = 1; } });
    assert.throws(() => validateCapture(reset), /Counter regression/);
    const restarted = capture({ mutate: rows => { rows[5].pid = 456; } });
    assert.throws(() => validateCapture(restarted), /Process restart/);
    const gap = capture();
    gap.samples.splice(1, 9);
    gap.window.to = iso(960);
    gap.window.expectedSampleIntervalSeconds = 900;
    gap.samples[1].at = iso(960);
    assert.throws(() => validateCapture(gap), /gap exceeds 15 minutes/);
    const malformed = capture();
    malformed.samples[4].at = 'not-a-time';
    assert.throws(() => validateCapture(malformed), /Invalid sample/);
    const json = compare(reset, capture({ after: true }));
    assert.equal(json.verdict, 'INCONCLUSIVE');
    assert.match(json.missingEvidence.join('\n'), /Counter regression/);
    const impossibleCpuInterval = capture({ mutate: rows => {
        rows[0].cpu = { totalTicks: 100, idleTicks: 0 };
        rows[1].cpu = { totalTicks: 110, idleTicks: 20 };
        rows[2].cpu = { totalTicks: 200, idleTicks: 30 };
    } });
    assert.throws(() => validateCapture(impossibleCpuInterval), /Invalid CPU counter interval/);
});

test('deduplicates in-window stalls, ignores earlier rolling events and rejects future events', () => {
    const priorEvent = capture();
    for (const sample of priorEvent.samples) sample.stalls = [];
    priorEvent.samples[0].stalls = [{ at: iso(-1), delayMs: 1100 }];
    const report = analyzeCapture(priorEvent);
    assert.equal(report.eventLoop.stalls.value, 2);
    assert.equal(report.eventLoop.stalls.rollingEvents.uniqueRecentEvents, 0);
    const unmeasuredPrefix = capture();
    unmeasuredPrefix.window.to = iso(605);
    unmeasuredPrefix.events.controllerExecutionMs = executionObservations([10, 11, 12, 13], 120, 5);
    unmeasuredPrefix.samples.forEach((sample, index) => {
        sample.at = iso(index * 60 + 5);
        sample.stalls = [];
    });
    unmeasuredPrefix.events.controlIntervalMs = controlIntervals(Array(1200).fill(500), 5);
    unmeasuredPrefix.samples[0].stalls = [{ at: iso(2), delayMs: 1100 }];
    const prefixReport = analyzeCapture(unmeasuredPrefix);
    assert.equal(prefixReport.eventLoop.stalls.value, 2);
    assert.equal(prefixReport.eventLoop.stalls.rollingEvents.uniqueRecentEvents, 0);
    assert.equal(prefixReport.eventLoop.stalls.rollingEvents.recentEventsAreCapped, true);
    const futureEvent = capture();
    futureEvent.samples[4].stalls = [{ at: iso(241), delayMs: 1100 }];
    assert.throws(() => validateCapture(futureEvent), /Invalid stall events/);
});

test('reports overflow in finite rolling stall-delay aggregates explicitly', () => {
    const data = capture();
    data.samples.forEach((sample, index) => {
        sample.stalls = [];
        sample.stallCount = Math.min(index, 2);
    });
    data.samples[1].stalls = [{ at: iso(30), delayMs: Number.MAX_VALUE }];
    data.samples[2].stalls = [{ at: iso(90), delayMs: Number.MAX_VALUE }];
    assert.equal(validateCapture(data).status, 'inconsistent',
        'the validator must reject an overflowing complete rolling-delay aggregate');
    const report = analyzeCapture(data);
    assert.equal(report.eventLoop.stalls.rollingEvents.status, 'inconsistent');
    assert.equal(report.eventLoop.stalls.rollingEvents.sampledDelayMs, null);
    assert.match(report.eventLoop.stalls.rollingEvents.needed, /representable as a finite number/);
    assert.equal(report.eventLoop.stalls.status, 'available', 'the cumulative counter agrees with both events');
    assert.equal(compare(data, capture({ after: true })).matching.checks.stallEvidenceConsistent, false,
        'the matching gate must include the overflow status itself');
});

test('marks interval stall evidence inconsistent despite a later compensating counter increment', () => {
    const contradictory = capture();
    for (const sample of contradictory.samples) {
        sample.stallCount = 0;
        sample.stalls = [];
    }
    contradictory.samples[5].stalls = [{ at: iso(241), delayMs: 1101 }];
    contradictory.samples.slice(7).forEach(sample => { sample.stallCount = 1; });
    const report = compare(contradictory, capture({ after: true }));
    assert.equal(report.windows.before.eventLoop.stalls.status, 'inconsistent');
    assert.equal(report.windows.before.eventLoop.stalls.value, null);
    assert.equal(report.windows.before.eventLoop.stalls.rollingEvents.status, 'available');
    assert.equal(report.windows.before.eventLoop.stalls.rollingEvents.uniqueRecentEvents, 1);
    assert.equal(report.windows.before.eventLoop.stalls.rollingEvents.sampledDelayMs, 1101);
    assert.equal(report.windows.before.eventLoop.stalls.rollingEvents.recentEventsAreCapped, null);
    assert.ok(report.missingEvidence.includes(
        'Distinct in-window stall events must not exceed the cumulative stallCount delta in any sample interval.'));
    assert.equal(report.matching.checks.stallEvidenceConsistent, false);
    assert.equal(report.verdict, 'INCONCLUSIVE');
});

test('rejects counter and execution observations that cannot describe the same controller work', () => {
    const noControllerCalls = capture();
    noControllerCalls.samples.forEach(sample => { sample.controller.calls = 0; });
    assert.throws(() => analyzeCapture(noControllerCalls), /syncMs increased without a call/);

    const noEncoderCalls = capture();
    noEncoderCalls.samples.forEach(sample => { sample.encoder.publications = 0; });
    assert.throws(() => analyzeCapture(noEncoderCalls), /syncMs increased without a publication/);

    const zeroSyncAfter = capture({ after: true });
    zeroSyncAfter.samples.forEach(sample => { sample.controller.syncMs = 0; });
    const report = compare(capture(), zeroSyncAfter);
    assert.equal(report.windows.after.controller.executionMs.status, 'inconsistent');
    assert.equal(report.matching.checks.controllerExecutionEvidenceConsistent, false);
    assert.equal(report.verdict, 'INCONCLUSIVE');

    const excessExecution = capture();
    excessExecution.events.controllerExecutionMs = executionObservations(Array(1210).fill(1), 121);
    const excess = compare(excessExecution, capture({ after: true }));
    assert.equal(excess.windows.before.controller.executionMs.status, 'inconsistent');
    assert.equal(excess.verdict, 'INCONCLUSIVE');

    const observationsCrowdOneCall = capture();
    observationsCrowdOneCall.samples.forEach((sample, index) => {
        sample.controller.calls = index * 120;
        sample.controller.syncMs = index === 0 ? 0 : 100 + (index - 1) * 50;
    });
    observationsCrowdOneCall.events.controllerExecutionMs = executionObservations([80, 80]);
    const crowded = compare(observationsCrowdOneCall, capture({ after: true }));
    assert.equal(crowded.windows.before.controller.executionMs.status, 'inconsistent');
    assert.equal(crowded.matching.checks.controllerExecutionEvidenceConsistent, false);
    assert.equal(crowded.verdict, 'INCONCLUSIVE');

    const underreportedExecution = capture();
    underreportedExecution.events.controllerExecutionMs = executionObservations(Array(1200).fill(0));
    const underreported = compare(underreportedExecution, capture({ after: true }));
    assert.equal(underreported.windows.before.controller.executionMs.status, 'inconsistent');
    assert.equal(underreported.matching.checks.controllerExecutionEvidenceConsistent, false);
    assert.equal(underreported.verdict, 'INCONCLUSIVE');

    const unobservedSyncOverrun = capture();
    unobservedSyncOverrun.events.controllerExecutionMs = unobservedSyncOverrun.events.controlIntervalMs
        .filter((_, index) => index % 120 !== 119)
        .map(interval => ({ at: interval.at, durationMs: 0 }));
    const unobservedSync = analyzeCapture(unobservedSyncOverrun).controller;
    assert.equal(unobservedSync.executionMs.status, 'inconsistent');
    assert.equal(unobservedSync.syncMsPerSecond.status, 'inconsistent');
    assert.equal(validateCapture(unobservedSyncOverrun).status, 'inconsistent');

    const oneShort = capture();
    oneShort.events.controlIntervalMs = oneShort.events.controlIntervalMs.slice(1);
    oneShort.events.controllerExecutionMs = oneShort.events.controlIntervalMs.slice(0, 119)
        .map(interval => ({ at: interval.at, durationMs: 0 }));
    assert.equal(analyzeCapture(oneShort).controller.syncMsPerSecond.status, 'inconsistent',
        'the inferred call in a one-short series has only its measured poll span as sync capacity');

    const preWindowInterval = capture();
    preWindowInterval.events.controlIntervalMs = controlIntervals([60000, ...Array(1199).fill(500)], -59.5);
    preWindowInterval.events.controllerExecutionMs = preWindowInterval.events.controlIntervalMs.slice(1)
        .map((interval, index) => ({ at: interval.at, durationMs: index < 119 ? 5 : 10 }));
    preWindowInterval.samples.forEach(sample => { sample.controller.calls++; });
    assert.equal(analyzeCapture(preWindowInterval).controller.syncMsPerSecond.status, 'inconsistent',
        'unobserved sync capacity cannot use the pre-window part of a cadence interval');

    const impossiblePartialExecution = capture();
    impossiblePartialExecution.events.controllerExecutionMs = executionObservations([1202]);
    const partial = compare(impossiblePartialExecution, capture({ after: true }));
    assert.equal(partial.windows.before.controller.executionMs.status, 'inconsistent');
    assert.equal(partial.verdict, 'INCONCLUSIVE');

    const executionStartsBeforeWindow = capture();
    executionStartsBeforeWindow.events.controllerExecutionMs[0].durationMs = 800;
    assert.equal(analyzeCapture(executionStartsBeforeWindow).controller.executionMs.status, 'inconsistent');

    const executionExceedsCallInterval = capture();
    executionExceedsCallInterval.events.controllerExecutionMs[1].durationMs = 600;
    assert.equal(analyzeCapture(executionExceedsCallInterval).controller.executionMs.status, 'inconsistent');
});

test('keeps cumulative stall rate but marks absent rolling-event samples unavailable', () => {
    const absent = capture();
    for (const sample of absent.samples) delete sample.stalls;
    const report = analyzeCapture(absent).eventLoop.stalls;
    assert.equal(report.value, 2);
    assert.equal(report.ratePerHour, 12);
    assert.equal(report.rollingEvents.status, 'unavailable');
    assert.equal(report.rollingEvents.value, null);
    const absentLong = capture({ minutes: 60 });
    for (const sample of absentLong.samples) delete sample.stalls;
    const comparison = compare(absentLong, capture({ after: true, minutes: 60 }));
    assert.ok(comparison.missingEvidence.some(item => item.includes('Rolling stall-event arrays')));
    assert.equal(comparison.verdict, 'PASS', 'absent optional rolling events do not make otherwise valid evidence inconsistent');

    const rollingOnly = capture();
    for (const sample of rollingOnly.samples) delete sample.stallCount;
    const rolling = analyzeCapture(rollingOnly).eventLoop.stalls;
    assert.equal(rolling.status, 'unavailable');
    assert.equal(rolling.rollingEvents.status, 'available');
    assert.equal(rolling.rollingEvents.uniqueRecentEvents, 1);
    assert.equal(rolling.rollingEvents.sampledDelayMs, 1100);
    assert.equal(rolling.rollingEvents.recentEventsAreCapped, null);
});

test('uses inclusive quarter boundaries and nearest-rank medians for RSS trend', () => {
    const data = capture();
    data.samples = data.samples.slice(0, 9);
    data.window.to = iso(480);
    data.window.workloadTo = iso(480);
    data.window.viewerSeconds = 48;
    data.window.overTierSeconds = 48;
    data.window.overTierCoverageSeconds = 480;
    data.events.controlIntervalMs = controlIntervals(Array(960).fill(500));
    [100, 200, 1000, 300, 400, 500, 600, 700, 800].forEach((value, i) => {
        data.samples[i].rssBytes = value;
    });
    assert.deepEqual(analyzeCapture(data).rss.quarterMediansBytes, [200, 400, 500, 700]);
    [100, 300, 150, 150, 150, 150, 150, 150, 150].forEach((value, i) => {
        data.samples[i].rssBytes = value;
    });
    const evenMedian = analyzeCapture(data).rss;
    assert.deepEqual(evenMedian.quarterMediansBytes, [150, 150, 150, 150]);
    assert.equal(evenMedian.sustainedGrowth, false);
});

test('rejects zero or unverified revisions and reports absent live metrics explicitly', () => {
    const unverified = capture();
    unverified.window.revision.verified = false;
    assert.throws(() => validateCapture(unverified), /unverified revision/);
    const zeroSha = capture();
    zeroSha.window.revision.sha = '0'.repeat(40);
    assert.throws(() => validateCapture(zeroSha), /Invalid or unverified revision/);
    const arraySha = capture();
    arraySha.window.revision.sha = [sha('a')];
    assert.throws(() => validateCapture(arraySha), /Invalid or unverified revision/);
    const arrayInterveningSha = capture({ after: true });
    arrayInterveningSha.window.interveningRevisions = [[sha('c')]];
    assert.throws(() => validateCapture(arrayInterveningSha), /Invalid intervening revision list/);
    const invalidPost298Evidence = capture({ after: true });
    invalidPost298Evidence.window.revision.post298EvidenceSha = '0'.repeat(40);
    assert.throws(() => validateCapture(invalidPost298Evidence), /post-#298 ancestry/);
    const noEncoder = capture();
    for (const sample of noEncoder.samples) delete sample.encoder;
    const report = analyzeCapture(noEncoder);
    assert.equal(report.encoder.status, 'unavailable');
    assert.match(report.encoder.syncMsPerPublication.needed, /gridLiveHighResolution/);
    const noPublications = capture();
    for (const sample of noPublications.samples) sample.encoder = { publications: 0, syncMs: 0 };
    const emptyEncoder = analyzeCapture(noPublications).encoder;
    assert.equal(emptyEncoder.status, 'available');
    assert.equal(emptyEncoder.publications.value, 0);
    assert.equal(emptyEncoder.syncMsPerSecond.value, 0);
    assert.equal(emptyEncoder.syncMsPerPublication.status, 'unavailable');
});

test('requires verified #298 ancestry for a post-change acceptance comparison', () => {
    const unverifiedAfter = capture({ after: true });
    delete unverifiedAfter.window.revision.post298Verified;
    delete unverifiedAfter.window.revision.post298EvidenceSha;
    const report = compare(capture(), unverifiedAfter);
    assert.equal(report.matching.checks.revisionsVerified, true);
    assert.equal(report.matching.checks.post298AncestryVerified, false);
    assert.equal(report.matching.revisions.post298Ancestry.status, 'unknown');
    assert.equal(report.verdict, 'INCONCLUSIVE');
});

test('rejects a pre-#298 baseline with contradictory post-#298 evidence', () => {
    const contradictoryBefore = capture();
    contradictoryBefore.window.revision.post298Verified = true;
    contradictoryBefore.window.revision.post298EvidenceSha = sha('c');
    const report = compare(contradictoryBefore, capture({ after: true }));
    assert.equal(report.matching.checks.revisionsVerified, true);
    assert.equal(report.matching.checks.pre298BaselineVerified, false);
    assert.equal(report.matching.revisions.pre298Baseline.status, 'contradictory');
    assert.equal(report.verdict, 'INCONCLUSIVE');
});

test('does not label a non-d#312 before window as a verified pre-#298 baseline', () => {
    const wrongBaseline = capture();
    wrongBaseline.window.revision.d = 'd#313';
    const report = compare(wrongBaseline, capture({ after: true }));
    assert.equal(report.matching.checks.revisionsVerified, false);
    assert.equal(report.matching.checks.pre298BaselineVerified, false);
    assert.equal(report.matching.revisions.pre298Baseline.status, 'wrong-revision');
    assert.equal(report.verdict, 'INCONCLUSIVE');
});

test('rejects cross-window revision evidence contradictions from a matched verdict', () => {
    const wrongAncestry = capture({ after: true });
    wrongAncestry.window.revision.post298EvidenceSha = sha('a');
    const ancestryReport = compare(capture(), wrongAncestry);
    assert.equal(ancestryReport.matching.checks.revisionEvidenceConsistent, false);
    assert.equal(ancestryReport.matching.revisions.post298Ancestry.status, 'contradictory');
    assert.equal(ancestryReport.verdict, 'INCONCLUSIVE');

    const endpointReportedAsIntervening = capture({ after: true });
    endpointReportedAsIntervening.window.interveningRevisions.push(sha('a'));
    const interveningReport = compare(capture(), endpointReportedAsIntervening);
    assert.equal(interveningReport.matching.checks.revisionEvidenceConsistent, false);
    assert.equal(interveningReport.matching.revisions.intervening.status, 'contradictory');
    assert.ok(interveningReport.matching.revisions.intervening.shas.includes(sha('a')));
    assert.equal(interveningReport.verdict, 'INCONCLUSIVE');
});

test('retains intervening revisions reported only by the before window', () => {
    const before = capture();
    before.window.interveningRevisions = [sha('d')];
    const after = capture({ after: true });
    delete after.window.interveningRevisions;
    const report = compare(before, after);
    assert.deepEqual(report.matching.revisions.intervening, { status: 'reported', shas: [sha('d')] });
});

test('collects missing counter evidence from sanitized output leaf metrics', () => {
    const before = capture();
    for (const sample of before.samples) {
        delete sample.controller;
        delete sample.encoder;
    }
    const report = compare(before, capture({ after: true }));
    assert.equal(report.windows.before.controller.calls.status, 'unavailable');
    assert.equal(report.windows.before.encoder.status, 'unavailable');
    assert.ok(report.missingEvidence.some(value => value.includes('gridLiveHighResolution')));
    assert.ok(report.missingEvidence.some(value => value.includes('Battery + Grid Controller')));
    assert.ok(report.missingEvidence.every(value => typeof value === 'string'));
});

test('reports each available error counter independently', () => {
    const errorsOnly = capture();
    for (const sample of errorsOnly.samples) delete sample.fatalErrors;
    const errors = analyzeCapture(errorsOnly).nodeErrors;
    assert.equal(errors.errors.value, 10);
    assert.equal(errors.errorsPerHour.value, 60);
    assert.equal(errors.fatals.status, 'unavailable');
    const fatalsOnly = capture();
    for (const sample of fatalsOnly.samples) delete sample.nodeErrors;
    const fatals = analyzeCapture(fatalsOnly).nodeErrors;
    assert.equal(fatals.fatals.value, 0);
    assert.equal(fatals.fatalsPerHour.value, 0);
    assert.equal(fatals.errors.status, 'unavailable');
});

test('serializes only the whitelisted sanitized aggregate fields', () => {
    const flags = { 'grid-stage-timing': false, 'perf-output-stage-reuse': false, 'private-host': true };
    const report = compare(capture({ flags,
        extras: { privateHost: 'private-host.invalid', rawLogs: 'do not export', deviceId: 'secret-id' } }),
    capture({ after: true, flags }));
    const output = JSON.stringify(report);
    assert.doesNotMatch(output, /private-host|do not export|secret-id/);
    assert.equal('_raw' in report.windows.before, false);
    const direct = analyzeCapture(capture({ flags }));
    assert.equal('_raw' in direct, false, 'module results must not expose raw window metadata');
    assert.doesNotMatch(JSON.stringify(direct), /private-host/);
    assert.deepEqual(report.windows.before.flagState, { 'grid-stage-timing': false, 'perf-output-stage-reuse': false });
});

test('preserves comparator diagnostic for a non-object window', () => {
    const invalid = capture();
    invalid.window = [];
    const report = compare(invalid, capture({ after: true }));
    assert.ok(report.missingEvidence.includes('before window rejected: Invalid window timestamps'));
});

test('sanitizes unexpected module API exceptions in rejected-window reports', () => {
    const hostile = capture();
    Object.defineProperty(hostile.window, 'revisionVerified', {
        get() { throw new Error('private-host.invalid'); }
    });
    const report = compare(hostile, capture({ after: true }));
    const output = JSON.stringify(report);
    assert.match(output, /Capture validation failed/);
    assert.doesNotMatch(output, /private-host\.invalid/);
    assert.throws(() => analyzeCapture(hostile), { message: 'Capture validation failed' });
    assert.throws(() => validateCapture(hostile), { message: 'Capture validation failed' });

    const lateGetter = capture();
    const storedWindow = lateGetter.window;
    let reads = 0;
    Object.defineProperty(lateGetter, 'window', {
        get() {
            if (++reads > 2) throw new Error('private-host.invalid');
            return storedWindow;
        }
    });
    const lateReport = compare(lateGetter, capture({ after: true }));
    assert.equal(lateReport.verdict, 'INCONCLUSIVE');
    assert.doesNotMatch(JSON.stringify(lateReport), /private-host\.invalid/);
});

test('exported capture validation returns no raw window or sample metadata', () => {
    const tainted = capture();
    tainted.window.privateHost = 'window-secret.invalid';
    tainted.samples[0].rawLog = 'sample-secret';
    const result = validateCapture(tainted);
    assert.deepEqual(result, { status: 'valid' });
    assert.doesNotMatch(JSON.stringify(result), /window-secret|sample-secret/);
});

test('matches over-tier fractions by relative tolerance and treats zero as matching only zero', () => {
    const equal = compare(capture(), capture({ after: true }));
    assert.equal(equal.matching.checks.overTierWithinTolerance, true);
    assert.equal(equal.matching.differences.overTierFractionRelative, 0);

    const within = capture({ after: true });
    within.window.overTierSeconds = 63;
    assert.equal(compare(capture(), within).matching.checks.overTierWithinTolerance, true);

    const zero = capture();
    zero.window.overTierSeconds = 0;
    assert.equal(compare(zero, capture({ after: true })).matching.checks.overTierWithinTolerance, false);

    const subnormal = capture({ after: true });
    subnormal.window.overTierSeconds = 1e-321;
    const underflowed = compare(zero, subnormal);
    assert.equal(underflowed.matching.checks.overTierWithinTolerance, false);
    assert.equal(underflowed.matching.differences.overTierFractionRelative, 1);

    const outside = capture({ after: true });
    outside.window.overTierSeconds = 68;
    assert.equal(compare(capture(), outside).matching.checks.overTierWithinTolerance, false);
});
