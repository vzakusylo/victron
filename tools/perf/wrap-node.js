'use strict';

const { Script } = require('node:vm');

const perfLib = { var: '__perfProcess', module: 'process' };
const stallSources = new Set(['Battery + Grid Controller', 'Heat pump automations', 'Grid bookkeeping', 'SolaX inverter']);

function hasTopLevelAwait(code) {
    try {
        new Script(`(function (msg) {\n${code}\n})`);
        return false;
    } catch (error) {
        // A handler can require async scope only if the same body parses as an async function.
        if (!(error instanceof SyntaxError)) throw error;
        new Script(`(async function (msg) {\n${code}\n})`);
        return true;
    }
}

function beginTrace(proc, name, candidate, now) {
    const clock = proc.hrtime.bigint;
    let parent, start, epoch;
    const first = clock();
    function currentEpoch(at) {
        const state = proc.perfNodes;
        if (state?.version === 2 && at - state.since < 86400000) return state;
        return proc.perfNodes = { version: 2, since: at, nodes: Object.create(null),
            storage: state?.storage, __mem: state?.__mem, sizes: state?.sizes, sampledAt: state?.sampledAt };
    }
    function entry(state) {
        let row = state.nodes[name];
        if (!row && Object.keys(state.nodes).length < 100) {
            row = state.nodes[name] = { calls: 0, totalMs: 0, maxMs: 0, lastMs: 0, since: state.since, syncMs: 0 };
        }
        return row;
    }
    function flush(end) {
        const duration = end - start;
        if (proc.perfNodes === epoch) {
            const row = entry(epoch);
            if (row) row.syncMs += Number(duration) / 1e6;
            if (duration >= (candidate ? 50000000n : 1000000000n)) {
                const candidates = proc.perfStallCandidates ??= [];
                candidates.push({ name, start, end });
                if (candidates.length > 50) candidates.shift();
            }
        }
    }
    function enter(at) {
        parent = proc.perfActiveTrace;
        if (parent) parent.flush(at);
        epoch = currentEpoch(now());
        start = at;
        proc.perfActiveTrace = trace;
    }
    function leave(at) {
        flush(at);
        proc.perfActiveTrace = parent;
        if (parent) parent.continueAt(at);
        parent = undefined;
    }
    const trace = {
        flush,
        continueAt(at) { epoch = currentEpoch(now()); start = at; },
        pause() { if (proc.perfActiveTrace === trace) leave(clock()); },
        resume() { if (proc.perfActiveTrace !== trace) enter(clock()); },
        finish() {
            const end = clock();
            if (proc.perfActiveTrace === trace) leave(end);
            if (proc.perfNodes !== callEpoch) return;
            const row = entry(callEpoch);
            if (!row) return;
            const elapsed = Number(end - first) / 1e6;
            row.calls++;
            row.totalMs += elapsed;
            row.maxMs = Math.max(row.maxMs, elapsed);
            row.lastMs = elapsed;
        }
    };
    enter(first);
    const callEpoch = epoch;
    return trace;
}

function wrapNode(code, name) {
    // Native await is left in place. Async handlers mark waits locally with pause/resume.
    const trace = hasTopLevelAwait(code) ? '__perfAsyncTrace' : '__perfTrace';
    return `const ${trace} = env.get('PERF_NODES_ENABLED') === 'false' ? null :
    (${beginTrace})(__perfProcess, ${JSON.stringify(name)}, ${stallSources.has(name)}, () => Date.now());
try {
${code}
} finally {
    ${trace}?.finish();
}`;
}

module.exports = { wrapNode, hasTopLevelAwait, perfLib };
