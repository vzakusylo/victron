'use strict';

const { gunzipSync } = require('node:zlib');
const { evaluateChecks, gridLiveChecks } = require('./acceptance-checks');
const schema = require('./evidence-schema');
const { parsePerf } = require('./verify-24h');

const DAY = 86400000;
const MIN = 60000;
const valid = schema.nonnegative;
const SETPOINT_REASONS = new Set(['pending', 'superseded', 'stale', 'unavailable', 'mismatched',
    'controller-fault', 'pre-apply', 'predates-write', 'apply-time-unknown', 'invalid-feedback']);
const quantile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1] : null;
const sampled = (rows, start, end, gap) => rows.length > 0 &&
    [start, ...rows.map(row => row.at), end].every((at, i, all) => !i || (at >= all[i - 1] && at - all[i - 1] <= gap));
function intervalCoverage(intervals, start, end) {
    let cursor = start, largestGapMs = 0, missingMs = 0;
    for (const [from, to] of [...intervals, [end, end]]) {
        const gap = Math.max(0, from - cursor);
        largestGapMs = Math.max(largestGapMs, gap);
        missingMs += gap;
        cursor = Math.max(cursor, to);
    }
    return { valid: largestGapMs <= 15 * MIN && missingMs <= 25 * MIN, largestGapMs, missingMs };
}
function deduplicateQuick(quick) {
    const rows = new Map();
    const duplicateTimes = [];
    for (const [index, row] of quick.entries()) {
        const key = valid(row?.at) ? row.at : `invalid:${index}`;
        const previous = rows.get(key);
        if (!previous) { rows.set(key, row); continue; }
        duplicateTimes.push(row?.at);
        const levels = { INFO: 0, PASS: 1, WARN: 2, FAIL: 3 };
        const checks = new Map((previous.checks ?? []).map(check => [check.id, check]));
        for (const check of row.checks ?? []) {
            const old = checks.get(check.id);
            if (!old || (levels[check.level] ?? 0) > (levels[old.level] ?? 0)) checks.set(check.id, check);
        }
        rows.set(key, { ...previous, checks: [...checks.values()], duplicateRevision: previous.applied?.sha !== row.applied?.sha ||
            previous.applied?.d !== row.applied?.d || previous.applied?.i !== row.applied?.i });
    }
    return { rows: [...rows.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)),
        duplicates: duplicateTimes.length, duplicateTimes };
}
function missingQuickIntervals(rows, start, end) {
    const interval = 15 * MIN;
    const times = [...new Set(rows.filter(row => valid(row?.at) && row.at >= start && row.at <= end &&
        row.error?.phase !== 'read-only GX capture' && !row.checks?.some(check => check.id === 'revision' &&
            check.level === 'WARN' && /^(?:Malformed|Unreadable) quick report$/.test(check.detail)))
        .map(row => row.at))].sort((a, b) => a - b);
    const intervals = Math.ceil((end - start) / interval), covered = new Set();
    for (const at of times) {
        const index = Math.floor((at - start) / interval);
        if (index >= 0 && index < intervals) covered.add(index);
    }
    return intervals - covered.size;
}
function rssEvidence(rows, start, end) {
    const segments = [];
    for (const row of rows) {
        const segment = segments.at(-1), previous = segment?.at(-1);
        if (previous?.pid === row.pid && previous.since === row.since && row.at - previous.at <= 15 * MIN) segment.push(row);
        else segments.push([row]);
    }
    const growth = segments.flatMap(segment => {
        const first = segment[0].at, span = segment.at(-1).at - first;
        if (span < 60 * MIN) return [];
        const quarter = span / 4;
        const median = n => quantile(segment.filter(row => row.at >= first + n * quarter && row.at <= first + (n + 1) * quarter)
            .map(row => row.memoryUsage.rss), 0.5);
        const [initial, third, fourth] = [median(0), median(2), median(3)];
        return [initial, third, fourth].every(schema.positive) ? [Math.max(0, Math.min(third, fourth) - initial)] : [];
    });
    return { valid: sampled(rows, start, end, 15 * MIN) && growth.length === segments.length,
        growth: growth.length ? Math.max(...growth) : null };
}
function records(files, pattern, timestamp = 'at') {
    const unique = new Map();
    const duplicates = [];
    let malformed = false;
    for (const [name, buffer] of Object.entries(files)) {
        if (!pattern.test(name)) continue;
        let content;
        try { content = (name.endsWith('.gz') ? gunzipSync(buffer, { maxOutputLength: 8 * 1024 * 1024 }) : buffer).toString('utf8'); }
        catch { malformed = true; continue; }
        const parsed = name.startsWith('perf-') ? parsePerf(content) : schema.parseRecords(content, row => valid(row?.[timestamp]) &&
            (name.startsWith('grid-summary/') ? schema.grid(row) :
                typeof row.rule === 'string' || (row.rule === undefined && row.kind === 'flag' &&
                    typeof row.text === 'string' && /^defrost flag (ON|OFF) \(.+\)$/.test(row.text))));
        malformed ||= parsed.malformed;
        for (const row of parsed.rows) {
            const key = `${row[timestamp]}:${row.rule ?? ''}`;
            if (unique.has(key)) duplicates.push(row[timestamp]);
            else unique.set(key, { ...row, at: row[timestamp] });
        }
    }
    return { rows: [...unique.values()].sort((a, b) => a.at - b.at), malformed, duplicates };
}

function matchingPolls(quick, start, end, deploy) {
    const unique = deduplicateQuick(quick);
    const inWindow = unique.rows.filter(row => valid(row?.at) && row.at >= start && row.at <= end);
    const matched = inWindow.filter(row => row.applied?.sha === deploy.sha &&
        row.applied?.d === deploy.d && row.applied?.i === deploy.i &&
        row.checks.some(check => check.id === 'revision' && check.level === 'PASS'));
    const duplicateCount = unique.duplicateTimes.filter(at => valid(at) && at >= start && at <= end).length;
    return { matched, duplicateCount, valid: duplicateCount === 0 && matched.length > 0 && matched.length === inWindow.length &&
        inWindow.every(row => !row.checks.some(check => check.id === 'flags' && check.level === 'FAIL')) };
}

function observe(files, quick, start, end, deploy, missing = []) {
    const within = row => row.at >= start && row.at <= end;
    const { matched: polls, valid: revisionPollEvidenceValid, duplicateCount } = matchingPolls(quick, start, end, deploy);
    const uniqueQuick = deduplicateQuick(quick).rows;
    const performance = records(files, /^perf-/);
    const summaries = records(files, /^grid-summary\//);
    const automations = records(files, /^automations\//, 't');
    const perfRows = performance.rows.filter(within);
    const hasPerfRevision = perfRows.some(row => ['sha', 'd', 'i'].some(key => Object.hasOwn(row, key)));
    const perfRevisionValid = !hasPerfRevision || perfRows.every(row => row.sha === deploy.sha && row.d === deploy.d && row.i === deploy.i);
    const duplicatePerf = performance.duplicates.some(at => at >= start && at <= end);
    const duplicateGrid = summaries.duplicates.some(at => at >= start && at <= end);
    const duplicateAutomations = automations.duplicates.some(at => at >= start && at <= end);
    const invalidPerf = performance.malformed || duplicatePerf || !perfRevisionValid || missing.some(item => /^perf(?:[-/:])/.test(item));
    const invalidGrid = summaries.malformed || duplicateGrid || missing.some(item => /^grid-(?:summary|live)(?:[/:])/.test(item));
    const perf = invalidPerf ? [] : perfRows;
    const grid = invalidGrid ? [] : summaries.rows.filter(within);
    const cadence = polls.filter(row => schema.cadence(row.cadenceP95Ms) &&
        row.checks.some(check => check.id === 'cadence' && check.level === 'PASS'));
    const missingIntervals = missingQuickIntervals(uniqueQuick, start, end);
    const metrics = {}, coverage = {}, nodeIntervals = [], blockIntervals = [], plannerIntervals = [];
    let nodeCalls = 0, nodeSync = 0, nodeMs = 0, blockCalls = 0, blockSync = 0;
    let plannerCalls = 0, plannerSync = 0, plannerIntervalsValid = true;
    const findNode = row => Array.isArray(row.nodes) ? row.nodes.find(node => node?.name === 'Battery + Grid Controller') : null;
    const delta = (a, b) => [a?.calls, a?.syncMs, b?.calls, b?.syncMs].every(value => valid(value) && value >= 0) &&
        b.calls > a.calls && b.syncMs >= a.syncMs ? [b.calls - a.calls, b.syncMs - a.syncMs] : null;
    for (let i = 1; i < perf.length; i++) {
        const [a, b] = [perf[i - 1], perf[i]];
        const dt = b.at - a.at;
        if (a.since !== b.since || a.pid !== b.pid) {
            plannerIntervalsValid = false;
            continue;
        }
        if (dt <= 0 || dt > 15 * MIN) {
            plannerIntervalsValid = false;
            continue;
        }
        const node = delta(findNode(a), findNode(b));
        if (node) { nodeCalls += node[0]; nodeSync += node[1]; nodeMs += dt; nodeIntervals.push([a.at, b.at]); }
        const block = delta(a.gridBlocks?.gridOutputStage, b.gridBlocks?.gridOutputStage);
        if (block) { blockCalls += block[0]; blockSync += block[1]; blockIntervals.push([a.at, b.at]); }
        const planner = delta(a.gridBlocks?.planGridHour, b.gridBlocks?.planGridHour);
        if (planner) {
            plannerCalls += planner[0];
            plannerSync += planner[1];
            plannerIntervals.push([a.at, b.at]);
        } else plannerIntervalsValid = false;
    }
    coverage.node01SyncMsPerSecond = intervalCoverage(nodeIntervals, start, end);
    coverage.gridOutputStageSyncMsPerCall = intervalCoverage(blockIntervals, start, end);
    const plannerCoverage = intervalCoverage(plannerIntervals, start, end);
    coverage.planGridHourSyncMsPerCall = { ...plannerCoverage,
        valid: plannerCoverage.valid && plannerIntervalsValid };
    coverage.performanceRevision = { valid: perfRevisionValid };
    coverage.performanceDuplicates = { valid: !duplicatePerf, count: performance.duplicates.filter(at => at >= start && at <= end).length };
    if (coverage.node01SyncMsPerSecond.valid && nodeCalls > 0) metrics.node01SyncMsPerSecond = nodeSync / (nodeMs / 1000);
    if (coverage.gridOutputStageSyncMsPerCall.valid && blockCalls > 0) metrics.gridOutputStageSyncMsPerCall = blockSync / blockCalls;
    if (coverage.planGridHourSyncMsPerCall.valid && plannerCalls > 0) {
        metrics.planGridHourSyncMsPerCall = plannerSync / plannerCalls;
    }
    coverage.cadenceP95Ms = { valid: cadence.length === polls.length && sampled(cadence, start, end, 20 * MIN) &&
        missingIntervals === 0 };
    if (coverage.cadenceP95Ms.valid) metrics.cadenceP95Ms = quantile(cadence.map(row => row.cadenceP95Ms), 0.95);
    const feedback = polls.map(row => ({ at: row.at, level: row.checks.find(check => check.id === 'setpoint')?.level }));
    const feedbackErrors = automations.rows.filter(row => within(row) && row.rule === 'grid_feedback');
    coverage.setpointFeedbackFailures = { valid: !automations.malformed && !duplicateAutomations && revisionPollEvidenceValid &&
        missingIntervals === 0 &&
        !missing.some(item => /^automations[:/]/.test(item)) &&
        sampled(feedback, start, end, 20 * MIN) &&
        feedback.every(row => ['PASS', 'FAIL'].includes(row.level)) };
    metrics.setpointFeedbackFailures = feedbackErrors.length + uniqueQuick.filter(row => valid(row?.at) && within(row) &&
        row.checks.some(check => check.id === 'setpoint' && check.level === 'FAIL')).length;
    metrics.setpointFeedbackSuperseded = uniqueQuick.filter(row => within(row) &&
        row.checks.some(check => check.id === 'setpoint' && check.reason === 'superseded')).length;
    const rss = rssEvidence(perf, start, end);
    coverage.sustainedRssGrowthBytes = { valid: rss.valid };
    if (rss.growth !== null) metrics.sustainedRssGrowthBytes = rss.growth;
    const comparableGrid = grid.filter(row => schema.signed(row.maxGridW) && schema.signed(row.maxLoadW));
    const overTierFraction = sampled(comparableGrid, start, end, 10 * MIN) ?
        comparableGrid.filter(row => Math.max(row.maxGridW, row.maxLoadW) > row.tierW).length / comparableGrid.length : null;
    const malformed = [invalidPerf && 'perf', invalidGrid && 'grid summary',
        (automations.malformed || duplicateAutomations) && 'automations'].filter(Boolean);
    const flagChecks = polls.map(row => row.checks.find(check => check.id === 'flags')?.level);
    const failures = flagChecks.filter(level => level === 'FAIL').length;
    const flagCheckFailures = failures || (polls.length && flagChecks.every(level => level === 'PASS') ? 0 : null);
    coverage.quickPolls = { valid: sampled(polls, start, end, 20 * MIN) && revisionPollEvidenceValid &&
        duplicateCount === 0 && missingIntervals === 0,
        missingIntervals, duplicates: duplicateCount };
    return { start, end, sha: deploy.sha, d: deploy.d, i: deploy.i, sampleTimes: perf.map(row => row.at), metrics, coverage, malformed,
        revisionPollCount: polls.length, revisionPollEvidenceValid, duplicateQuickPollCount: coverage.quickPolls.duplicates,
        missingQuickIntervals: missingIntervals, flagCheckFailures,
        callsPerSecond: coverage.node01SyncMsPerSecond.valid && nodeCalls > 0 ? nodeCalls / (nodeMs / 1000) : null, overTierFraction };
}

function stampedBaseline(window, end) {
    return !!window && /^[a-f0-9]{40}$/.test(window.sha || '') &&
        /^d#\d+$/.test(window.d || '') && /^i#\d+$/.test(window.i || '') &&
        window.sha === window.applied?.sha && window.sha === window.deployment?.sha &&
        window.d === window.applied?.d && window.d === window.deployment?.d &&
        window.i === window.applied?.i && window.i === window.deployment?.i &&
        schema.count(window.deployment?.id) && window.deployment.id > 0 &&
        schema.dated(window.deployment?.at, window.start) && schema.dated(window.start, window.end) &&
        schema.dated(window.end, end);
}

function encodeFlagEvidence(window) {
    return Number.isSafeInteger(window?.revisionPollCount) && window.revisionPollCount > 0 &&
        window.revisionPollEvidenceValid === true && window.flagCheckFailures === 0 &&
        window.coverage?.quickPolls?.valid === true && window.missingQuickIntervals === 0 &&
        window.duplicateQuickPollCount === 0;
}

function makeLedger({ files, report, quick, registry, baselines, evidence, end }) {
    const start = end - DAY;
    const uniqueQuick = deduplicateQuick(quick);
    const quickRows = uniqueQuick.rows;
    const confirmed = report.checks.find(check => check.id === 'revision')?.level === 'PASS';
    const journalHealthy = report.checks.find(check => check.id === 'flags')?.level === 'PASS';
    const deploy = report.deploy;
    const stamped = schema.dated(deploy?.at, report.at);
    const windowValid = confirmed && stamped && start >= deploy.at;
    const window = windowValid ? observe(files, quick, start, end, deploy, evidence.missing) : null;
    const feedbackStart = Math.max(start, stamped ? deploy.at : start);
    const feedbackFailures = records(files, /^automations\//, 't').rows.filter(row =>
        row.at >= feedbackStart && row.at <= report.at && row.rule === 'grid_feedback').length;
    const failureEvidence = feedbackFailures ? { metrics: { setpointFeedbackFailures: feedbackFailures } } : null;
    const polls = windowValid ? quickRows.filter(row => valid(row?.at) && row.at >= start && row.at <= end) : [];
    const diagnosticPolls = quickRows.filter(row => valid(row?.at) && row.at >= feedbackStart && row.at <= end);
    const setpointPolls = diagnosticPolls.flatMap(row => {
        const check = row.checks.find(item => item.id === 'setpoint');
        if (!check) return [];
        const reason = SETPOINT_REASONS.has(check.reason) ? check.reason :
            check.reason === null && check.level === 'PASS' ? null : 'unknown';
        return [{ at: row.at, level: check.level, reason }];
    });
    const setpointWarningsByReason = Object.fromEntries([...setpointPolls.reduce((counts, poll) => {
        if (poll.level === 'WARN') counts.set(poll.reason, (counts.get(poll.reason) ?? 0) + 1);
        return counts;
    }, new Map())].sort(([a], [b]) => a.localeCompare(b)));
    const evidenceError = window?.malformed.length ? `Malformed archived evidence: ${window.malformed.join(', ')}` : null;
    const flagRows = Object.values(registry).map(flag => {
        const state = journalHealthy && confirmed ? report.flags[flag.id] : null;
        const history = state ? files['feature-flags.jsonl'].toString('utf8').split('\n').filter(Boolean)
            .map(line => JSON.parse(line)).filter(entry => entry.id === flag.id) : [];
        const atStart = history.filter(entry => (entry.changedAt ?? entry.deployedAt) <= start).at(-1);
        const changes = history.filter(entry => (entry.changedAt ?? entry.deployedAt) > start &&
            (entry.changedAt ?? entry.deployedAt) <= end);
        const cohort = !changes.length && typeof atStart?.enabled === 'boolean' ? atStart.enabled ? 'ON' : 'OFF' : null;
        const consistent = !!cohort && window?.coverage.quickPolls.valid === true &&
            sampled(polls, start, end, 20 * MIN) && polls.every(row =>
            row.applied?.sha === deploy.sha && row.applied?.d === deploy.d && row.applied?.i === deploy.i &&
            row.checks.find(check => check.id === 'revision')?.level === 'PASS' &&
            row.checks.find(check => check.id === 'flags')?.level === 'PASS' &&
            row.flags?.[flag.id]?.enabled === (cohort === 'ON'));
        const flagWindow = window && { ...window, cohort,
            metrics: { ...window.metrics, flagStateEvidence: 0 },
            coverage: { ...window.coverage, flagStateEvidence: { valid: consistent, cohort } } };
        // Keep independently observed feedback failures even when the flag cohort is unverified.
        const candidate = flagWindow ? { ...flagWindow, sampleTimes: cohort === 'ON' && consistent ? flagWindow.sampleTimes : [],
            metrics: { ...flagWindow.metrics, setpointFeedbackFailures:
                Math.max(flagWindow.metrics.setpointFeedbackFailures, feedbackFailures) } } : failureEvidence;
        const baseline = baselines[flag.id];
        const sameRevision = stampedBaseline(baseline, end) && baseline.sha === deploy?.sha && baseline.cohort === 'OFF';
        const baselineFlags = sameRevision && baseline.coverage?.flagStateEvidence?.valid === true &&
            baseline.coverage.flagStateEvidence.cohort === 'OFF' && baseline.coverage?.quickPolls?.valid === true &&
            baseline.missingQuickIntervals === 0 && baseline.duplicateQuickPollCount === 0;
        const match = sameRevision ? { ...baseline, sampleTimes: baselineFlags ? baseline.sampleTimes : [], coverage: { ...baseline.coverage,
            flagStateEvidence: { valid: baselineFlags } } } : null;
        const contract = flag.acceptance;
        const thresholds = contract ? [...contract.checks,
            { metric: 'flagStateEvidence', source: ['quick', 'flags'], maxValue: 0 }] : [];
        const evaluation = evaluateChecks(thresholds, candidate, match, contract?.windowMs);
        const atApply = history.filter(entry => (entry.changedAt ?? entry.deployedAt) <= deploy?.at).at(-1);
        const initial = atApply ?? history[0];
        const deployedOff = atApply ? !atApply.enabled : initial?.enabled === false &&
            initial.deployedAt - deploy.at <= 10 * MIN ? true : null;
        const lastChange = history.filter(entry => entry.changedAt !== undefined).at(-1);
        const lastDisable = history.filter(entry => entry.changedAt !== undefined && !entry.enabled).at(-1);
        return { id: flag.id, merged: confirmed && !!state, deployedOff,
        enabled: state?.enabled ?? null, cohort,
        window: flagWindow, checks: evaluation, thresholds,
        reason: evidenceError ?? (!windowValid ? 'No confirmed full post-apply window' :
            cohort !== 'ON' ? 'OFF or mixed-state window is not evidence for the new path' :
                !match ? evidence.baselinesUnavailable?.[flag.id] ?? 'No same-revision OFF baseline' :
                    !consistent || !baselineFlags ? 'Flag poll evidence missing or inconsistent' : null),
        changedAt: state?.changedAt ?? null, changedBy: state?.changedBy ?? null,
        decision: lastChange ? { enabled: lastChange.enabled, at: lastChange.changedAt,
            actor: lastChange.changedBy, reason: lastChange.reason } : null,
        lastDisable: lastDisable ? { at: lastDisable.changedAt, actor: lastDisable.changedBy,
            reason: lastDisable.reason } : null,
        recommendation: evaluation.status === 'PASS' ? 'Review evidence before keeping the trial enabled' :
            state?.enabled ? 'Do not promote the trial; review whether to roll back' : 'Keep OFF',
        evidence: { ...evidence, baseline: match?.evidence ?? null } };
    });
    const encode = baselines['PERF-GRIDLIVE-ENCODE'];
    const candidate = /^d#\d+$/.test(deploy?.d) && Number(deploy.d.slice(2)) >= 313 && encodeFlagEvidence(window) ? window : null;
    const base = stampedBaseline(encode, end) && encode.d === 'd#312' && encode.sha !== deploy?.sha &&
        encodeFlagEvidence(encode) ? encode : null;
    const supersededFeedbackCount = setpointPolls.filter(poll => poll.reason === 'superseded').length;
    return { deploy, applied: report.applied, observation: { start, end }, feedbackFailures, supersededFeedbackCount,
        duplicateQuickPollCount: uniqueQuick.duplicateTimes.filter(at => valid(at) && at >= start && at <= end).length,
        missingQuickIntervals: missingQuickIntervals(polls, start, end),
        setpointPolls, setpointWarningsByReason, flagRows, gridLiveEncode: {
        id: 'PERF-GRIDLIVE-ENCODE', window, evidence: { ...evidence, baseline: base?.evidence ?? null }, thresholds: gridLiveChecks,
        checks: evaluateChecks(gridLiveChecks, candidate ?? (window && { ...window, sampleTimes: [] }), base),
        reason: evidenceError ?? (!candidate || !base ?
            evidence.baselinesUnavailable?.['PERF-GRIDLIVE-ENCODE'] ?? 'No comparable stamped windows with verified flag polls' : null)
    } };
}

module.exports = { observe, makeLedger, rssEvidence, matchingPolls, missingQuickIntervals };
