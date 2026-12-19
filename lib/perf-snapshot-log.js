function logPerfSnapshot(fs, proc, directory, now, perf, rows, warn, maxBytes = 4_000_000) {
    if (!perf.enabled || (proc.perfLogAt !== undefined && now - proc.perfLogAt < 600000)) return;
    proc.perfLogAt = now;
    const day = timestamp => new Date(timestamp).toISOString().slice(0, 10);
    const filename = 'perf-' + day(now) + '.jsonl';
    const oldest = 'perf-' + day(now - 13 * 86400000) + '.jsonl';
    const memoryFields = ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers'];
    const memory = proc.memoryUsage?.();
    const maxRSS = proc.resourceUsage?.()?.maxRSS;
    const epoch = proc.perfNodes;
    const gridBlocks = epoch?.since === perf.since ? epoch?.gridBlocks : undefined;
    const line = Buffer.from(JSON.stringify({
        at: now,
        since: perf.since,
        pid: proc.pid,
        nodes: rows.map(({ name, calls, totalMs, syncMs }) => ({
            name, calls, totalMs: Math.round(totalMs),
            syncMs: Number.isFinite(syncMs) ? Math.round(syncMs * 1000) / 1000 : undefined
        })),
        gridBlocks: gridBlocks && Object.fromEntries(Object.entries(gridBlocks).map(([key, { calls, syncMs }]) =>
            [key, { calls, syncMs: Math.round(syncMs * 1000) / 1000 }])),
        memoryUsage: memory && Object.fromEntries(memoryFields.filter(key => Number.isFinite(memory[key]))
            .map(key => [key, memory[key]])),
        maxRSSKiB: Number.isFinite(maxRSS) ? maxRSS : undefined,
        stallCount: perf.stallCount,
        stalls: perf.stalls,
        cpu: perf.cpu,
        cpuDiagnostic: perf.cpuDiagnostic,
        heapHistory: perf.memory.slice(-144).map(({ at, heapUsed, heapTotal, external, arrayBuffers }) =>
            ({ at, heapUsed, heapTotal, external, arrayBuffers })),
        contextSizes: perf.sizes.slice(0, 10).map(({ scope, chars }) => ({
            scope, approxChars: Math.round(chars / 100) * 100
        }))
    }) + '\n');
    try {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (!fs.lstatSync(directory).isDirectory()) throw new Error('Invalid perf directory');
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (entry.isFile() && /^perf-\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name) && entry.name < oldest) {
                fs.unlinkSync(directory + '/' + entry.name);
            }
        }
        const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants;
        const fd = fs.openSync(directory + '/' + filename, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
        try {
            const stat = fs.fstatSync(fd);
            if (!stat.isFile()) throw new Error('Invalid perf log');
            if (stat.size + line.length <= maxBytes && fs.writeSync(fd, line) !== line.length) {
                throw new Error('Incomplete perf snapshot write');
            }
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        warn('Perf snapshot log failed: ' + (error.code || error.name));
    }
}
