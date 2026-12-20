'use strict';

// node tools/perf/bench-grid-replay.js [--attribute] [fixed|mixed]   (JSON lines, five runs per workload)
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { loadNode } = require('../../tests/harness');

const name = 'Battery + Grid Controller';
const source = require('../../flows.json').find(n => n.type === 'function' && n.name === name).func;
const starts = {
    fixed: Date.parse('2026-12-04T18:35:00+01:00'),
    mixed: Date.parse('2026-12-04T18:45:00+01:00')
};
const seconds = 600;
// Normal DVCC, ESS, AC input and the two urgent DVCC/ESS outputs.
const commandPorts = [[0, 0], [1, 1], [2, 2], [10, 0], [11, 1]];
const stateKeys = ['activeWindow', 'gridSetpoint', 'gridCurrentLimitA', 'forceChargeLimiterActive',
    'boostActive', 'voltageLimitActive', 'exportGuard', 'gridControlHourKey'];

function replay(workload, timing = false, windowOptimization = false) {
    assert.ok(Object.hasOwn(starts, workload), 'Expected fixed or mixed');
    const start = starts[workload];
    const mixed = workload === 'mixed';
    const proc = { hrtime: process.hrtime };
    const node = loadNode(name, source, undefined, { __perfProcess: proc, gridPerfHooks: { performance } });
    node.global.set('featureFlags', {
        'grid-stage-timing': { enabled: timing },
        'perf-grid-hour-window': { enabled: windowOptimization }
    });
    const inputs = {};
    const device = [];
    const hash = createHash('sha256');
    let previous, commands = 0, transitions = 0, staleSeconds = 0, overTierSeconds = 0;

    function send(ms, topic, payload) {
        const call = node.run({ topic, payload }, { now: start + ms });
        assert.deepEqual(call.warnings, []);
        // The synchronous harness has no D-Bus. For the mixed case only, echo the last
        // actual write to each channel when a read is requested, including during warm-up.
        // All fixture work runs outside the instrumented handler.
        const measured = ms >= seconds * 1000;
        for (const [port, channel] of commandPorts) {
            const write = call.result?.[port];
            if (write == null) continue;
            device[channel] = write.payload;
            if (!measured) continue;
            hash.update(JSON.stringify([ms, topic, port, write]));
            commands++;
        }
        const feedback = node.context.get('gridWriteFeedback') ?? [];
        if (mixed) feedback.forEach((channel, i) => {
            if (channel.phase === 'reading' && !channel.reading) {
                assert.ok(Number.isFinite(device[i]), 'read requested without a prior write');
                channel.reading = { value: device[i] };
            }
        });
        if (!measured) return;
        inputs[topic] = (inputs[topic] || 0) + 1;
        const flags = node.context.get('gridBudgetPlan')?.flags ?? [];
        const plan = node.context.get('gridBudgetPlan');
        const state = JSON.stringify([...stateKeys.map(key => node.context.get(key)), flags,
            feedback.map(c => c.phase), plan?.load, plan?.grid]);
        if (state !== previous) {
            hash.update(JSON.stringify([ms, topic, state]));
            if (previous !== undefined) transitions++;
            previous = state;
        }
        if (topic === 'grid-live-second') {
            if (flags.includes('STALE')) staleSeconds++;
            if (node.context.get('gridLiveSeconds').current.rows.at(-1)[8]) overTierSeconds++;
        }
    }

    send(0, 'battery-voltage', 53);
    send(0, 'battery-consumed-ah', -105);
    const warmupMs = seconds * 1000;
    for (let ms = 0; ms < 2 * warmupMs; ms += 250) {
        // Preserve warmed controller state but start a new instrumentation epoch.
        if (ms === warmupMs) proc.perfNodes = undefined;
        const elapsed = (ms - warmupMs) / 1000;
        const step = mixed && ((elapsed >= 90 && elapsed < 150) || (elapsed >= 270 && elapsed < 330));
        const gap = mixed && elapsed >= 180 && elapsed < 200;
        if (mixed && ms > 0 && ms % 10000 === 0) {
            send(ms, 'battery-voltage', 53);
            send(ms, 'battery-consumed-ah', -105);
        }
        if (!gap && (!mixed || step || ms % 1000 === 0)) send(ms, 'grid-power', step ? 6700 : 4600);
        if (ms % 1000 === 0) {
            send(ms, 'ac-load-power', step ? 6200 : 3600);
            send(ms, 'grid-live-second');
        }
        if (ms % 2000 === 0) send(ms, 'grid-control-tick');
    }

    const { calls, syncMs } = proc.perfNodes.nodes[name];
    const blocks = { gridLiveHourClose: { calls: 0, syncMs: 0 }, ...proc.perfNodes.gridBlocks };
    // gridOutputStage already excludes advanceGridTracking in the built node.
    const residualMs = syncMs - Object.values(blocks).reduce((sum, b) => sum + b.syncMs, 0);
    for (const block of Object.values(blocks)) block.syncMsPerSecond = block.syncMs / seconds;
    return { workload, seconds, inputs, calls, commands, transitions, trace: hash.digest('hex'),
        staleSeconds, overTierSeconds, syncMs, syncMsPerSecond: syncMs / seconds,
        planGridHourSyncMsPerCall: blocks.planGridHour.syncMs / blocks.planGridHour.calls,
        blocks, residualMs, residualMsPerSecond: residualMs / seconds };
}

function verifyRun(report) {
    assert.equal(report.calls, Object.values(report.inputs).reduce((a, b) => a + b, 0));
    assert.equal(report.inputs['grid-control-tick'], 300);
    assert.equal(report.blocks.gridLiveHourClose.calls, report.workload === 'mixed' ? 1 : 0, 'hour close count');
    if (report.workload === 'fixed') assert.equal(report.calls, 3900);
    else {
        assert.ok(report.commands > 0, 'no commands during measurement');
        assert.equal(report.overTierSeconds, 120, 'missing over-tier samples');
        assert.ok(report.staleSeconds > 0 && report.staleSeconds < 20, 'missing stale interval or recovery');
    }
}

function benchmark(workload, runs = 5) {
    const reports = [];
    for (let i = 0; i < runs; i++) {
        const report = replay(workload);
        verifyRun(report);
        if (i) assert.equal(report.trace, reports[0].trace, 'command or state trace changed');
        reports.push(report);
    }
    return reports;
}

function attribution(workload, runs = 5) {
    const reports = [];
    for (let i = 0; i < runs; i++) {
        const pair = i % 2 ? [true, false] : [false, true];
        const results = pair.map(enabled => replay(workload, enabled));
        const [baseline, report] = i % 2 ? results.reverse() : results;
        verifyRun(baseline);
        verifyRun(report);
        assert.equal(report.trace, baseline.trace, 'stage timing changed the command or state trace');
        if (i) assert.equal(report.trace, reports[0].trace);
        const blocks = report.blocks;
        assert.equal(blocks.gridAdmission.calls + blocks.gridEarlyReturn.calls, report.calls);
        assert.equal(blocks.gridAdmission.calls, blocks.gridDecisionStage.calls + blocks.gridSecondStage.calls);
        assert.ok(report.residualMs >= 0, 'overlapping stage timers');
        report.ranking = Object.keys(blocks).sort((a, b) => blocks[b].syncMs - blocks[a].syncMs);
        report.baselineMsPerSecond = baseline.syncMsPerSecond;
        report.overheadMsPerSecond = report.syncMsPerSecond - baseline.syncMsPerSecond;
        reports.push(report);
    }
    return reports;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function compareWindowOptimization(workload, runs = 5) {
    const pairs = [];
    for (let i = 0; i < runs; i++) {
        const enabledFirst = i % 2 === 1;
        const reports = (enabledFirst ? [true, false] : [false, true])
            .map(enabled => replay(workload, false, enabled));
        const off = reports[enabledFirst ? 1 : 0];
        const on = reports[enabledFirst ? 0 : 1];
        verifyRun(off);
        verifyRun(on);
        assert.equal(on.trace, off.trace, 'ON command, decision or retained-sample trace differs from OFF/master');
        pairs.push({ trace: off.trace, offMsPerCall: off.planGridHourSyncMsPerCall,
            onMsPerCall: on.planGridHourSyncMsPerCall,
            pairedDeltaMsPerCall: on.planGridHourSyncMsPerCall - off.planGridHourSyncMsPerCall });
    }
    const deltas = pairs.map(pair => pair.pairedDeltaMsPerCall);
    const medianDeltaMsPerCall = median(deltas);
    return { workload, warmupSeconds: seconds, trace: pairs[0].trace, pairs,
        medianOffMsPerCall: median(pairs.map(pair => pair.offMsPerCall)),
        medianOnMsPerCall: median(pairs.map(pair => pair.onMsPerCall)), medianDeltaMsPerCall,
        madDeltaMsPerCall: median(deltas.map(delta => Math.abs(delta - medianDeltaMsPerCall))),
        minDeltaMsPerCall: Math.min(...deltas), maxDeltaMsPerCall: Math.max(...deltas) };
}

if (require.main === module) {
    process.env.TZ = 'Europe/Oslo';
    const args = process.argv.slice(2);
    if (args[0] === '--window-compare') {
        args.shift();
        for (const workload of args.length ? args : Object.keys(starts)) {
            console.log(JSON.stringify(compareWindowOptimization(workload)));
        }
        process.exit(0);
    }
    const run = args[0] === '--attribute' ? attribution : benchmark;
    if (run === attribution) args.shift();
    for (const workload of args.length ? args : Object.keys(starts)) {
        run(workload).forEach((report, i) => console.log(JSON.stringify({ run: i + 1, ...report })));
    }
}

module.exports = { replay, verifyRun, benchmark, attribution, compareWindowOptimization };
