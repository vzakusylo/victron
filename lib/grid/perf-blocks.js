function gridBlockStart() {
    return typeof __perfTrace !== 'undefined' && __perfTrace ? gridPerfHooks.performance.now() : undefined;
}

function gridBlockEnd(key, start, nestedMs = 0) {
    if (start === undefined) return 0;
    const elapsed = gridPerfHooks.performance.now() - start - nestedMs;
    const epoch = __perfProcess.perfNodes;
    const blocks = epoch.gridBlocks ??= Object.create(null);
    const block = blocks[key] ??= { calls: 0, syncMs: 0 };
    if (gridStageStart !== undefined) gridStageChildMs += elapsed;
    block.calls++;
    block.syncMs += elapsed;
    return elapsed;
}

// Invocation-local. Existing blocks already report exclusive time (including output vs tracking).
let gridStageStart;
let gridStageChildMs = 0;

function gridFinishStage(key, next = false) {
    if (gridStageStart === undefined) return;
    const start = gridStageStart;
    gridStageStart = undefined;
    gridBlockEnd(key, start, gridStageChildMs);
    gridStageChildMs = 0;
    if (next) gridStageStart = gridBlockStart();
}

function gridEarlyReturn() {
    gridFinishStage('gridEarlyReturn');
    return null;
}
