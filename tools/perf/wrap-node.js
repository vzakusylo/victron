'use strict';

const perfLib = { var: '__perfProcess', module: 'process' };
const perfAsyncLib = { var: '__perfV8', module: 'v8' };
const stallSources = new Set(['Battery + Grid Controller', 'Heat pump automations', 'Grid bookkeeping', 'SolaX inverter']);

function needsAsyncPerf(code) {
    return /\bawait\b/.test(code);
}

function recordSegment(proc, name, start, end) {
    const candidates = proc.perfStallCandidates ??= [];
    candidates.push({ name, start, end });
    if (candidates.length > 50) candidates.shift();
}

function recordCall(proc, name, now, elapsed, sync) {
    const state = proc.perfNodes?.version === 2 ? proc.perfNodes
        : (proc.perfNodes = { version: 2, since: now, nodes: Object.create(null) });
    if (now - state.since >= 86400000) {
        state.since = now;
        state.nodes = Object.create(null);
    }
    let entry = state.nodes[name];
    if (!entry && Object.keys(state.nodes).length < 100) {
        entry = state.nodes[name] = { calls: 0, totalMs: 0, maxMs: 0, lastMs: 0, since: state.since, syncMs: 0 };
    }
    if (entry) {
        entry.calls++;
        entry.totalMs += elapsed;
        entry.maxMs = Math.max(entry.maxMs, elapsed);
        entry.lastMs = elapsed;
        entry.syncMs += sync;
    }
}

function makeAsyncTracker(proc, hooks, recordSegment) {
    const owners = new WeakMap();
    const running = new WeakMap();
    const clock = proc.hrtime.bigint;
    let active, stop, pending = 0;
    const enter = (call, start) => {
        const slice = { call, start, previous: active };
        active = slice;
        return slice;
    };
    function finish(call) {
        const complete = call.complete;
        call.complete = null;
        call.root = null;
        if (--pending === 0) {
            stop();
            stop = null;
        }
        complete(Number(call.end - call.start) / 1e6, Number(call.sync) / 1e6);
    }
    function leave(slice) {
        const { call, start } = slice;
        const end = call.end ?? clock();
        active = slice.previous;
        const duration = end - start;
        call.sync += duration;
        if (duration >= (call.candidate ? 50000000n : 1000000000n)) recordSegment(proc, call.name, start, end);
        if (call.end !== null && active?.call !== call) finish(call);
    }
    // Promise hooks measure owned reactions, not timer/socket callbacks or unrelated JS.
    // Weak ownership lets detached promises disappear and stops counting them at root settlement.
    const callbacks = {
        init(promise) {
            const call = active?.call;
            if (!call || call.end !== null) return;
            if (!call.root) call.root = promise;
            owners.set(promise, call);
        },
        before(promise) {
            const call = owners.get(promise);
            if (call && call.end === null) running.set(promise, enter(call, clock()));
        },
        after(promise) {
            const slice = running.get(promise);
            if (slice) {
                running.delete(promise);
                leave(slice);
            }
        },
        settled(promise) {
            const call = owners.get(promise);
            if (!call || promise !== call.root) return;
            call.end = clock();
            if (active?.call !== call) finish(call);
        }
    };
    return (run, name, candidate, complete) => {
        if (pending++ === 0) stop = hooks.createHook(callbacks);
        const start = clock();
        const call = { name, candidate, complete, start, end: null, sync: 0n, root: null };
        const slice = enter(call, start);
        try {
            return run();
        } finally {
            leave(slice);
        }
    };
}

function wrapNode(code, name, asyncPerf = needsAsyncPerf(code)) {
    const label = JSON.stringify(name);
    const candidate = stallSources.has(name);
    if (asyncPerf) {
        return `const __perfRun = async () => {
${code}
};
if (env.get('PERF_NODES_ENABLED') === 'false') return __perfRun();
const __perfTrack = __perfProcess.perfAsyncTracker ??=
    (${makeAsyncTracker})(__perfProcess, __perfV8.promiseHooks, ${recordSegment});
return __perfTrack(__perfRun, ${label}, ${candidate}, (elapsed, sync) =>
    (${recordCall})(__perfProcess, ${label}, Date.now(), elapsed, sync));`;
    }
    return `const __perfStart = env.get('PERF_NODES_ENABLED') === 'false' ? null : __perfProcess.hrtime.bigint();
try {
${code}
} finally {
    if (__perfStart !== null) {
        const __perfEnd = __perfProcess.hrtime.bigint();
        const ms = Number(__perfEnd - __perfStart) / 1e6;
        if (ms >= ${candidate ? 50 : 1000}) (${recordSegment})(__perfProcess, ${label}, __perfStart, __perfEnd);
        (${recordCall})(__perfProcess, ${label}, Date.now(), ms, ms);
    }
}`;
}

module.exports = { wrapNode, needsAsyncPerf, perfLib, perfAsyncLib };
