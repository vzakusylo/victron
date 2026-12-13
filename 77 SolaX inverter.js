// #libs [{"var":"net","module":"net"},{"var":"fs","module":"fs"},{"var":"crypto","module":"crypto"},{"var":"solaxPerf","module":"perf_hooks"},{"var":"solaxOs","module":"os"}]
// #include lib/solax/protocol.js
// #include lib/solax/control.js
// #include lib/solax/restart.js
// #include lib/solax/client.js
// #include lib/solax/logging.js
// #include lib/solax/history.js

// d#318: supervised, confirmed restart with durable at-most-once recovery and a 10-minute cooldown.
// Node 01's signed house CT already includes SolaX, including for the export guard.
// Never add commanded or measured SolaX power to that CT or alter the MultiPlus outputs.
const dir = '/data/home/nodered/grid-control-config';
const file = dir + '/solax-control.json';
const restartFile = dir + '/solax-restart.json';
const cooldownFile = dir + '/solax-restart-cooldown.json';
const bootIdFile = '/proc/sys/kernel/random/boot_id';
const historyDir = dir + '/solax-history';
const modes = ['Off', 'Test', 'On'];
const summaryMs = 60000;
const timeoutSummaryMs = 300000;
const restartCooldownRetryMs = 30000;
const now = Date.now();
const ioClock = () => solaxPerf.performance.now();
function setRestartCooldownDeadline(lastRestartAt, wallNow = Date.now()) {
    const remaining = Number.isFinite(lastRestartAt)
        ? Math.max(0, Math.min(SOLAX_RESTART_LIMIT_MS, lastRestartAt + SOLAX_RESTART_LIMIT_MS - wallNow)) : 0;
    runtime.restartCooldownUntilMonotonic = ioClock() + remaining;
}
function restartCooldownRemaining() {
    if (!Number.isFinite(runtime.lastRestartAt)) return 0;
    if (!Number.isFinite(runtime.restartCooldownUntilMonotonic)) setRestartCooldownDeadline(runtime.lastRestartAt);
    const remaining = Math.max(0, runtime.restartCooldownUntilMonotonic - ioClock());
    if (remaining === 0 && runtime.restartCooldownPersistedRemainingMs > 0 &&
        !runtime.restartCooldownCheckpoint && !runtime.restartCooldownCheckpointNeeded) {
        const checkpoint = saveRestartCooldown(runtime.lastRestartAt, 0, solaxOs.uptime())
            .catch(error => {
                runtime.restartCooldownError = 'Restart cooldown storage is unavailable';
                runtime.restartCooldownCheckpointNeeded = true;
                runtime.restartCooldownCheckpointRetryAt = ioClock() + restartCooldownRetryMs;
                node.warn(`SolaX restart cooldown expiry checkpoint: ${error.message}`);
            }).finally(() => {
                if (runtime.restartCooldownCheckpoint === checkpoint) runtime.restartCooldownCheckpoint = null;
            });
        runtime.restartCooldownCheckpoint = checkpoint;
    }
    return remaining;
}
function retryRestartCooldownCheckpoint() {
    if (!runtime.restartCooldownCheckpointNeeded || runtime.restartCooldownCheckpoint ||
        ioClock() < (runtime.restartCooldownCheckpointRetryAt ?? 0)) return;
    const checkpoint = saveRestartCooldown(runtime.lastRestartAt, restartCooldownRemaining(), solaxOs.uptime())
        .then(() => {
            runtime.restartCooldownCheckpointNeeded = false;
            runtime.restartCooldownCheckpointRetryAt = null;
        })
        .catch(error => {
            runtime.restartCooldownError = 'Restart cooldown storage is unavailable';
            runtime.restartCooldownCheckpointRetryAt = ioClock() + restartCooldownRetryMs;
            node.warn(`SolaX restart cooldown checkpoint retry: ${error.message}`);
        })
        .finally(() => {
            if (runtime.restartCooldownCheckpoint === checkpoint) runtime.restartCooldownCheckpoint = null;
        });
    runtime.restartCooldownCheckpoint = checkpoint;
}
function retryRestartCooldownRead() {
    if (!runtime.restartCooldownReadRetryNeeded || ioClock() < (runtime.restartCooldownReadRetryAt ?? 0)) return;
    const cooldown = readRestartCooldown();
    if (cooldown.error) {
        runtime.restartCooldownReadRetryAt = ioClock() + restartCooldownRetryMs;
        return;
    }
    runtime.restartCooldownReadRetryNeeded = false;
    runtime.restartCooldownReadRetryAt = null;
    if (Number.isFinite(cooldown.lastRestartAt)) {
        runtime.lastRestartAt = Math.max(runtime.lastRestartAt ?? -Infinity, cooldown.lastRestartAt);
        runtime.restartCooldownPersistedRemainingMs = cooldown.remainingMs ?? SOLAX_RESTART_LIMIT_MS;
        if (runtime.lastRestartAt === cooldown.lastRestartAt) restoreRestartCooldown(cooldown);
        else if (!Number.isFinite(runtime.restartCooldownUntilMonotonic)) setRestartCooldownDeadline(runtime.lastRestartAt);
    } else if (!Number.isFinite(runtime.lastRestartAt)) {
        runtime.restartCooldownPersistedRemainingMs = null;
        runtime.restartCooldownUntilMonotonic = undefined;
    }
    runtime.restartCooldownError = null;
}
function telemetryStale() {
    const age = ioClock() - runtime.stateMonotonicAt;
    return !Number.isFinite(age) || age < 0 || age > SOLAX.staleMs;
}
function telemetryFresh() {
    return runtime.state.online && !telemetryStale();
}
function restartTelemetryFresh() {
    return telemetryFresh() && [2, 20, 9].includes(runtime.state.runMode);
}
function hasLease() {
    if (!Number.isFinite(runtime.leaseUntilMonotonic)) {
        runtime.leaseUntilMonotonic = Number.isFinite(runtime.leaseUntil) && runtime.leaseUntil > 0
            ? ioClock() + SOLAX.leaseS * 1000 : 0;
    }
    return ioClock() < runtime.leaseUntilMonotonic;
}
function reportSlowConfig(action, started) {
    const ms = ioClock() - started;
    if (ms > 50) node.warn(`SolaX settings ${action} took ${ms.toFixed(1)} ms`);
}
function serializeStorage(operation, tailKey = 'solaxRestartStorageTail', allowStopped = false) {
    const previous = context.get(tailKey) || Promise.resolve();
    const current = Promise.resolve(previous).catch(() => {}).then(() => {
        if (runtime.stopped && !allowStopped) throw Error('SolaX node stopped before its settings operation');
        return operation();
    });
    context.set(tailKey, current.then(() => undefined, () => undefined));
    return current;
}
function waitForStorage() {
    const pending = ['solaxControlStorageTail', 'solaxRestartStorageTail']
        .map(key => context.get(key)).filter(Boolean);
    return pending.length ? Promise.all(pending) : null;
}

function readRestartJournal(host, unit) {
    let contents;
    try {
        contents = fs.readFileSync(restartFile, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return { journal: null };
        node.warn(`SolaX restart journal: ${error.message}`);
        return { journal: null, error, readFailure: true };
    }
    try {
        const journal = JSON.parse(contents);
        if (!journal || typeof journal !== 'object' || Array.isArray(journal)) throw Error('Invalid restart journal');
        const phases = ['off-sent', 'on-attempted', 'on-confirmed', 'off-not-sent'];
        const validResult = journal.result === undefined || journal.phase === 'on-confirmed' &&
            journal.result && typeof journal.result === 'object' && !Array.isArray(journal.result) &&
            ['done', 'failed'].includes(journal.result.status) && typeof journal.result.message === 'string' &&
            journal.result.message.length <= 256;
        const outcomePhase = ['off-sent', 'on-attempted'].includes(journal.phase);
        const allowedOutcomeKeys = journal.phase === 'off-sent'
            ? ['failure', 'offTimedOut'] : ['failure', 'offTimedOut', 'onTimedOut'];
        const validOutcome = journal.outcome === undefined || outcomePhase &&
            journal.outcome && typeof journal.outcome === 'object' && !Array.isArray(journal.outcome) &&
            Object.keys(journal.outcome).every(key => allowedOutcomeKeys.includes(key)) &&
            (journal.outcome.failure === undefined || journal.outcome.failure &&
                typeof journal.outcome.failure === 'object' && !Array.isArray(journal.outcome.failure) &&
                typeof journal.outcome.failure.step === 'string' && journal.outcome.failure.step.length <= 256 &&
                typeof journal.outcome.failure.error === 'string' && journal.outcome.failure.error.length <= 256) &&
            (journal.outcome.offTimedOut === undefined || typeof journal.outcome.offTimedOut === 'boolean') &&
            (journal.outcome.onTimedOut === undefined || typeof journal.outcome.onTimedOut === 'boolean') &&
            Object.keys(journal.outcome).length > 0;
        const attemptFieldsMissing = journal.onAttemptedBootId === undefined && journal.onAttemptedUptime === undefined;
        const validAttempt = journal.phase === 'on-attempted' ? attemptFieldsMissing ||
            (journal.onAttemptedBootId === null || typeof journal.onAttemptedBootId === 'string' &&
                journal.onAttemptedBootId.length > 0) && Number.isFinite(journal.onAttemptedUptime) &&
            journal.onAttemptedUptime >= 0 : attemptFieldsMissing;
        const validJournal = phases.includes(journal.phase) && Number.isFinite(journal.offSentAt) &&
            Number.isFinite(journal.lastRestartAt) && typeof journal.host === 'string' && journal.host.length > 0 &&
            Number.isInteger(journal.unit) && validResult && validOutcome && validAttempt;
        const targetMismatch = typeof journal.host === 'string' && journal.host.length > 0 && journal.host !== host ||
            Number.isInteger(journal.unit) && journal.unit !== unit;
        if (validJournal && targetMismatch && ['on-confirmed', 'off-not-sent'].includes(journal.phase)) {
            return { journal: null, terminalTargetMismatch: true };
        }
        if (targetMismatch) {
            return { error: Error('Restart journal belongs to a different SolaX host or unit'), targetMismatch: true };
        }
        if (validJournal) return { journal };
        throw Error('Invalid restart journal');
    } catch (error) {
        node.warn(`SolaX restart journal: ${error.message}`);
        return { journal: null, error };
    }
}

function readRestartCooldown() {
    try {
        const cooldown = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
        const { lastRestartAt, lastRestartBootId, lastRestartUptime, remainingMs } = cooldown || {};
        if (Number.isFinite(lastRestartAt) && lastRestartBootId === undefined &&
            lastRestartUptime === undefined && remainingMs === undefined) {
            return { lastRestartAt, lastRestartBootId: null, lastRestartUptime: null,
                remainingMs: SOLAX_RESTART_LIMIT_MS };
        }
        if (Number.isFinite(lastRestartAt) && lastRestartBootId === undefined &&
            Number.isFinite(lastRestartUptime) && lastRestartUptime >= 0 &&
            Number.isFinite(remainingMs) && remainingMs >= 0 && remainingMs <= SOLAX_RESTART_LIMIT_MS) {
            return { lastRestartAt, lastRestartBootId: null, lastRestartUptime, remainingMs };
        }
        if (Number.isFinite(lastRestartAt) && (lastRestartBootId === null ||
            typeof lastRestartBootId === 'string' && lastRestartBootId.length > 0) &&
            Number.isFinite(lastRestartUptime) && lastRestartUptime >= 0 &&
            Number.isFinite(remainingMs) && remainingMs >= 0 && remainingMs <= SOLAX_RESTART_LIMIT_MS) {
            return { lastRestartAt, lastRestartBootId, lastRestartUptime, remainingMs };
        }
        throw Error('Invalid restart cooldown');
    } catch (error) {
        if (error.code === 'ENOENT') return { lastRestartAt: null };
        node.warn(`SolaX restart cooldown: ${error.message}`);
        return { lastRestartAt: null, error };
    }
}

function restoreRestartCooldown(cooldown) {
    if (!Number.isFinite(runtime.lastRestartAt)) return;
    const currentUptime = solaxOs.uptime();
    const sameRestart = cooldown.lastRestartAt === runtime.lastRestartAt;
    const sameBoot = typeof runtime.systemBootId === 'string' && runtime.systemBootId === cooldown.lastRestartBootId &&
        Number.isFinite(cooldown.lastRestartUptime) && currentUptime >= cooldown.lastRestartUptime;
    const remaining = sameRestart && cooldown.remainingMs === 0 ? 0 : sameRestart && sameBoot
        ? Math.max(0, Math.min(SOLAX_RESTART_LIMIT_MS,
            cooldown.remainingMs - Math.max(0, currentUptime - cooldown.lastRestartUptime - 1) * 1000))
        : SOLAX_RESTART_LIMIT_MS;
    runtime.restartCooldownUntilMonotonic = ioClock() + remaining;
    runtime.restartCooldownCheckpointNeeded = remaining > 0 && (!sameRestart || !sameBoot) ||
        remaining === 0 && sameRestart && sameBoot && cooldown.remainingMs > 0;
}

function initializeRuntime(initialRuntime) {
    const pendingStorage = waitForStorage();
    if (pendingStorage) return pendingStorage.then(() => initializeRuntimeState(initialRuntime));
    return initializeRuntimeState(initialRuntime) || null;
}

function initializeRuntimeState(initialRuntime) {
    if (initialRuntime.stopped) return;
    try {
        const started = ioClock();
        let contents;
        try { contents = fs.readFileSync(file, 'utf8'); }
        finally { reportSlowConfig('read', started); }
        const { mode } = JSON.parse(contents);
        if (!modes.includes(mode)) throw Error('Invalid SolaX mode');
        initialRuntime.mode = mode;
    } catch (error) {
        if (error.code !== 'ENOENT') node.warn(`SolaX settings: ${error.message}`);
    }
    const cooldown = readRestartCooldown();
    initialRuntime.lastRestartAt = cooldown.lastRestartAt ?? undefined;
    initialRuntime.restartCooldownPersistedRemainingMs = cooldown.remainingMs ??
        (Number.isFinite(cooldown.lastRestartAt) ? SOLAX_RESTART_LIMIT_MS : null);
    initialRuntime.restartCooldownError = cooldown.error ? 'Restart cooldown storage is unavailable' : null;
    initialRuntime.restartCooldownReadRetryNeeded = Boolean(cooldown.error);
    initialRuntime.restartCooldownReadRetryAt = cooldown.error ? ioClock() + restartCooldownRetryMs : null;
    const { host, unit } = initialRuntime.solaxTarget;
    const { journal, error: journalError, targetMismatch, terminalTargetMismatch } = readRestartJournal(host, unit);
    if (terminalTargetMismatch) node.log('SolaX restart: ignoring a resolved journal for a different inverter target');
    if (journalError) {
        initialRuntime.restart = solaxRestartJournalBlocked(ioClock(),
            targetMismatch ? 'Restart journal belongs to a different SolaX host or unit; restore its configuration'
                : 'Restart journal is unreadable; verify the inverter is On manually');
        initialRuntime.restartRecoveryPending = true;
        initialRuntime.restartControlPaused = true;
        initialRuntime.restartControlPauseSequence = 0;
        initialRuntime.restartJournalBlocked = true;
        initialRuntime.restartJournalTargetMismatch = Boolean(targetMismatch);
        node.warn(`SolaX restart: automatic recovery blocked: ${initialRuntime.restart.message}`);
    } else if (journal) {
        initialRuntime.lastRestartAt = Math.max(initialRuntime.lastRestartAt ?? -Infinity, journal.lastRestartAt);
        initialRuntime.restartJournal = journal;
        if (journal.phase === 'on-confirmed' || journal.phase === 'off-not-sent') {
            initialRuntime.restart = { status: journal.phase === 'on-confirmed' ? journal.result?.status ?? 'done' : 'failed',
                phase: 'complete', step: journal.phase === 'on-confirmed' ? 'verify inverter on' : 'System Off withheld',
                command: null, attempts: 0, startedAt: ioClock(), deadlineAt: null, failure: null,
                message: journal.phase === 'on-confirmed'
                    ? journal.result?.message ?? 'System On was already confirmed; no recovery write was repeated'
                    : 'System Off was not sent; no startup recovery was needed' };
            if (journal.phase === 'on-confirmed') {
                initialRuntime.restartControlPaused = true;
                initialRuntime.restartControlPauseSequence = 0;
            }
            node.log(`SolaX restart: ${initialRuntime.restart.message}`);
        } else {
            const outcome = journal.outcome || {};
            const attemptBootMatches = journal.phase === 'on-attempted' &&
                typeof initialRuntime.systemBootId === 'string' && initialRuntime.systemBootId.length > 0 &&
                initialRuntime.systemBootId === journal.onAttemptedBootId &&
                Number.isFinite(journal.onAttemptedUptime) && solaxOs.uptime() >= journal.onAttemptedUptime;
            const verificationAlreadyTimedOut = outcome.onTimedOut === true;
            const verifyRemainingMs = verificationAlreadyTimedOut ? 0 : attemptBootMatches
                ? Math.max(0, 180000 - (solaxOs.uptime() - journal.onAttemptedUptime) * 1000) : null;
            initialRuntime.restart = journal.phase === 'on-attempted'
                ? { ...solaxRestartRecoverVerifyBegin(ioClock(), verifyRemainingMs,
                    attemptBootMatches || verificationAlreadyTimedOut), failure: outcome.failure ?? null,
                    offTimedOut: outcome.offTimedOut === true }
                : { ...solaxRestartRecoverBegin(ioClock()), failure: outcome.failure ?? null,
                    offTimedOut: outcome.offTimedOut === true };
            if (journal.phase === 'on-attempted') {
                if (journal.outcome?.onTimedOut === true) initialRuntime.restart.onTimedOut = true;
            }
            initialRuntime.restartRecoveryPending = true;
            initialRuntime.restartControlPaused = true;
            initialRuntime.restartControlPauseSequence = 0;
            node.warn(journal.phase === 'on-attempted'
                ? 'SolaX restart: verifying the prior System On attempt after Node-RED restart'
                : 'SolaX restart: System On recovery scheduled after Node-RED restart');
        }
    }
    initialRuntime.telemetrySequence = 0;
    restoreRestartCooldown(cooldown);
    if (initialRuntime.restartCooldownCheckpointNeeded && !cooldown.error) {
        initialRuntime.restartCooldownError = 'Restart cooldown storage is unavailable';
        return saveRestartCooldown(initialRuntime.lastRestartAt, restartCooldownRemaining(), solaxOs.uptime())
            .then(() => { initialRuntime.restartCooldownCheckpointNeeded = false; })
            .catch(error => {
                initialRuntime.restartCooldownCheckpointRetryAt = ioClock() + restartCooldownRetryMs;
                node.warn(`SolaX restart cooldown checkpoint: ${error.message}`);
            });
    }
}

async function syncDirectory() {
    await syncDirectoryPath(dir);
}
async function syncDirectoryPath(path) {
    const handle = await fs.promises.open(path, 'r');
    try { await handle.sync(); }
    finally { await handle.close(); }
}
async function syncDirectoryEntries(path) {
    const ancestors = [];
    for (let current = path; current === '/data' || current.startsWith('/data/');
        current = current.slice(0, current.lastIndexOf('/'))) {
        ancestors.push(current);
        if (current === '/data') break;
    }
    if (ancestors.at(-1) !== '/data') throw Error('SolaX configuration directory must be under /data');
    for (let i = ancestors.length - 1; i >= 0; i--) await syncDirectoryPath(ancestors[i]);
}

async function writeAtomicJsonRaw(target, value, allowStopped = false) {
    await fs.promises.mkdir(dir, { recursive: true });
    await syncDirectoryEntries(dir.slice(0, dir.lastIndexOf('/')));
    const temporary = `${target}.tmp.${crypto.randomBytes(8).toString('hex')}`;
    let handle;
    let created = false;
    let renamed = false;
    try {
        handle = await fs.promises.open(temporary, 'wx', 0o600);
        created = true;
        await handle.chmod(0o600);
        await handle.writeFile(JSON.stringify(value) + '\n', 'utf8');
        await handle.sync();
        await handle.close();
        handle = undefined;
        if (runtime.stopped && !allowStopped) throw Error('SolaX node stopped before its settings file was renamed');
        await fs.promises.rename(temporary, target);
        renamed = true;
        await syncDirectory();
    } catch (error) {
        if (handle !== undefined) {
            try { await handle.close(); }
            catch (closeError) { node.warn(`SolaX settings temporary file close: ${closeError.message}`); }
        }
        if (created && !renamed) {
            try { await fs.promises.unlink(temporary); }
            catch (cleanupError) {
                if (cleanupError.code !== 'ENOENT') node.warn(`SolaX settings temporary file cleanup: ${cleanupError.message}`);
            }
        }
        if (renamed) error.atomicRenameCompleted = true;
        throw error;
    }
}
async function writeAtomicJson(target, value, tailKey, allowStopped = false) {
    return serializeStorage(() => writeAtomicJsonRaw(target, value, allowStopped), tailKey, allowStopped);
}
async function saveControlMode(mode) {
    const allowStopped = mode !== 'On';
    const previous = runtime.controlModeWrite || Promise.resolve();
    const write = previous.catch(() => {}).then(() => serializeStorage(async () => {
        try { await writeAtomicJsonRaw(file, { mode }, allowStopped); }
        catch (error) {
            if (error.atomicRenameCompleted) {
                try { await writeAtomicJsonRaw(file, { mode: runtime.mode }, true); }
                catch (rollbackError) {
                    error.atomicRollbackFailed = true;
                    error.rollbackError = rollbackError;
                }
            }
            throw error;
        }
    }, 'solaxControlStorageTail', allowStopped));
    runtime.controlModeWrite = write;
    try { await write; }
    catch (error) { throw error; }
    finally { if (runtime.controlModeWrite === write) runtime.controlModeWrite = null; }
}

let runtime = context.get('solaxRuntime');
if (!runtime) {
    const host = env.get('VICTRON_SOLAX_HOST');
    const unit = Number(env.get('VICTRON_SOLAX_UNIT') ?? 1);
    runtime = { mode: 'Off', state: { online: false }, floorBlocked: true, nextMonotonic: 0, failures: 0,
        solaxTarget: { host, unit } };
    try {
        runtime.systemBootId = fs.readFileSync(bootIdFile, 'utf8').trim() || null;
    } catch (error) {
        runtime.systemBootId = null;
        node.warn(`SolaX restart cooldown boot ID: ${error.message}`);
    }
    if (host && Number.isInteger(unit) && unit >= 1 && unit <= 247) runtime.client = solaxClient(host, unit, 4000, ioClock);
    else if (host) node.warn('Invalid SolaX unit ID');
    context.set('solaxRuntime', runtime);
    runtime.initialization = initializeRuntime(runtime);
} else if (!runtime.solaxTarget) {
    runtime.restartTargetMissing = true;
}
if (runtime.initialization) {
    const initialization = runtime.initialization;
    await initialization;
    if (runtime.initialization === initialization) runtime.initialization = null;
}
if (runtime.stopped) return;
runtime.telemetrySequence ??= 0;
if (runtime.restartControlPaused && !Number.isFinite(runtime.restartControlPauseSequence)) {
    runtime.restartControlPauseSequence = runtime.telemetrySequence;
}
if (!Number.isFinite(runtime.restartCooldownUntilMonotonic) && Number.isFinite(runtime.lastRestartAt)) {
    restoreRestartCooldown(readRestartCooldown());
}

function restartTarget() {
    const target = runtime.solaxTarget;
    return runtime.client && typeof target?.host === 'string' && target.host.length > 0 &&
        Number.isInteger(target.unit) && target.unit >= 1 && target.unit <= 247 ? target : null;
}
function restartTargetMatchesJournal() {
    if (!runtime.restartJournal) return !runtime.restartRecoveryPending;
    const target = restartTarget();
    return Boolean(target && target.host === runtime.restartJournal.host && target.unit === runtime.restartJournal.unit);
}
function restartBlockReason() {
    if (!runtime.client) return 'SolaX is not configured.';
    if (!restartTarget()) return 'SolaX client target is unavailable; restart the node first.';
    if (runtime.restartJournalTargetMismatch || runtime.restartRecoveryPending && runtime.restartJournal &&
        !restartTargetMatchesJournal()) {
        return 'Restore the original SolaX host and unit before continuing recovery.';
    }
    if (runtime.restartJournalBlocked) return 'Resolve the blocked restart journal before starting another restart.';
    if (runtime.restartRecoveryPending) return 'Wait for inverter recovery after Node-RED restart.';
    if (runtime.busy) return 'Wait for the current SolaX poll to finish.';
    if (runtime.restart?.status === 'running') return 'A restart is already running.';
    if (runtime.restartCooldownReadRetryNeeded) return 'Restart cooldown storage is unavailable';
    const cooldownRemaining = restartCooldownRemaining();
    if (runtime.restartCooldownCheckpointNeeded || runtime.restartCooldownCheckpoint) {
        return 'Wait for restart cooldown storage to finish updating.';
    }
    if (runtime.restartCooldownError && (!Number.isFinite(runtime.lastRestartAt) ||
        runtime.restartCooldownPersistedRemainingMs > 0 || cooldownRemaining > 0)) {
        return runtime.restartCooldownError;
    }
    if (cooldownRemaining > 0) return 'Restart is limited to once every 10 minutes.';
    if (restartPushActive()) return 'Stop active SolaX push control before restarting.';
    if (!restartTelemetryFresh()) return 'Fresh online telemetry confirming the inverter is On is required.';
    return null;
}
function restartAcknowledgeBlockReason() {
    if (!runtime.restartJournalBlocked) return null;
    if (runtime.restartJournalTargetMismatch) return 'Restore the original SolaX host and unit before acknowledging this journal.';
    if (!restartTarget()) return 'SolaX client target is unavailable; restart the node first.';
    if (runtime.busy) return 'Wait for the current SolaX poll to finish.';
    if (!restartTelemetryFresh()) return 'Fresh telemetry confirming the inverter is On is required.';
    return null;
}
function restartPushActive() {
    return hasLease() && runtime.lastCommand?.watts < 0 ||
        runtime.state.remoteMode === 1 && runtime.state.targetW < 0 && restartTelemetryFresh();
}
function restartCanStart() {
    return restartBlockReason() === null;
}
function restartCanAcknowledge() {
    return Boolean(restartTarget() && runtime.restartJournalBlocked && !runtime.restartJournalTargetMismatch &&
        !runtime.busy && restartTelemetryFresh());
}

async function saveRestartJournal(phase, storageLocked = false, result, allowStopped = false, preserveOffSentAt = false) {
    const started = ioClock();
    try {
        const target = restartTarget();
        if (!target) throw Error('SolaX client target is unavailable; restart is blocked until the node is restarted');
        if (runtime.restartJournal && (runtime.restartJournal.host !== target.host || runtime.restartJournal.unit !== target.unit)) {
            throw Error('Restart journal target does not match the captured SolaX client');
        }
        const journal = { phase, offSentAt: phase === 'off-sent' && !preserveOffSentAt ? Date.now()
            : runtime.restartJournal?.offSentAt ?? Date.now(), lastRestartAt: runtime.lastRestartAt,
            host: target.host, unit: target.unit };
        if (phase === 'on-attempted') {
            journal.onAttemptedBootId = runtime.restartJournal?.phase === 'on-attempted'
                ? runtime.restartJournal.onAttemptedBootId : runtime.systemBootId ?? null;
            journal.onAttemptedUptime = runtime.restartJournal?.phase === 'on-attempted'
                ? runtime.restartJournal.onAttemptedUptime : solaxOs.uptime();
        }
        const outcome = restartJournalOutcome(phase);
        if (outcome) journal.outcome = outcome;
        if (phase === 'on-confirmed' && result && ['done', 'failed'].includes(result.status) &&
            typeof result.message === 'string') {
            journal.result = { status: result.status, message: result.message.slice(0, 256) };
        }
        try {
            if (storageLocked) await writeAtomicJsonRaw(restartFile, journal, allowStopped);
            else await writeAtomicJson(restartFile, journal, undefined, allowStopped);
        }
        catch (error) {
            if (error.atomicRenameCompleted) {
                runtime.restartJournal = journal;
                runtime.restartJournalSyncPending = true;
            }
            throw error;
        }
        runtime.restartJournal = journal;
        runtime.restartJournalSyncPending = false;
    } finally { reportSlowConfig('restart journal save', started); }
}

function restartJournalOutcome(phase) {
    if (!['off-sent', 'on-attempted'].includes(phase)) return null;
    const outcome = {};
    const failure = runtime.restart?.failure;
    if (failure && typeof failure.step === 'string' && typeof failure.error === 'string') {
        outcome.failure = { step: failure.step.slice(0, 256), error: failure.error.slice(0, 256) };
    }
    if (runtime.restart?.offTimedOut === true) outcome.offTimedOut = true;
    if (phase === 'on-attempted' && runtime.restart?.onTimedOut === true) outcome.onTimedOut = true;
    return Object.keys(outcome).length ? outcome : null;
}

function checkpointRestartOutcome(phase) {
    if (runtime.restartOutcomeCheckpoint) return runtime.restartOutcomeCheckpoint;
    if (runtime.restartOutcomeCheckpointNeeded && ioClock() < (runtime.restartOutcomeCheckpointRetryAt ?? 0)) return;
    const checkpoint = saveRestartJournal(phase, false, undefined, true, phase === 'off-sent')
        .then(() => {
            runtime.restartOutcomeCheckpointNeeded = false;
            runtime.restartOutcomeCheckpointRetryAt = null;
        })
        .catch(error => {
            runtime.restartOutcomeCheckpointNeeded = true;
            runtime.restartOutcomeCheckpointRetryAt = ioClock() + restartCooldownRetryMs;
            node.warn(`SolaX restart outcome save: ${error.message}`);
        })
        .finally(() => {
            if (runtime.restartOutcomeCheckpoint === checkpoint) runtime.restartOutcomeCheckpoint = null;
        });
    runtime.restartOutcomeCheckpoint = checkpoint;
    return checkpoint;
}

function retryRestartOutcomeCheckpoint() {
    if (!runtime.restartOutcomeCheckpointNeeded || runtime.restartOutcomeCheckpoint ||
        ioClock() < (runtime.restartOutcomeCheckpointRetryAt ?? 0)) return;
    const phase = runtime.restartJournal?.phase;
    if (!['off-sent', 'on-attempted'].includes(phase)) {
        runtime.restartOutcomeCheckpointNeeded = false;
        runtime.restartOutcomeCheckpointRetryAt = null;
        return;
    }
    return checkpointRestartOutcome(phase);
}

async function saveRestartCooldown(at, remainingMs = SOLAX_RESTART_LIMIT_MS,
    lastRestartUptime = solaxOs.uptime(), storageLocked = false) {
    const persistedRemainingMs = Math.max(0, Math.min(SOLAX_RESTART_LIMIT_MS, remainingMs));
    const write = () => writeAtomicJsonRaw(cooldownFile, { lastRestartAt: at, lastRestartBootId: runtime.systemBootId ?? null,
        lastRestartUptime,
        remainingMs: persistedRemainingMs });
    if (storageLocked) await write();
    else await serializeStorage(write);
    runtime.restartCooldownPersistedRemainingMs = persistedRemainingMs;
    runtime.restartCooldownError = null;
}

function persistRestartCooldownBaseline() {
    const until = runtime.restartCooldownUntilMonotonic;
    if (!Number.isFinite(until)) return;
    const remaining = Math.max(0, Math.min(SOLAX_RESTART_LIMIT_MS, until - ioClock()));
    if (remaining > 0) {
        runtime.lastRestartAt = Math.max(runtime.lastRestartAt ?? -Infinity,
            Date.now() - SOLAX_RESTART_LIMIT_MS + remaining);
    }
}

async function clearRestartJournal(beforeUnlink = () => true, terminalPhase = 'on-confirmed', result) {
    try {
        return await serializeStorage(async () => {
            if (runtime.restartJournal && !restartTargetMatchesJournal()) {
                runtime.restartJournalBlocked = true;
                runtime.restartJournalTargetMismatch = true;
                runtime.restartControlPaused = true;
                runtime.restartRequestError = 'Restore the original SolaX host and unit before resolving this journal.';
                return false;
            }
            if (Number.isFinite(runtime.lastRestartAt)) {
                persistRestartCooldownBaseline();
                try { await saveRestartCooldown(runtime.lastRestartAt, restartCooldownRemaining(), solaxOs.uptime(), true); }
                catch (error) {
                    node.warn(`SolaX restart journal resolution: ${error.message}`);
                    return false;
                }
            }
            if (runtime.stopped || !beforeUnlink()) return false;
            try { await saveRestartJournal(terminalPhase, true, result); }
            catch (error) {
                node.warn(`SolaX restart journal clear: ${error.message}`);
                return false;
            }
            if (runtime.stopped) return false;
            beforeUnlink();
            return true;
        });
    } catch (error) {
        if (!runtime.stopped) node.warn(`SolaX restart journal resolution: ${error.message}`);
        return false;
    }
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
    retryRestartCooldownRead();
    retryRestartCooldownCheckpoint();
    const at = Date.now();
    const stale = telemetryStale();
    const configured = Boolean(runtime.client);
    let status = runtime.publishedStatus;
    const cooldownRemaining = restartCooldownRemaining();
    const restartLimited = cooldownRemaining > 0 ||
        Boolean(runtime.restartCooldownError && !Number.isFinite(runtime.lastRestartAt));
    const restart = runtime.restart ? { status: runtime.restart.status, step: runtime.restart.step,
        message: ['running', 'failed'].includes(runtime.restart.status)
            ? runtime.restart.message || runtime.restartRequestError || runtime.restartCooldownError || null
            : runtime.restartRequestError || runtime.restartCooldownError || runtime.restart.message || null } : {
        status: 'idle', step: null, message: runtime.restartRequestError || runtime.restartCooldownError || null
    };
    const restartRequestError = runtime.restartRequestError || null;
    const restartRecoveryPending = Boolean(runtime.restartRecoveryPending);
    const restartJournalBlocked = Boolean(runtime.restartJournalBlocked);
    const restartCanStartNow = restartCanStart();
    const restartCanAcknowledgeNow = restartCanAcknowledge();
    const restartBlockReasonNow = restartBlockReason();
    const restartAcknowledgeBlockReasonNow = restartAcknowledgeBlockReason();
    const changed = !status || runtime.publishedState !== runtime.state || status.mode !== runtime.mode ||
        status.lastCommand !== runtime.lastCommand || status.previewW !== runtime.previewW || status.stale !== stale ||
        status.configured !== configured || status.error !== runtime.configError ||
        status.restart?.status !== restart.status || status.restart?.step !== restart.step ||
        status.restart.message !== restart.message || status.restartRequestError !== restartRequestError ||
        status.restartLimited !== restartLimited ||
        status.restartRecoveryPending !== restartRecoveryPending || status.restartJournalBlocked !== restartJournalBlocked ||
        status.restartCanStart !== restartCanStartNow || status.restartCanAcknowledge !== restartCanAcknowledgeNow ||
        status.restartBlockReason !== restartBlockReasonNow ||
        status.restartAcknowledgeBlockReason !== restartAcknowledgeBlockReasonNow;
    if (changed) {
        status = { ...runtime.state, mode: runtime.mode, lastCommand: runtime.lastCommand,
            previewW: runtime.previewW, stale, configured, error: runtime.configError, restart, restartLimited,
            restartRequestError, restartRecoveryPending,
            restartJournalBlocked,
            restartCanStart: restartCanStartNow,
            restartCanAcknowledge: restartCanAcknowledgeNow,
            restartBlockReason: restartBlockReasonNow,
            restartAcknowledgeBlockReason: restartAcknowledgeBlockReasonNow,
            restartAvailableAt: Number.isFinite(runtime.lastRestartAt)
                ? at + restartCooldownRemaining() : null,
            deliveredW: solaxDeliveredW({ ...runtime.state, stale }) };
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
            const restartPaused = runtime.restart?.status === 'running' || runtime.restartControlPaused;
            const current = status.online && !status.stale && runtime.decisionMode === runtime.mode && !restartPaused;
            const grid = current && runtime.decision?.grid !== undefined ? runtime.decision.grid : flow.get('solaxGrid');
            const decision = current
                ? runtime.decision : { watts: null, reason: restartPaused ? 'restart control paused'
                    : runtime.mode !== 'On' ? `control ${runtime.mode}`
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
        await runtime.historyWrite;
        payload.points = await solaxReadHistory(fs.promises, historyDir, date, warning => node.warn(warning));
    } catch (error) {
        node.warn(`SolaX history read: ${error.message}`);
        payload.error = 'Could not read SolaX history.';
    }

    if (!runtime.stopped) node.send({ ...msg, topic: 'solax-history-result', payload });
    return;
}

if (msg.topic === 'solax-restart-ack-ui') {
    runtime.restartRequestError = null;
    if (msg.payload?.confirmed !== true) runtime.restartRequestError = 'Confirm that you verified the inverter is On.';
    else if (runtime.busy) runtime.restartRequestError = 'Wait for the current SolaX poll to finish.';
    else if (!runtime.restartJournalBlocked) runtime.restartRequestError = 'There is no blocked restart journal to acknowledge.';
    else if (runtime.restartJournalTargetMismatch) {
        runtime.restartRequestError = 'Restore the original SolaX host and unit before acknowledging this journal.';
    } else if (!restartTarget()) {
        runtime.restartRequestError = 'SolaX client target is unavailable; restart the node before acknowledging this journal.';
    } else if (!restartTelemetryFresh()) {
        runtime.restartRequestError = 'Fresh telemetry confirming the inverter is On is required.';
    } else {
        const target = restartTarget();
        const currentJournal = readRestartJournal(target.host, target.unit);
        if (currentJournal.targetMismatch) {
            runtime.restartJournalTargetMismatch = true;
            runtime.restartRequestError = 'Restore the original SolaX host and unit before acknowledging this journal.';
        } else if (currentJournal.readFailure) {
            runtime.restartRequestError = 'The restart journal could not be reread; automatic recovery remains blocked.';
        } else {
            runtime.busy = true;
            try {
                const previousCooldownUntil = runtime.restartCooldownUntilMonotonic;
                const cooldownNow = ioClock();
                const previousCooldownActive = Number.isFinite(previousCooldownUntil) && previousCooldownUntil > cooldownNow;
                const persistedCooldownBaseline = previousCooldownActive
                    ? now - SOLAX_RESTART_LIMIT_MS + previousCooldownUntil - cooldownNow : now;
                runtime.lastRestartAt = Math.max(runtime.lastRestartAt ?? -Infinity,
                    currentJournal.journal?.lastRestartAt ?? now, persistedCooldownBaseline);
                setRestartCooldownDeadline(runtime.lastRestartAt, now);
                if (previousCooldownActive) {
                    runtime.restartCooldownUntilMonotonic = Math.max(previousCooldownUntil,
                        runtime.restartCooldownUntilMonotonic);
                }
                let telemetryExpiredBeforeClear = false;
                if (!await clearRestartJournal(() => {
                    telemetryExpiredBeforeClear = !restartTelemetryFresh();
                    return !telemetryExpiredBeforeClear;
                })) runtime.restartRequestError = telemetryExpiredBeforeClear
                    ? 'Fresh telemetry confirming the inverter is On expired before the restart journal was cleared.'
                    : 'Could not clear the restart journal.';
                else {
                    runtime.restartRequestError = null;
                    runtime.restartJournalBlocked = false;
                    runtime.restartJournalTargetMismatch = false;
                    runtime.restartRecoveryPending = false;
                    runtime.restartControlPaused = telemetryExpiredBeforeClear || !restartTelemetryFresh();
                    runtime.restartControlPauseSequence = runtime.restartControlPaused ? runtime.telemetrySequence : null;
                    runtime.restart = { status: 'done', phase: 'complete', step: 'operator verified inverter On', command: null,
                        message: runtime.restartControlPaused
                            ? 'Operator verified the inverter is On; acknowledgement was saved and control remains paused until fresh telemetry'
                            : 'Operator verified the inverter is On; the unreadable restart journal was cleared' };
                    node.log('SolaX restart: operator verified inverter On and cleared the unreadable journal');
                }
            } finally { runtime.busy = false; }
        }
    }
    publish();
    return;
}

if (msg.topic === 'solax-restart-ui') {
    runtime.restartRequestError = null;
    const blockReason = restartBlockReason();
    if (msg.payload?.confirmed !== true) runtime.restartRequestError = 'Confirm the inverter restart first.';
    else if (blockReason) runtime.restartRequestError = blockReason;
    else {
        runtime.busy = true;
        try {
            const restartStartedAt = Date.now();
            const restartStartedMonotonic = ioClock();
            const restartStartedUptime = solaxOs.uptime();
            const candidateLastRestartAt = Math.max(runtime.lastRestartAt ?? -Infinity, restartStartedAt);
            try {
                await saveRestartCooldown(candidateLastRestartAt, SOLAX_RESTART_LIMIT_MS, restartStartedUptime);
            } catch (error) {
                if (error.atomicRenameCompleted) {
                    runtime.lastRestartAt = candidateLastRestartAt;
                    runtime.restartCooldownUntilMonotonic = Math.max(runtime.restartCooldownUntilMonotonic ?? -Infinity,
                        restartStartedMonotonic + SOLAX_RESTART_LIMIT_MS);
                    runtime.restartCooldownError = 'Restart cooldown storage is unavailable';
                }
                throw error;
            }
            runtime.restartCooldownError = null;
            runtime.lastRestartAt = candidateLastRestartAt;
            runtime.restartCooldownUntilMonotonic = restartStartedMonotonic + SOLAX_RESTART_LIMIT_MS;
            if (runtime.stopped) runtime.restartRequestError = 'SolaX stopped before the restart began.';
            else if (!restartTelemetryFresh()) {
                runtime.restartRequestError = 'Fresh telemetry confirming the inverter is On is required to restart.';
            } else {
                runtime.restart = solaxRestartBegin(ioClock());
                runtime.restartRequestError = null;
                runtime.restartControlPaused = false;
                node.log('SolaX restart: requested');
            }
        } catch (error) {
            runtime.restartRequestError = 'Could not persist the restart cooldown';
            node.warn(`SolaX restart cooldown save: ${error.message}`);
        } finally { runtime.busy = false; }
    }
    publish();
    if (runtime.restartRequestError) return;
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
        const started = ioClock();
        const saveSequence = runtime.controlModeSaveSequence = (runtime.controlModeSaveSequence ?? 0) + 1;
        try {
            try { await saveControlMode(mode); }
            finally { reportSlowConfig('save', started); }
            if (saveSequence === runtime.controlModeSaveSequence) {
                runtime.mode = mode;
                if (mode !== 'Test') runtime.previewW = null;
                runtime.configError = null;
            }
        } catch (error) {
            if (saveSequence === runtime.controlModeSaveSequence) {
                runtime.configError = error.atomicRollbackFailed
                    ? 'SolaX setting persistence is uncertain; verify the saved mode before relying on Node-RED restart'
                    : mode === 'On' ? 'Could not save SolaX setting'
                    : `SolaX is ${mode} now, but could not save the setting for restart`;
            }
            node.warn(`${runtime.configError || 'Could not save an outdated SolaX setting'}: ${error.message}`);
        }
    }
    publish();
}

if (!runtime.client || runtime.busy || (ioClock() < (runtime.nextMonotonic ?? 0) && msg.topic !== 'solax-ui' &&
    msg.topic !== 'solax-restart-ui' && runtime.restart?.status !== 'running' && !runtime.restartControlPaused)) {
    if (msg.topic !== 'solax-ui') publish();
    return;
}
runtime.busy = true;
let settlePoll;
const pollWork = new Promise(resolve => { settlePoll = resolve; });
runtime.pollWork = pollWork;
const exchange = (fc, address, count, watts) => {
    if (runtime.stopped) throw Error('SolaX node stopped');
    return runtime.client.exchange(solaxRequest(fc, address, count, watts));
};
let releaseAttempted = false;
async function write(watts) {
    if (runtime.stopped) return;
    if (watts !== null && (!telemetryFresh() || runtime.mode !== 'On')) {
        runtime.decision = { ...runtime.decision, watts: null,
            reason: !telemetryFresh() ? 'stale telemetry before control write' : 'control is not On' };
        return;
    }
    if (watts === null) releaseAttempted = true;
    node.log(`SolaX write attempt ${watts === null ? 'release' : `${watts} W`}`);
    try { await exchange(16, SOLAX_WRITE_ADDRESS, SOLAX_WRITE_COUNT, watts); }
    finally {
        // A lost acknowledgement may still leave a lease. Bound release retries from the end of the attempt.
        if (watts !== null) {
            runtime.leaseUntil = Date.now() + SOLAX.leaseS * 1000;
            runtime.leaseUntilMonotonic = ioClock() + SOLAX.leaseS * 1000;
        }
    }
    if (watts === null) {
        runtime.leaseUntil = 0;
        runtime.leaseUntilMonotonic = 0;
    }
    runtime.lastCommand = { watts, at: Date.now() };
}
function pauseRestartControl() {
    runtime.restartControlPaused = true;
    runtime.restartControlPauseSequence = runtime.telemetrySequence;
}
async function clearRecoveryJournal(result) {
    if (!runtime.restartRecoveryPending) return true;
    if (!await clearRestartJournal(() => true, 'on-confirmed', result)) return false;
    runtime.restartRecoveryPending = false;
    return true;
}
async function advanceRestart(runMode, observedAt = ioClock()) {
    const previous = runtime.restart;
    const next = solaxRestartTransition(previous, { type: 'tick', runMode, observedAt }, ioClock());
    const stateChanged = next.phase !== previous.phase || next.status !== previous.status;
    let shouldPublish = stateChanged;
    let journalCleared = false;
    const onConfirmed = ['wait-on', 'recovery-delay'].includes(previous.phase) && [2, 20, 9].includes(runMode) &&
        next.status !== 'running';
    if (onConfirmed) {
        const hadPendingJournal = runtime.restartRecoveryPending;
        if (!await clearRecoveryJournal(next)) {
            runtime.restart = { ...next, status: 'failed', journalClearFailed: true,
                message: next.onTimedOut
                    ? 'System On was confirmed after the verification timeout, but the restart journal could not be cleared'
                    : 'System On was confirmed, but the restart journal could not be cleared' };
            pauseRestartControl();
            shouldPublish = true;
            if (runtime.restartJournal?.phase === 'on-attempted') {
                await checkpointRestartOutcome('on-attempted');
            }
        } else {
            runtime.restart = next;
            journalCleared = hadPendingJournal;
            pauseRestartControl();
        }
    } else {
        runtime.restart = next;
        if (next.status === 'failed') pauseRestartControl();
        const journalPhase = runtime.restartJournal?.phase;
        if (['off-sent', 'on-attempted'].includes(journalPhase) &&
            (runtime.restartJournalSyncPending ||
                JSON.stringify(restartJournalOutcome(journalPhase)) !== JSON.stringify(runtime.restartJournal.outcome ?? null))) {
            await checkpointRestartOutcome(journalPhase);
        }
    }
    if (stateChanged) node.log(`SolaX restart: ${runtime.restart.step}`);
    if (shouldPublish) publish();
    return journalCleared;
}
function restartVerificationRemainingMs() {
    const journal = runtime.restartJournal;
    const currentUptime = solaxOs.uptime();
    if (typeof runtime.systemBootId !== 'string' || runtime.systemBootId.length === 0 ||
        journal?.onAttemptedBootId !== runtime.systemBootId || !Number.isFinite(journal.onAttemptedUptime) ||
        !Number.isFinite(currentUptime) || currentUptime < journal.onAttemptedUptime) return 180000;
    return Math.max(0, Math.min(180000, 180000 - (currentUptime - journal.onAttemptedUptime) * 1000));
}
async function resumeAfterObservedRecovery() {
    if (runtime.restartJournalBlocked || runtime.restartTargetMissing || runtime.restart?.status === 'running' ||
        !runtime.restartControlPaused ||
        runtime.telemetrySequence <= (runtime.restartControlPauseSequence ?? -1) ||
        !restartTelemetryFresh() ||
        ![2, 20, 9].includes(runtime.state.runMode)) return false;
    if (!restartTargetMatchesJournal()) {
        runtime.restartJournalBlocked = true;
        runtime.restartJournalTargetMismatch = Boolean(restartTarget() && runtime.restartJournal &&
            !restartTargetMatchesJournal());
        runtime.restartControlPaused = true;
        runtime.restart = { status: 'failed', phase: 'journal-error', step: 'validate recovery target', command: null,
            attempts: 0, startedAt: ioClock(), deadlineAt: null, failure: null,
            message: runtime.restartJournalTargetMismatch
                ? 'Restart journal belongs to a different SolaX host or unit; restore its configuration'
                : 'SolaX recovery target is unavailable; restart the node before continuing' };
        publish();
        return false;
    }
    const hadPendingJournal = runtime.restartRecoveryPending;
    const confirmedAfterTimeout = runtime.restart?.status === 'failed' && runtime.restart.phase === 'wait-on' &&
        runtime.restart.onTimedOut === true;
    const recoveryResolved = runtime.restart?.status === 'failed' &&
        (runtime.restart.recovery === true || runtime.restart.phase === 'journal-error' ||
            /turn it on locally if it is off|turn on from the inverter menu|restart journal could not be cleared|system on was not acknowledged or confirmed/i
                .test(runtime.restart.message || '') || confirmedAfterTimeout);
    const resolvedRestart = recoveryResolved ? { ...runtime.restart, phase: 'complete', command: null,
        message: confirmedAfterTimeout
            ? 'System On was confirmed after the verification timeout; restart remains marked failed'
            : 'System On confirmed; restart failure remains recorded' } : runtime.restart;
    if (!await clearRecoveryJournal(resolvedRestart)) {
        if (runtime.restart?.status === 'failed' && runtime.restart.phase === 'wait-on') {
            const message = runtime.restart.onTimedOut
                ? 'System On was confirmed after the verification timeout, but the restart journal could not be cleared'
                : 'System On was confirmed, but the restart journal could not be cleared';
            if (runtime.restart.message !== message || !runtime.restart.journalClearFailed) {
                runtime.restart = { ...runtime.restart, journalClearFailed: true, message };
                publish();
            }
        }
        return false;
    }
    if (runtime.telemetrySequence <= (runtime.restartControlPauseSequence ?? -1) || !restartTelemetryFresh()) return false;
    runtime.restartControlPaused = false;
    runtime.restartControlPauseSequence = null;
    node.log('SolaX restart: control resumed after inverter recovery');
    if (recoveryResolved) {
        runtime.restart = resolvedRestart;
        publish();
    }
    return hadPendingJournal;
}
async function driveRestartCommands() {
    if (runtime.restart?.status === 'running' && !runtime.restartRecoveryPending && !restartTarget()) {
        runtime.restartTargetMissing = true;
        runtime.restart = { ...runtime.restart, status: 'failed', phase: 'journal-error',
            step: 'validate restart target', command: null,
            failure: { step: 'validate restart target', error: 'captured SolaX client target is unavailable' },
            message: 'SolaX restart stopped because its existing client has no captured target; restart the node first' };
        pauseRestartControl();
        publish();
        return;
    }
    if (runtime.restartRecoveryPending && !restartTargetMatchesJournal()) {
        const target = restartTarget();
        runtime.restartJournalBlocked = true;
        runtime.restartJournalTargetMismatch = Boolean(target && runtime.restartJournal &&
            (target.host !== runtime.restartJournal.host || target.unit !== runtime.restartJournal.unit));
        runtime.restart = { status: 'failed', phase: 'journal-error', step: 'validate recovery target', command: null,
            attempts: 0, startedAt: ioClock(), deadlineAt: null, failure: null,
            message: runtime.restartJournalTargetMismatch
                ? 'Restart journal belongs to a different SolaX host or unit; restore its configuration'
                : 'SolaX recovery target is unavailable; restart the node before continuing' };
        runtime.restartControlPaused = true;
        publish();
        return;
    }
    const pending = runtime.restart;
    if (pending?.status === 'running' && !solaxRestartCommandAllowed(pending.phase, pending.command)) {
        runtime.restart = { ...pending, status: 'failed', step: 'validate restart command', command: null,
            failure: { step: 'validate restart command', error: 'unsupported phase/command pair' },
            message: 'Unsupported SolaX restart command; no register write was sent' };
        pauseRestartControl();
        publish();
        return;
    }
    while (!runtime.stopped && runtime.restart?.status === 'running' && runtime.restart.command) {
        const current = runtime.restart;
        let offJournalWasDurable = false;
        let onAttemptWasDurable = false;
        node.log(`SolaX restart: ${current.step} (attempt ${current.attempts + 1}/2)`);
        let journalSaveFailed = false;
        let journalFailurePhase = null;
        let skipCommand = false;
        try {
            if (current.phase === 'system-off' && current.attempts > 0 &&
                (!Number.isFinite(current.retryDeadlineAt) || ioClock() >= current.retryDeadlineAt)) {
                const retryDeadlineAt = Number.isFinite(current.retryDeadlineAt) ? current.retryDeadlineAt : ioClock();
                runtime.restart = { ...current, phase: 'wait-off', step: 'System Off retry window expired; wait for inverter state',
                    command: null, deadlineAt: retryDeadlineAt };
                skipCommand = true;
            }
            if (current.phase === 'system-off' && current.attempts > 0 &&
                !skipCommand && (!restartTelemetryFresh() || !Number.isFinite(runtime.restartOffAttemptTelemetrySequence) ||
                    runtime.telemetrySequence <= runtime.restartOffAttemptTelemetrySequence)) {
                runtime.restart = { ...current, phase: 'wait-off', step: 'verify inverter state before System Off retry',
                    command: null, deadlineAt: Number.isFinite(current.retryDeadlineAt) ? current.retryDeadlineAt : ioClock() };
                skipCommand = true;
            }
            if (!skipCommand && current.phase === 'system-off') {
                const hadDurableOffJournal = runtime.restartJournal?.phase === 'off-sent';
                offJournalWasDurable = hadDurableOffJournal;
                try {
                    await saveRestartJournal('off-sent');
                    runtime.restartRecoveryPending = true;
                } catch (error) {
                    if (hadDurableOffJournal) {
                        runtime.restartRecoveryPending = true;
                        runtime.restart = { ...current, phase: 'wait-off',
                            step: 'System Off retry was not sent; wait for inverter to stop', command: null,
                            attempts: 0, deadlineAt: Number.isFinite(current.retryDeadlineAt)
                                ? current.retryDeadlineAt : ioClock(),
                            failure: current.failure || { step: 'persist System Off retry journal',
                                error: error.code || error.message } };
                        skipCommand = true;
                    } else {
                        journalSaveFailed = true;
                        journalFailurePhase = current.phase;
                        if (error.atomicRenameCompleted) {
                            runtime.restartRecoveryPending = true;
                            if (await clearRestartJournal(() => true, 'off-not-sent')) runtime.restartRecoveryPending = false;
                            else if (runtime.stopped) {
                                try {
                                    await saveRestartJournal('off-not-sent', false, undefined, true);
                                    runtime.restartRecoveryPending = false;
                                } catch (rollbackError) {
                                    node.warn(`SolaX restart cancellation journal: ${rollbackError.message}`);
                                }
                            }
                        }
                        throw error;
                    }
                }
                if (!skipCommand && runtime.stopped) {
                    if (!offJournalWasDurable) {
                        try {
                            await saveRestartJournal('off-not-sent', false, undefined, true);
                            runtime.restartRecoveryPending = false;
                        } catch (error) {
                            node.warn(`SolaX restart cancellation journal: ${error.message}`);
                        }
                    }
                    break;
                }
                if (!skipCommand && current.phase === 'system-off' && current.attempts > 0 &&
                    (!Number.isFinite(current.retryDeadlineAt) || ioClock() >= current.retryDeadlineAt)) {
                    const retryDeadlineAt = Number.isFinite(current.retryDeadlineAt) ? current.retryDeadlineAt : ioClock();
                    runtime.restart = { ...current, phase: 'wait-off',
                        step: 'System Off retry window expired; wait for inverter state',
                        command: null, deadlineAt: retryDeadlineAt };
                    skipCommand = true;
                }
                if (!skipCommand && !restartTelemetryFresh()) {
                    if (current.attempts > 0) {
                        runtime.restart = { ...current, phase: 'wait-off',
                            step: 'System Off retry withheld; wait for inverter to stop',
                            command: null, deadlineAt: Number.isFinite(current.retryDeadlineAt)
                                ? current.retryDeadlineAt : ioClock() };
                    } else {
                        runtime.restart = { ...current, status: 'failed', command: null,
                            step: 'verify fresh telemetry before System Off',
                            failure: { step: 'verify fresh telemetry before System Off', error: 'telemetry expired' },
                            message: 'Run-mode telemetry expired; System Off was not sent' };
                        pauseRestartControl();
                        if (!await clearRestartJournal(() => true, 'off-not-sent')) {
                            runtime.restart = { ...runtime.restart,
                                message: 'Run-mode telemetry expired; System Off was not sent, and restart journal cleanup failed' };
                            if (runtime.stopped) {
                                try {
                                    await saveRestartJournal('off-not-sent', false, undefined, true);
                                    runtime.restartRecoveryPending = false;
                                } catch (error) {
                                    node.warn(`SolaX restart cancellation journal: ${error.message}`);
                                }
                            }
                        } else runtime.restartRecoveryPending = false;
                    }
                    skipCommand = true;
                }
            }
            if (!skipCommand) {
                if (current.phase === 'system-on' || current.phase === 'recovery-unlock' || current.phase === 'recovery-on') {
                    onAttemptWasDurable = runtime.restartJournal?.phase === 'on-attempted';
                    try {
                        if (runtime.restartJournal?.phase !== 'on-attempted') await saveRestartJournal('on-attempted');
                    }
                    catch (error) {
                        journalSaveFailed = true;
                        journalFailurePhase = current.phase;
                        if (error.atomicRenameCompleted) runtime.restartRecoveryPending = true;
                        throw error;
                    }
                    runtime.restartRecoveryPending = true;
                }
                if (runtime.stopped) {
                    if (!onAttemptWasDurable && runtime.restartJournal?.phase === 'on-attempted') {
                        try {
                            await saveRestartJournal('off-sent', false, undefined, true, true);
                            runtime.restartRecoveryPending = true;
                        } catch (error) {
                            node.warn(`SolaX restart cancellation journal: ${error.message}`);
                        }
                    }
                    break;
                }
                if (current.command === 'release') await write(null);
                else if (current.command === 'unlock' || current.command === 'recovery-unlock') {
                    await exchange(6, 0x00, 1, 2014);
                } else if (current.command === 'recovery-on') await exchange(6, 0x1c, 1, 1);
                else if (current.command === 'off') {
                    runtime.restartOffAttemptTelemetrySequence = runtime.telemetrySequence;
                    await exchange(6, 0x1c, 1, 0);
                }
                else if (current.command === 'on') await exchange(6, 0x1c, 1, 1);
                else throw Error('Unsupported SolaX restart command');
                if (runtime.stopped) break;
                const writeEvent = { type: 'write', phase: current.phase, ok: true };
                if (current.phase === 'system-on' || current.phase === 'recovery-on') {
                    writeEvent.verificationRemainingMs = restartVerificationRemainingMs();
                }
                runtime.restart = solaxRestartTransition(current, writeEvent, ioClock());
            }
        } catch (error) {
            if (journalSaveFailed && ['system-on', 'recovery-unlock', 'recovery-on'].includes(journalFailurePhase) &&
                !onAttemptWasDurable && runtime.restartJournal?.phase === 'on-attempted') {
                try {
                    await saveRestartJournal('off-sent', false, undefined, true, true);
                    runtime.restartRecoveryPending = true;
                } catch (rollbackError) {
                    node.warn(`SolaX restart attempt-marker rollback: ${rollbackError.message}`);
                }
            }
            reportProblem(error, 'SolaX restart write');
            runtime.restart = journalSaveFailed && ['system-on', 'recovery-unlock', 'recovery-on'].includes(journalFailurePhase)
                ? { ...current, status: 'failed', step: 'persist System On attempt journal', command: null,
                    failure: current.failure || { step: 'persist System On attempt journal', error: error.code || error.message },
                    message: `${['recovery-unlock', 'recovery-on'].includes(journalFailurePhase) ? 'Node-RED restart ' : ''}` +
                        `could not persist System On attempt; no ${['recovery-unlock', 'recovery-on'].includes(journalFailurePhase)
                            ? 'recovery' : 'System On'} write was sent; check the inverter and turn it On locally if it is Off` }
                : journalSaveFailed
                    ? { ...current, status: 'failed', command: null,
                    failure: { step: 'persist restart journal', error: error.code || error.message },
                    message: runtime.restartRecoveryPending
                        ? 'Could not sync restart journal; System Off was not sent and control remains paused'
                        : 'Could not persist restart journal; System Off was not sent' }
                    : solaxRestartTransition(current, { type: 'write', phase: current.phase,
                        ok: false, error: error.code || error.message,
                        ...(current.phase === 'system-on'
                            ? { verificationRemainingMs: restartVerificationRemainingMs() } : {}) }, ioClock());
            if (runtime.stopped && !journalSaveFailed && ['system-on', 'recovery-unlock', 'recovery-on'].includes(current.phase) &&
                runtime.restart?.status === 'running' && runtime.restart.attempts > current.attempts) {
                runtime.restart = { ...runtime.restart,
                    failure: { step: current.step, error: error.code || error.message } };
            }
        }
        const outcomePhase = runtime.restartJournal?.phase;
        if (['off-sent', 'on-attempted'].includes(outcomePhase) && runtime.restart?.failure &&
            JSON.stringify(restartJournalOutcome(outcomePhase)) !== JSON.stringify(runtime.restartJournal.outcome ?? null)) {
            await checkpointRestartOutcome(outcomePhase);
        }
        if (runtime.stopped) break;
        if (runtime.restart.phase !== current.phase || runtime.restart.status !== current.status) {
            node.log(`SolaX restart: ${runtime.restart.step}`);
        }
        if (runtime.restart.status === 'failed') pauseRestartControl();
        publish();
    }
}
async function driveRestartCommandsTracked() {
    const work = driveRestartCommands();
    runtime.restartCommandWork = work;
    try { await work; }
    finally { if (runtime.restartCommandWork === work) runtime.restartCommandWork = null; }
}
let recoveryJournalCleared = false;
let partialRunMode;
let partialRunModeAt;
let partialRunModeRequestAt;
try {
    if (runtime.restart?.status !== 'running' && runtime.restartOutcomeCheckpointNeeded)
        await retryRestartOutcomeCheckpoint();
    if (runtime.restart?.status === 'running') {
        await driveRestartCommandsTracked();
        if (runtime.stopped) return;
    }
    if (runtime.restart?.status !== 'running' && !runtime.restartControlPaused && hasLease() && runtime.mode !== 'On') {
        await write(null);
    }
    if (ioClock() < (runtime.nextMonotonic ?? 0)) {
        if (runtime.restart?.status === 'running') {
            const awaitingPostDelaySample = runtime.restart.phase === 'recovery-delay' &&
                ioClock() >= runtime.restart.deadlineAt &&
                (!Number.isFinite(runtime.stateMonotonicAt) || runtime.stateMonotonicAt < runtime.restart.deadlineAt);
            if (awaitingPostDelaySample) return;
            const observedRunMode = runtime.restart.phase === 'recovery-delay' && restartTelemetryFresh() &&
                Number.isFinite(runtime.stateMonotonicAt) && runtime.stateMonotonicAt >= runtime.restart.deadlineAt
                ? runtime.state.runMode : null;
            await advanceRestart(observedRunMode);
            await driveRestartCommandsTracked();
            if (runtime.stopped) return;
        }
        return;
    }
    runtime.nextMonotonic = runtime.nextMonotonic && ioClock() - runtime.nextMonotonic < SOLAX.cadenceMs
        ? runtime.nextMonotonic + SOLAX.cadenceMs : ioClock() + SOLAX.cadenceMs;
    const inputMonotonicAt = ioClock();
    partialRunModeRequestAt = inputMonotonicAt;
    const input = await exchange(4, 0, 0x26);
    partialRunMode = input[9];
    partialRunModeAt = ioClock();
    const inputAt = Date.now();
    const remote = await exchange(4, 0x100, 14);
    const holding = await exchange(3, 0x8b, 7);
    runtime.state = { ...solaxDecode(input, remote, holding), online: true, at: inputAt };
    runtime.stateMonotonicAt = inputMonotonicAt;
    runtime.telemetrySequence++;
    const last = runtime.lastCommand;
    const previousW = last && hasLease() &&
        runtime.state.remoteMode === 1 && runtime.state.targetW === last.watts ? last.watts : 0;
    const inputState = { mode: runtime.mode, now: Date.now(), grid: flow.get('solaxGrid'),
        state: runtime.state, floorBlocked: runtime.floorBlocked, previousW };
    runtime.floorBlocked = Boolean(solaxBatteryBlock(runtime.state, inputState.floorBlocked));
    // Keep the grid record and time the decision was evaluated against, for the minute log and history.
    runtime.decision = { ...solaxDecisionDetail(inputState), grid: inputState.grid, at: inputState.now };
    runtime.decisionMode = runtime.mode;
    const { watts } = runtime.decision;
    if (runtime.stopped) return;
    runtime.previewW = runtime.mode === 'Test'
        ? solaxDecision({ ...inputState, mode: 'On', previousW: runtime.previewW ?? 0, appliedW: previousW }) : null;
    if (runtime.restart?.status === 'running') {
        const waitingForPostDelaySample = runtime.restart.phase === 'recovery-delay' &&
            (!Number.isFinite(runtime.stateMonotonicAt) || runtime.stateMonotonicAt < runtime.restart.deadlineAt);
        if (!waitingForPostDelaySample) {
            let runMode = telemetryFresh() ? runtime.state.runMode : null;
            if (runtime.restart.phase === 'wait-off' && runtime.restart.attempts === 1 &&
                [2, 20, 9].includes(runMode) && (!Number.isFinite(runtime.restartOffAttemptTelemetrySequence) ||
                    runtime.telemetrySequence <= runtime.restartOffAttemptTelemetrySequence)) runMode = null;
            recoveryJournalCleared = await advanceRestart(runMode, partialRunModeAt);
            await driveRestartCommandsTracked();
        }
    }
    recoveryJournalCleared = await resumeAfterObservedRecovery() || recoveryJournalCleared;
    const restartPaused = runtime.restart?.status === 'running' || runtime.restartControlPaused;
    runtime.restartHypotheticalDecision = restartPaused ? runtime.decision : null;
    if (restartPaused) runtime.decision = { ...runtime.decision, watts: null, reason: 'restart control paused' };
    if (!restartPaused && !recoveryJournalCleared && watts !== null) await write(watts);
    if (!restartPaused && !recoveryJournalCleared && !runtime.stopped && hasLease() && (runtime.mode !== 'On' || watts === null))
        await write(null);
    runtime.failures = 0;
} catch (error) {
    if (!runtime.stopped) {
        reportProblem(error, 'SolaX communication');
        if (runtime.state.online !== false) runtime.state = { ...runtime.state, online: false };
        runtime.failures++;
        if (runtime.restart?.status === 'running') {
            const partialRunModeAge = Number.isFinite(partialRunModeRequestAt)
                ? ioClock() - partialRunModeRequestAt : Infinity;
            const partialRunModeIsUsable = Number.isFinite(partialRunModeRequestAt) && partialRunModeAge >= 0 &&
                partialRunModeAge <= SOLAX.staleMs && Number.isInteger(partialRunMode);
            const partialOffConfirmed = runtime.restart.phase === 'wait-off' && [0, 3].includes(partialRunMode);
            const observedRunMode = partialRunModeIsUsable && (partialOffConfirmed ||
                runtime.restart.phase === 'wait-on' || runtime.restart.phase === 'recovery-delay' &&
                    partialRunModeAt >= runtime.restart.deadlineAt) ? partialRunMode : null;
            const deferUntilPostDelaySample = runtime.restart.phase === 'recovery-delay' &&
                ioClock() >= runtime.restart.deadlineAt && Number.isFinite(partialRunModeRequestAt) &&
                partialRunModeRequestAt < runtime.restart.deadlineAt;
            if (!deferUntilPostDelaySample) {
                await advanceRestart(observedRunMode, partialRunModeAt);
                await driveRestartCommandsTracked();
                if (runtime.stopped) return;
            }
        }
        runtime.nextMonotonic = ioClock() + SOLAX.cadenceMs * (runtime.restart?.status === 'running'
            ? 1 : Math.min(6, runtime.failures));
        if (hasLease() && !releaseAttempted && runtime.restart?.status !== 'running' && !runtime.restartControlPaused) {
            try { await write(null); }
            catch (releaseError) { reportProblem(releaseError, 'SolaX release failed; relying on lease'); }
        }
    }
} finally {
    runtime.busy = false;
    settlePoll();
    if (runtime.pollWork === pollWork) runtime.pollWork = null;
    publish();
}
