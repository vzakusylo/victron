'use strict';

const { hasTopLevelAwait, instrumentAsync } = require('./instrument-async');

const perfLib = { var: '__perfProcess', module: 'process' };
const stallSources = new Set(['Battery + Grid Controller', 'Heat pump automations', 'Grid bookkeeping', 'SolaX inverter']);

function beginTrace(proc, name, candidate, now, async) {
    const clock = proc.hrtime.bigint;
    const first = clock();
    let finished = false;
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
    function frame() {
        let parent, start, epoch;
        const trace = {
            owner: entry,
            flush(end) {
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
            },
            continueAt(at) { epoch = currentEpoch(now()); start = at; },
            resume(at) {
                if (finished || proc.perfActiveTrace === trace) return;
                at ??= clock();
                parent = proc.perfActiveTrace;
                if (parent) parent.flush(at);
                trace.continueAt(at);
                proc.perfActiveTrace = trace;
            },
            pause(at) {
                if (proc.perfActiveTrace !== trace) return;
                at ??= clock();
                trace.flush(at);
                proc.perfActiveTrace = parent;
                if (parent) parent.continueAt(at);
                parent = undefined;
            }
        };
        return trace;
    }
    const trace = frame();
    trace.resume(first);
    const callEpoch = proc.perfNodes;
    if (async) trace.fork = () => {
        if (proc.perfActiveTrace?.owner !== entry) return null;
        const child = frame();
        child.resume();
        return child;
    };
    trace.finish = () => {
        const end = clock();
        trace.pause(end);
        finished = true;
        if (proc.perfNodes !== callEpoch) return;
        const row = entry(callEpoch);
        if (!row) return;
        const elapsed = Number(end - first) / 1e6;
        row.calls++;
        row.totalMs += elapsed;
        row.maxMs = Math.max(row.maxMs, elapsed);
        row.lastMs = elapsed;
    };
    return trace;
}

function wrapNode(code, name) {
    const transformed = instrumentAsync(code);
    const begin = `(${beginTrace})(__perfProcess, ${JSON.stringify(name)}, ${stallSources.has(name)}, () => Date.now(), ${transformed !== null})`;
    if (transformed !== null) {
        return `if (env.get('PERF_NODES_ENABLED') === 'false') {
${code}
} else {
    const __perfTrace = ${begin};
    const __perfPauseValue = (frame, value) => { frame?.pause(); return value; };
    const __perfResumeValue = (frame, value) => { frame?.resume(); return value; };
    try {
${transformed}
    } finally { __perfTrace.finish(); }
}`;
    }
    return `const __perfTrace = env.get('PERF_NODES_ENABLED') === 'false' ? null : ${begin};
try {
${code}
} finally {
    __perfTrace?.finish();
}`;
}

module.exports = { wrapNode, hasTopLevelAwait, perfLib };
