function gxCpuCounters(text) {
    const fields = /^cpu\s+([\d\t ]+)$/m.exec(text)?.[1].trim().split(/\s+/).slice(0, 8).map(Number);
    if (!fields || fields.length < 4 || fields.some(value => !Number.isSafeInteger(value) || value < 0)) {
        throw new Error('Missing or invalid aggregate CPU counters');
    }
    const total = fields.reduce((sum, n) => sum + n, 0);
    if (!Number.isSafeInteger(total)) throw new Error('Invalid aggregate CPU counter total');
    return { total, idle: fields[3] };
}

function gxProcessCounters(text) {
    const open = text.indexOf('('), close = text.lastIndexOf(')');
    if (open < 0 || close <= open) return null;
    const fields = text.slice(close + 2).trim().split(/\s+/);
    const ticks = Number(fields[11]) + Number(fields[12]);
    if (![fields[11], fields[12], fields[19]].every(value => /^\d+$/.test(value)) || !Number.isSafeInteger(ticks)) return null;
    return { name: text.slice(open + 1, close).replace(/[^A-Za-z0-9._ -]/g, '?').slice(0, 32),
        started: fields[19], ticks };
}

async function readGxCpu(fs, now = Date.now) {
    const counters = gxCpuCounters(await fs.readFile('/proc/stat', 'utf8'));
    const at = now();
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
    return { ...counters, at, processes };
}

function recordGxCpu(state, counters, at) {
    const previous = state.previous;
    const baseline = { ...counters, at };
    const invalid = !Number.isSafeInteger(at) || !Number.isSafeInteger(counters.total) || counters.total < 0 ||
        !Number.isSafeInteger(counters.idle) || counters.idle < 0 || counters.idle > counters.total ||
        !(counters.processes instanceof Map);
    const reject = reason => { state.samples = []; state.reason = reason; return null; };
    state.previous = invalid ? undefined : baseline;
    if (invalid) return reject('unavailable');
    if (!previous) return reject('baseline');
    if (!Number.isSafeInteger(previous.at) || !Number.isSafeInteger(previous.total) ||
        !Number.isSafeInteger(previous.idle) || !(previous.processes instanceof Map)) return reject('unavailable');
    const elapsed = at - previous.at;
    const total = counters.total - previous.total;
    const idle = counters.idle - previous.idle;
    if (elapsed <= 0) return reject('duplicate');
    if (elapsed > 90000) return reject('gap');
    if (total < 0 || idle < 0 || idle > total) return reject('reset');
    if (total === 0) return reject('stale');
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
    state.reason = null;
    return { at, idlePct: Math.round(idlePct * 10) / 10, low, samples: state.samples.length,
        level: state.samples.length < 5 ? 'WAIT' : low >= 3 ? 'WARN' : 'OK', top: top.slice(0, 5) };
}
