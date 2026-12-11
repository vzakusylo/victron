// #libs [{"var":"net","module":"net"},{"var":"fs","module":"fs"}]
// #include lib/solax/protocol.js
// #include lib/solax/control.js
// #include lib/solax/client.js
// #include lib/solax/logging.js

// Node 01's signed house CT already includes SolaX, including for the export guard.
// Never add commanded or measured SolaX power to that CT or alter the MultiPlus outputs.
const dir = '/data/home/nodered/grid-control-config';
const file = dir + '/solax-control.json';
const modes = ['Off', 'Test', 'On'];
const summaryMs = 60000;
const timeoutSummaryMs = 300000;
const now = Date.now();
let runtime = context.get('solaxRuntime');
if (!runtime) {
    const host = env.get('VICTRON_SOLAX_HOST');
    const unit = Number(env.get('VICTRON_SOLAX_UNIT') ?? 1);
    runtime = { mode: 'Off', state: { online: false }, next: 0, failures: 0 };
    if (host && Number.isInteger(unit) && unit >= 1 && unit <= 247) runtime.client = solaxClient(host, unit, 4000);
    else if (host) node.warn('Invalid SolaX unit ID');
    try {
        const { mode } = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!modes.includes(mode)) throw Error('Invalid SolaX mode');
        runtime.mode = mode;
    } catch (error) {
        if (error.code !== 'ENOENT') node.warn(`SolaX settings: ${error.message}`);
    }
    context.set('solaxRuntime', runtime);
}

function reportTimeouts(at) {
    if (!runtime.timeouts || at - (runtime.timeoutLoggedAt ?? -Infinity) < timeoutSummaryMs) return;
    node.warn(`SolaX request timed out: ${runtime.timeouts} timeout(s) since the previous summary`);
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
    const status = { ...runtime.state, mode: runtime.mode, lastCommand: runtime.lastCommand,
        previewW: runtime.previewW, stale: !runtime.state.at || Date.now() - runtime.state.at > SOLAX.staleMs,
        configured: Boolean(runtime.client), error: runtime.configError };
    flow.set('solaxStatus', status);
    if (status.configured) {
        const at = Date.now();
        reportTimeouts(at);
        const health = { online: status.online, stale: status.stale, remoteMode: status.remoteMode };
        const changes = Object.entries(health)
            .filter(([key, value]) => value !== undefined && value !== runtime.loggedHealth?.[key])
            .map(([key, value]) => `${key}=${value}`);
        if (changes.length) node.log(`SolaX state ${changes.join(' ')}`);
        runtime.loggedHealth = health;
        if (at - (runtime.summaryAt ?? -Infinity) >= summaryMs) {
            const grid = flow.get('solaxGrid');
            const decision = !status.online || status.stale || runtime.decisionMode !== runtime.mode
                ? solaxDecisionDetail({ mode: runtime.mode, now: at, grid, state: status, packC: null })
                : runtime.decision;
            node.log(solaxLogLine(status, grid, decision, runtime.mode === 'Test' && status.online && !status.stale
                ? runtime.previewW : null));
            runtime.summaryAt = at;
        }
    }
    node.status({ fill: status.online && !status.stale ? 'green' : 'grey', shape: 'dot',
        text: !status.configured ? 'not configured' : !status.online ? 'offline' : status.stale ? 'stale' : status.mode });
    node.send({ topic: 'solax-status', payload: status });
}

if (msg.topic === 'solax-ui') {
    const { mode, confirmed } = msg.payload || {};
    if (!modes.includes(mode) || (mode === 'On' && confirmed !== true)) {
        runtime.configError = 'Invalid setting or missing confirmation';
        node.warn(runtime.configError);
    } else {
        try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(file + '.tmp', JSON.stringify({ mode }) + '\n', { mode: 0o600 });
            fs.renameSync(file + '.tmp', file);
            runtime.mode = mode;
            if (mode !== 'Test') runtime.previewW = null;
            runtime.configError = null;
        } catch (error) {
            runtime.configError = 'Could not save SolaX setting';
            node.warn(`${runtime.configError}: ${error.message}`);
            if (mode === 'Off') runtime.mode = 'Off';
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
async function write(watts) {
    // Record attempts before exchange: a lost acknowledgement does not mean the write failed.
    if (watts) runtime.releaseNeeded = true;
    else runtime.releaseNeeded = false;
    node.log(`SolaX write ${watts ? `${watts} W` : 'release'}`);
    await exchange(16, SOLAX_WRITE_ADDRESS, SOLAX_WRITE_COUNT, watts);
    runtime.lastCommand = { watts, at: Date.now() };
}
try {
    if (runtime.releaseNeeded && runtime.mode !== 'On') await write(0);
    if (now < runtime.next) return;
    runtime.next = runtime.next && now - runtime.next < SOLAX.cadenceMs
        ? runtime.next + SOLAX.cadenceMs : now + SOLAX.cadenceMs;
    const input = await exchange(4, 0, 0x26);
    const remote = await exchange(4, 0x100, 14);
    const holding = await exchange(3, 0x8b, 7);
    runtime.state = { ...solaxDecode(input, remote, holding), online: true, at: Date.now() };
    const last = runtime.lastCommand;
    const previousW = last && Date.now() - last.at < SOLAX.leaseS * 1000 &&
        runtime.state.remoteMode === 1 && runtime.state.targetW === last.watts ? last.watts : 0;
    // No Battery-Emulator pack temperature has been integrated; inverter temperature is not a substitute.
    const inputState = { mode: runtime.mode, now: Date.now(), grid: flow.get('solaxGrid'),
        state: runtime.state, packC: null, previousW };
    runtime.decision = solaxDecisionDetail(inputState);
    runtime.decisionMode = runtime.mode;
    const { watts } = runtime.decision;
    if (runtime.stopped) return;
    runtime.previewW = runtime.mode === 'Test'
        ? solaxDecision({ ...inputState, mode: 'On', previousW: runtime.previewW ?? 0 }) : null;
    if (watts !== null) await write(watts);
    if (!runtime.stopped && runtime.releaseNeeded && (runtime.mode !== 'On' || watts === null)) await write(0);
    runtime.failures = 0;
} catch (error) {
    if (!runtime.stopped) {
        reportProblem(error, 'SolaX communication');
        runtime.state.online = false;
        runtime.failures++;
        runtime.next = Date.now() + SOLAX.cadenceMs * Math.min(6, runtime.failures);
        if (runtime.releaseNeeded) {
            try { await write(0); }
            catch (releaseError) { reportProblem(releaseError, 'SolaX release failed; relying on lease'); }
        }
    }
} finally {
    runtime.busy = false;
    publish();
}
