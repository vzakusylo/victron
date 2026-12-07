function gxCpuCounters(text) {
    const fields = /^cpu\s+([\d\t ]+)$/m.exec(text)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
    if (!fields || fields.length < 4) throw new Error('Missing aggregate CPU counters');
    return { total: fields.reduce((sum, n) => sum + n, 0), idle: fields[3] };
}

function gxProcessCounters(text) {
    const open = text.indexOf('('), close = text.lastIndexOf(')');
    if (open < 0 || close <= open) return null;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    const ticks = Number(fields[11]) + Number(fields[12]);
    if (!/^\d+$/.test(fields[19]) || !Number.isFinite(ticks)) return null;
    return { name: text.slice(open + 1, close).replace(/[^A-Za-z0-9._ -]/g, '?').slice(0, 32),
        started: fields[19], ticks };
}

async function readGxCpu(fs) {
    const counters = gxCpuCounters(await fs.readFile('/proc/stat', 'utf8'));
    const processes = new Map();
    const pids = (await fs.readdir('/proc')).filter(name => /^\d+$/.test(name)).slice(0, 512);
    for (const pid of pids) {
        try {
            const row = gxProcessCounters(await fs.readFile('/proc/' + pid + '/stat', 'utf8'));
            if (row) processes.set(pid, row);
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'ESRCH' && error.code !== 'EACCES') throw error;
        }
    }
    return { ...counters, processes };
}

function recordGxCpu(state, counters, at) {
    const previous = state.previous;
    state.previous = { ...counters, at };
    const total = counters.total - previous?.total;
    const idle = counters.idle - previous?.idle;
    if (!(total > 0) || idle < 0 || idle > total || at - previous.at > 90000) {
        state.samples = [];
        return null;
    }
    const idlePct = 100 * idle / total;
    state.samples = [...(state.samples || []).slice(-4), idlePct];
    const top = [];
    for (const [pid, current] of counters.processes) {
        const old = previous.processes.get(pid);
        if (old?.started === current.started && current.ticks > old.ticks) {
            top.push({ name: current.name, pct: Math.round((current.ticks - old.ticks) / total * 1000) / 10 });
        }
    }
    top.sort((a, b) => b.pct - a.pct);
    const low = state.samples.filter(pct => pct < 10).length;
    return { at, idlePct: Math.round(idlePct * 10) / 10, low, samples: state.samples.length,
        level: state.samples.length < 5 ? 'WAIT' : low >= 3 ? 'WARN' : 'OK', top: top.slice(0, 5) };
}
