function gridBlockStart() {
    return typeof __perfTrace !== 'undefined' && __perfTrace ? gridPerfHooks.performance.now() : undefined;
}

function gridBlockEnd(key, start, nestedMs = 0) {
    if (start === undefined) return 0;
    const elapsed = gridPerfHooks.performance.now() - start - nestedMs;
    const epoch = __perfProcess.perfNodes;
    const blocks = epoch.gridBlocks ??= Object.create(null);
    const block = blocks[key] ??= { calls: 0, syncMs: 0 };
    block.calls++;
    block.syncMs += elapsed;
    return elapsed;
}
