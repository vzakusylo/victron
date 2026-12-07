function recordPerfStall(proc, previous, next, at) {
    const candidate = proc.perfStallCandidate;
    delete proc.perfStallCandidate;
    const delayMs = Number(next - previous) / 1e6 - 1000;
    if (delayMs <= 1000) return;
    const state = proc.perfStalls ??= { recent: [], count: 0 };
    state.count++;
    state.recent.push({ at, delayMs: Math.round(delayMs),
        node: candidate?.end > previous && candidate.end <= next ? candidate.name : undefined });
    if (state.recent.length > 20) state.recent.shift();
}
