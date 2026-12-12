// #libs [{"var":"net","module":"net"},{"var":"fs","module":"fs"},{"var":"solaxPerf","module":"perf_hooks"}]
// #include lib/solax/protocol.js
// #include lib/solax/control.js
// #include lib/solax/client.js
// #include lib/solax/logging.js
// #include lib/solax/history.js

// Node 01's signed house CT already includes SolaX, including for the export guard.
// Never add commanded or measured SolaX power to that CT or alter the MultiPlus outputs.
const dir = '/data/home/nodered/grid-control-config';
const file = dir + '/solax-control.json';
const historyDir = dir + '/solax-history';
const modes = ['Off', 'Test', 'On'];
const summaryMs = 60000;
const timeoutSummaryMs = 300000;
const now = Date.now();
const solaxTrace = typeof __perfAsyncTrace === 'undefined' ? null : __perfAsyncTrace;
function solaxPause(value) {
    solaxTrace?.pause();
    return value;
}
const ioClock = () => solaxPerf.performance.now();
function reportSlowConfig(action, started) {
    const ms = ioClock() - started;
    if (ms > 50) node.warn(`SolaX settings ${action} took ${ms.toFixed(1)} ms`);
}
let runtime = context.get('solaxRuntime');
if (!runtime) {
    const host = env.get('VICTRON_SOLAX_HOST');
    const unit = Number(env.get('VICTRON_SOLAX_UNIT') ?? 1);
    runtime = { mode: 'Off', state: { online: false }, floorBlocked: true, next: 0, failures: 0 };
    if (host && Number.isInteger(unit) && unit >= 1 && unit <= 247) runtime.client = solaxClient(host, unit, 4000, ioClock);
    else if (host) node.warn('Invalid SolaX unit ID');
    try {
        const started = ioClock();
        let contents;
        try { contents = fs.readFileSync(file, 'utf8'); }
        finally { reportSlowConfig('read', started); }
        const { mode } = JSON.parse(contents);
        if (!modes.includes(mode)) throw Error('Invalid SolaX mode');
        runtime.mode = mode;
    } catch (error) {
        if (error.code !== 'ENOENT') node.warn(`SolaX settings: ${error.message}`);
    }
    context.set('solaxRuntime', runtime);
}

function reportTimeouts(at) {
    if (!runtime.timeouts || at - (runtime.timeoutLoggedAt ?? -Infinity) < timeoutSummaryMs) return;
    node.warn(`SolaX request timeout summary: ${runtime.timeouts} timeout(s) accumulated`);
    runtime.timeouts = 0;
    runtime.timeoutLoggedAt = at;
}

function reportProblem(error, label) {
    if (error.code === 'SOLAX_TIMEOUT') {
        runtime.timeouts = (runtime.timeouts ?? 0) + 1;
        reportTimeouts(Date.now());
    } else node.warn(`${label}: ${error.code || error.message}`);
}

function publish() {
    if (runtime.stopped) return;
    const at = Date.now();
    const stale = !runtime.state.at || at - runtime.state.at > SOLAX.staleMs;
    const configured = Boolean(runtime.client);
    let status = runtime.publishedStatus;
    const changed = !status || runtime.publishedState !== runtime.state || status.mode !== runtime.mode ||
        status.lastCommand !== runtime.lastCommand || status.previewW !== runtime.previewW || status.stale !== stale ||
        status.configured !== configured || status.error !== runtime.configError;
    if (changed) {
        status = { ...runtime.state, mode: runtime.mode, lastCommand: runtime.lastCommand,
            previewW: runtime.previewW, stale, configured, error: runtime.configError };
        runtime.publishedStatus = status;
        runtime.publishedState = runtime.state;
        flow.set('solaxStatus', status);
    }
    if (status.configured) {
        reportTimeouts(at);
        if (changed) {
            const health = { online: status.online, stale: status.stale, remoteMode: status.remoteMode };
            const changes = Object.entries(health)
                .filter(([key, value]) => value !== undefined && value !== runtime.loggedHealth?.[key])
                .map(([key, value]) => `${key}=${value}`);
            if (changes.length) node.log(`SolaX state ${changes.join(' ')}`);
            runtime.loggedHealth = health;
        }
        if (at - (runtime.summaryAt ?? -Infinity) >= summaryMs) {
            const grid = flow.get('solaxGrid');
            const decision = status.online && !status.stale && runtime.decisionMode === runtime.mode
                ? runtime.decision : { watts: null, reason: runtime.mode !== 'On' ? `control ${runtime.mode}`
                    : !status.online ? 'offline' : status.stale ? 'stale telemetry' : 'awaiting control poll' };
            const previewW = runtime.mode === 'Test' && status.online && !status.stale ? runtime.previewW : null;
            const stats = runtime.client.takeStats();
            const ms = value => value === undefined ? '-' : value.toFixed(1);
            node.log(solaxLogLine(status, grid, decision, previewW) + ` exchanges=${stats.count} p95Ms=${ms(stats.p95Ms)}` +
                ` maxMs=${ms(stats.maxMs)} timeouts=${stats.timeouts} reconnects=${stats.reconnects}`);
            runtime.summaryAt = at;
            const sample = solaxHistorySample(at, status, grid, decision, previewW);
            runtime.historyWrite = Promise.resolve(runtime.historyWrite).then(async () => {
                runtime.historyDay = await solaxAppendHistory(fs.promises, historyDir, sample, runtime.historyDay);
            }).catch(error => node.warn(`SolaX history write: ${error.message}`));
        }
    }
    if (!changed) return;
    node.status({ fill: status.online && !status.stale ? 'green' : 'grey', shape: 'dot',
        text: !status.configured ? 'not configured' : !status.online ? 'offline' : status.stale ? 'stale' : status.mode });
    node.send({ topic: 'solax-status', payload: status });
}

if (msg.topic === 'solax-history') {
    const today = solaxHistoryDay(now);
    const date = msg.payload?.date ?? today;
    const payload = { date, today, requestId: msg.payload?.requestId, points: [] };
    try {
        await solaxPause(runtime.historyWrite);
        solaxTrace?.resume();
        payload.points = await solaxPause(solaxReadHistory(fs.promises, historyDir, date, warning => node.warn(warning)));
        solaxTrace?.resume();
    } catch (error) {
        solaxTrace?.resume();
        node.warn(`SolaX history read: ${error.message}`);
        payload.error = 'Could not read SolaX history.';
    }
    if (!runtime.stopped) node.send({ ...msg, topic: 'solax-history-result', payload });
    return;
}

if (msg.topic === 'solax-ui') {
    const { mode, confirmed } = msg.payload || {};
    if (!modes.includes(mode) || (mode === 'On' && confirmed !== true)) {
        runtime.configError = 'Invalid setting or missing confirmation';
        node.warn(runtime.configError);
    } else {
        if (mode !== 'On' && mode !== runtime.mode) {
            runtime.mode = mode;
            runtime.previewW = null;
            runtime.decisionMode = null;
        }
        try {
            const started = ioClock();
            try {
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(file + '.tmp', JSON.stringify({ mode }) + '\n', { mode: 0o600 });
                fs.renameSync(file + '.tmp', file);
            } finally { reportSlowConfig('save', started); }
            runtime.mode = mode;
            if (mode !== 'Test') runtime.previewW = null;
            runtime.configError = null;
        } catch (error) {
            runtime.configError = mode === 'On' ? 'Could not save SolaX setting'
                : `SolaX is ${mode} now, but could not save the setting for restart`;
            node.warn(`${runtime.configError}: ${error.message}`);
        }
    }
    publish();
}

if (!runtime.client || runtime.busy || (now < runtime.next && msg.topic !== 'solax-ui')) {
    if (msg.topic !== 'solax-ui') publish();
    return;
}
runtime.busy = true;
const exchange = (fc, address, count, watts) =>
    runtime.client.exchange(solaxRequest(fc, address, count, watts));
const hasLease = () => Date.now() < runtime.leaseUntil;
let releaseAttempted = false;
async function write(watts) {
    try {
        if (watts === null) releaseAttempted = true;
        node.log(`SolaX write attempt ${watts === null ? 'release' : `${watts} W`}`);
        try { await solaxPause(exchange(16, SOLAX_WRITE_ADDRESS, SOLAX_WRITE_COUNT, watts)); }
        finally {
            solaxTrace?.resume();
            // A lost acknowledgement may still leave a lease. Bound release retries from the end of the attempt.
            if (watts !== null) runtime.leaseUntil = Date.now() + SOLAX.leaseS * 1000;
        }
        if (watts === null) runtime.leaseUntil = 0;
        runtime.lastCommand = { watts, at: Date.now() };
    } finally {
        // The caller resumes in its own microtask.
        solaxTrace?.pause();
    }
}
try {
    if (hasLease() && runtime.mode !== 'On') {
        await write(null);
        solaxTrace?.resume();
    }
    if (now < runtime.next) return;
    runtime.next = runtime.next && now - runtime.next < SOLAX.cadenceMs
        ? runtime.next + SOLAX.cadenceMs : now + SOLAX.cadenceMs;
    const input = await solaxPause(exchange(4, 0, 0x26));
    solaxTrace?.resume();
    const remote = await solaxPause(exchange(4, 0x100, 14));
    solaxTrace?.resume();
    const holding = await solaxPause(exchange(3, 0x8b, 7));
    solaxTrace?.resume();
    runtime.state = { ...solaxDecode(input, remote, holding), online: true, at: Date.now() };
    const last = runtime.lastCommand;
    const previousW = last && Date.now() - last.at < SOLAX.leaseS * 1000 &&
        runtime.state.remoteMode === 1 && runtime.state.targetW === last.watts ? last.watts : 0;
    const inputState = { mode: runtime.mode, now: Date.now(), grid: flow.get('solaxGrid'),
        state: runtime.state, floorBlocked: runtime.floorBlocked, previousW };
    runtime.floorBlocked = Boolean(solaxBatteryBlock(runtime.state, inputState.floorBlocked));
    runtime.decision = solaxDecisionDetail(inputState);
    runtime.decisionMode = runtime.mode;
    const { watts } = runtime.decision;
    if (runtime.stopped) return;
    runtime.previewW = runtime.mode === 'Test'
        ? solaxDecision({ ...inputState, mode: 'On', previousW: runtime.previewW ?? 0 }) : null;
    if (watts !== null) {
        await write(watts);
        solaxTrace?.resume();
    }
    if (!runtime.stopped && hasLease() && (runtime.mode !== 'On' || watts === null)) {
        await write(null);
        solaxTrace?.resume();
    }
    runtime.failures = 0;
} catch (error) {
    solaxTrace?.resume();
    if (!runtime.stopped) {
        reportProblem(error, 'SolaX communication');
        if (runtime.state.online !== false) runtime.state = { ...runtime.state, online: false };
        runtime.failures++;
        runtime.next = Date.now() + SOLAX.cadenceMs * Math.min(6, runtime.failures);
        if (hasLease() && !releaseAttempted) {
            try { await write(null); }
            catch (releaseError) {
                solaxTrace?.resume();
                reportProblem(releaseError, 'SolaX release failed; relying on lease');
            }
        }
    }
} finally {
    solaxTrace?.resume();
    runtime.busy = false;
    publish();
}
