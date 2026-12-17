'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyze } = require('../tools/gx/memory-components');
const { observe, rssEvidence } = require('../tools/gx/verify-ledger');
const { MIB, snapshot, hourSamples } = require('./fixtures/memory-components');

const durationSamples = durationMinutes => Array.from({ length: durationMinutes / 10 + 1 }, (_, i) =>
    snapshot(i * 10, { rss: 100 + i, counter: i }));
const observeRss = rows => {
    const result = observe({ 'perf-synthetic.jsonl': Buffer.from(rows.map(row => JSON.stringify(row)).join('\n')) },
        [], rows[0].at, rows.at(-1).at, { sha: 'a'.repeat(40), d: 'd#330', i: 'i#188' });
    return { valid: result.coverage.sustainedRssGrowthBytes.valid,
        growthBytes: result.metrics.sustainedRssGrowthBytes ?? null };
};

test('separates process restarts even when the PID is reused', () => {
    const rows = [...hourSamples(), ...hourSamples({ since: 60 * 60000 }).map(row => ({ ...row, at: row.at + 130 * 60000 }))];
    const result = analyze(rows, { warmupMinutes: 0 });
    assert.equal(result.segmentCount, 2);
    assert.deepEqual(result.segments.map(segment => segment.startReason), ['process-start', 'process-change']);
});

test('splits a process epoch when cumulative counters reset', () => {
    const rows = [...hourSamples({ count: 7 }), ...hourSamples({ count: 7, counter: 0 }).map(row => ({ ...row, at: row.at + 70 * 60000 }))];
    const result = analyze(rows, { warmupMinutes: 0 });
    assert.equal(result.segmentCount, 2);
    assert.equal(result.segments[1].startReason, 'counter-reset');
});

test('a counter reset across a sampling gap restarts the nonzero warm-up', () => {
    const beforeGap = hourSamples({ count: 3 });
    const afterGap = hourSamples({ count: 10, counter: 0 }).map(row => ({ ...row, at: row.at + 120 * 60000 }));
    const result = analyze([...beforeGap, ...afterGap], { warmupMinutes: 60 }).segments[1];
    assert.equal(result.startReason, 'counter-reset');
    assert.equal(result.warmupDroppedCount, 6);
    assert.equal(result.analysis.count, 4);
    assert.equal(result.analysis.startUtc, new Date(180 * 60000).toISOString());
});

test('treats gaps longer than the configured maximum as separate segments', () => {
    const rows = [...hourSamples({ count: 4 }), ...hourSamples({ count: 4, counter: 60 }).map(row => ({ ...row, at: row.at + 60 * 60000 }))];
    const result = analyze(rows, { warmupMinutes: 0, maxGapMinutes: 20 });
    assert.equal(result.segmentCount, 2);
    assert.equal(result.segments[1].startReason, 'sampling-gap');
});

test('excludes process warm-up samples from quarter statistics and trends', () => {
    const rows = Array.from({ length: 13 }, (_, i) => snapshot(i * 10,
        { rss: i === 0 ? 10000 : 100 + i, counter: i }));
    const result = analyze(rows, { warmupMinutes: 20 }).segments[0];
    assert.equal(result.warmupDroppedCount, 2);
    assert.equal(result.analysis.startUtc, new Date(20 * 60000).toISOString());
    assert.equal(result.analysis.components.rss.firstQuarterMedianMiB, 103);
});

test('filters a requested time window without restarting the process warm-up clock', () => {
    const result = analyze(hourSamples(), {
        warmupMinutes: 60, fromUtc: '1970-01-01T00:20:00.000Z', toUtc: '1970-01-01T01:20:00.000Z'
    }).segments[0];
    assert.equal(result.observed.count, 7);
    assert.equal(result.warmupDroppedCount, 4);
    assert.equal(result.analysis.startUtc, '1970-01-01T01:00:00.000Z');
});

test('peak-only RSS values are unavailable for component attribution', () => {
    const rows = hourSamples().map(row => {
        const memoryUsage = { ...row.memoryUsage };
        delete memoryUsage.rss;
        return { ...row, memoryUsage, maxRSSKiB: 1024 * 1024 };
    });
    const result = analyze(rows, { warmupMinutes: 0 }).segments[0].analysis;
    assert.equal(result.components.rss.count, 0);
    assert.ok(result.quarters.every(quarter => quarter.components.rss.medianMiB === null));
    assert.equal(result.components.nativeOther.count, 0);
    assert.equal(result.rssQuarterRiseMiB, null);
});

test('matches verifier quarter bounds, lower-even medians and selected-quarter attribution', () => {
    const rss = [100, 102, 104, 106, 110, 112, 114, 116, 120, 122, 124, 126, 128];
    const rows = rss.map((value, i) => snapshot(i * 10, {
        rss: value, heapTotal: 60 + i, heapUsed: 20 + i,
        external: i < 6 ? 10 : i < 9 ? 20 : i === 9 ? 20 : 5,
        arrayBuffers: i < 6 ? 5 : i < 9 ? 8 : i === 9 ? 8 : 2,
        counter: i
    }));
    const result = analyze(rows, { warmupMinutes: 0 }).segments[0].analysis;
    const verifier = rssEvidence(rows, rows[0].at, rows.at(-1).at);
    assert.equal(verifier.valid, true);
    assert.equal(result.quarters[0].components.rss.count, 4);
    assert.equal(result.quarters[2].components.rss.count, 4);
    assert.equal(result.selectedRssQuarter, 3);
    assert.equal(result.rssQuarterRiseMiB, verifier.growth / MIB);
    assert.equal(result.rssQuarterRiseMiB, 14);
    assert.equal(result.components.heapUsed.selectedQuarterRiseMiB, 6);
    assert.equal(result.components.heapUsed.shareOfRssRisePct, 600 / 14);
    assert.equal(result.components.external.selectedQuarterMedianMiB, 20);
});

test('returns null RSS growth and shares below the verifier 60-minute minimum', () => {
    const rows = durationSamples(50);
    const result = analyze(rows, { warmupMinutes: 0 }).segments[0].analysis;
    const observed = observeRss(rows);
    assert.equal(observed.valid, false);
    assert.equal(observed.growthBytes, null);
    assert.equal(result.selectedRssQuarter, null);
    assert.equal(result.rssQuarterRiseMiB, null);
    assert.ok(Object.values(result.components).every(component => component.shareOfRssRisePct === null));
});

test('reports RSS growth at the verifier 60-minute minimum', () => {
    const rows = durationSamples(60);
    const result = analyze(rows, { warmupMinutes: 0 }).segments[0].analysis;
    const observed = observeRss(rows);
    assert.equal(observed.valid, true);
    assert.equal(observed.growthBytes, 3 * MIB);
    assert.equal(result.selectedRssQuarter, 3);
    assert.equal(result.rssQuarterRiseMiB, observed.growthBytes / MIB);
    assert.equal(result.components.rss.shareOfRssRisePct, 100);
});

test('splits and reports no cross-restart growth inside one window like the verifier', () => {
    const beforeRestart = durationSamples(40);
    const afterRestart = durationSamples(40).map(row => ({
        ...row, since: 50 * 60000, at: row.at + 50 * 60000
    }));
    const rows = [...beforeRestart, ...afterRestart];
    const result = analyze(rows, { warmupMinutes: 0 });
    const observed = observeRss(rows);
    assert.equal(result.segmentCount, 2);
    assert.ok(result.segments.every(segment => segment.analysis.rssQuarterRiseMiB === null));
    assert.equal(observed.valid, false);
    assert.equal(observed.growthBytes, null);
});

test('reports quarter minima, slopes, and component shares of the RSS rise', () => {
    const rows = Array.from({ length: 25 }, (_, i) => {
        const hours = i / 6;
        return snapshot(i * 10, {
            rss: 100 + 4 * hours,
            heapTotal: 40 + 2 * hours,
            heapUsed: 20 + hours,
            external: 20 + hours,
            arrayBuffers: 10 + 0.5 * hours,
            counter: i
        });
    });
    const result = analyze(rows, { warmupMinutes: 0 }).segments[0].analysis;
    assert.equal(result.quarters.length, 4);
    assert.equal(result.quarters[0].components.rss.minMiB, 100);
    assert.ok(Math.abs(result.components.rss.slopeMiBPerHour - 4) < 1e-10);
    assert.ok(Math.abs(result.components.heapTotal.shareOfRssRisePct - 50) < 1e-10);
    assert.ok(Math.abs(result.components.heapUsed.shareOfRssRisePct - 25) < 1e-10);
    assert.ok(Math.abs(result.components.external.shareOfRssRisePct - 25) < 1e-10);
    assert.ok(Math.abs(result.components.arrayBuffers.shareOfRssRisePct - 12.5) < 1e-10);
    assert.ok(Math.abs(result.components.nativeOther.shareOfRssRisePct - 25) < 1e-10);
});
