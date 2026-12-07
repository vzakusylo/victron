'use strict';

const perfLib = { var: '__perfProcess', module: 'process' };
const stallSources = new Set(['Battery + Grid Controller', 'Heat pump automations', 'Grid bookkeeping']);

function wrapNode(code, name) {
    const clock = stallSources.has(name)
        ? `const __perfEnd = __perfProcess.hrtime.bigint();
        const ms = Number(__perfEnd - __perfStart) / 1e6;
        if (ms > 1000) __perfProcess.perfStallCandidate = { end: __perfEnd, name: ${JSON.stringify(name)} };`
        : 'const ms = Number(__perfProcess.hrtime.bigint() - __perfStart) / 1e6;';
    return `const __perfStart = env.get('PERF_NODES_ENABLED') === 'false' ? null : __perfProcess.hrtime.bigint();
try {
${code}
} finally {
    if (__perfStart !== null) {
        ${clock}
        const now = Date.now();
        const state = __perfProcess.perfNodes ??= { since: now, nodes: Object.create(null) };
        if (now - state.since >= 86400000) {
            state.since = now;
            state.nodes = Object.create(null);
        }
        let entry = state.nodes[${JSON.stringify(name)}];
        if (!entry && Object.keys(state.nodes).length < 100) {
            entry = state.nodes[${JSON.stringify(name)}] = { calls: 0, totalMs: 0, maxMs: 0, lastMs: 0, since: state.since };
        }
        if (entry) {
            entry.calls++;
            entry.totalMs += ms;
            entry.maxMs = Math.max(entry.maxMs, ms);
            entry.lastMs = ms;
        }
    }
}`;
}

module.exports = { wrapNode, perfLib };
