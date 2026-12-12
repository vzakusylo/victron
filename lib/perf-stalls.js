function recordPerfStall(proc, previous, next, at) {
    const candidates = proc.perfStallCandidates;
    delete proc.perfStallCandidates;
    const deadline = previous + 1000000000n;
    const delayMs = Number(next - deadline) / 1e6;
    if (delayMs <= 1000) return;
    const nodes = [...new Set(candidates?.filter(({ start, end }) => end > deadline && start < next)
        .map(({ name }) => name))];
    const state = proc.perfStalls ??= { recent: [], count: 0 };
    state.count++;
    state.recent.push({ at: new Date(at).toISOString(), delayMs: Math.round(delayMs),
        node: nodes[0] ?? 'unknown', nodes });
    if (state.recent.length > 50) state.recent.shift();
}
