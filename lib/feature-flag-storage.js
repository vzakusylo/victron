//! @shared
// The journal is both the persistent state and the audit log.
const FEATURE_FLAG_JOURNAL_DIR = '/data/home/nodered/grid-control-logs';

function featureFlagJournal() {
    return FEATURE_FLAG_JOURNAL_DIR + '/feature-flags.jsonl';
}

async function syncFeatureFlagJournalDirectory() {
    let directory;
    try {
        directory = await flagFs.promises.open(FEATURE_FLAG_JOURNAL_DIR, 'r');
        await directory.sync();
    } catch (error) {
        if (flagProcess.platform !== 'win32' || !['EISDIR', 'EPERM', 'EINVAL'].includes(error.code)) throw error;
    } finally {
        if (directory) await directory.close();
    }
}

async function requireNoPendingFeatureFlagCommit() {
    try { await flagFs.promises.access(featureFlagJournal() + '.committing'); }
    catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    throw new Error('Unconfirmed feature flag journal commit; repair the journal before restoring flags.');
}

async function markFeatureFlagCommit(path) {
    const marker = await flagFs.promises.open(path, 'wx', 0o600);
    await marker.close();
    await syncFeatureFlagJournalDirectory();
}

async function appendFeatureFlag(previous, record) {
    const fs = flagFs.promises;
    const journal = featureFlagJournal();
    const staged = journal + '.pending';
    const committing = journal + '.committing';
    await fs.mkdir(FEATURE_FLAG_JOURNAL_DIR, { recursive: true });
    try { await fs.unlink(staged); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const file = await fs.open(staged, 'wx', 0o600);
    try {
        await file.writeFile(previous + JSON.stringify(record) + '\n', 'utf8');
        await file.sync();
    } finally {
        await file.close();
    }
    // Keep restore fail-closed if a post-rename directory sync or close fails.
    await markFeatureFlagCommit(committing);
    await fs.rename(staged, journal);
    await syncFeatureFlagJournalDirectory();
    await fs.unlink(committing);
    try {
        await syncFeatureFlagJournalDirectory();
    } catch (error) {
        // The rejected change must remain blocked on restore even though rename succeeded.
        try { await markFeatureFlagCommit(committing); }
        catch (markerError) {
            throw new AggregateError([error, markerError],
                `${error.message}; could not persist the recovery marker: ${markerError.message}`);
        }
        throw error;
    }
}

function queueFeatureFlagOperation(operation) {
    const pending = global.get('featureFlagPending');
    const next = (pending ?? Promise.resolve()).then(operation);
    // Keep the queue usable after rejection; the original promise carries the error to the caller.
    global.set('featureFlagPending', next.catch(() => {}));
    return next;
}

function featureFlagJournalFailed() {
    global.set('featureFlags', {});
    global.set('featureFlagJournalHealth', 'unhealthy');
}

function featureFlagJournalUnwritable(error) {
    return ['EROFS', 'EIO', 'ENOSPC'].includes(error?.code) ||
        (Array.isArray(error?.errors) && error.errors.some(featureFlagJournalUnwritable));
}

function failFeatureFlagWrite(error, id, now) {
    featureFlagJournalFailed();
    const message = 'Feature flag change was not persisted: ' + error.message;
    global.set('featureFlagLastWriteError', { id, at: now, message });
    node.error(featureFlagJournalUnwritable(error) ? 'feature flag journal unwritable: ' + id : `${id}: ${message}`);
    throw new Error(message, { cause: error });
}

function featureFlagReasonValid(reason) {
    return typeof reason === 'string' && reason.trim().length > 0 && reason.length <= 500;
}

function requireHealthyFeatureFlagJournal() {
    if (global.get('featureFlagJournalHealth') !== 'healthy') {
        throw new Error('Feature flag journal is not healthy; repair it and redeploy before changing flags.');
    }
}

async function readFeatureFlagJournal(allowMissing = false) {
    await requireNoPendingFeatureFlagCommit();
    try { return await flagFs.promises.readFile(featureFlagJournal(), 'utf8'); }
    catch (error) {
        if (allowMissing && error.code === 'ENOENT') return '';
        throw error;
    }
}

function parseFeatureFlagJournal(journal, registry) {
    const state = {};
    if (journal && !journal.endsWith('\n')) throw new Error('Incomplete feature flag journal record.');
    for (const line of journal.split('\n')) {
        if (!line) continue;
        const entry = JSON.parse(line);
        if (!entry || typeof entry.id !== 'string') throw new Error('Invalid feature flag journal record.');
        if (!Object.hasOwn(registry, entry.id)) continue;
        const previous = state[entry.id];
        const validDeployment = !previous && entry.enabled === false && Object.keys(entry).length === 3;
        const validChange = previous && entry.deployedAt === previous.deployedAt &&
            Number.isFinite(entry.changedAt) &&
            (entry.changedBy === 'owner' || entry.changedBy === 'mcp-token') &&
            featureFlagReasonValid(entry.reason) &&
            (!entry.enabled || entry.changedAt - entry.deployedAt >= FEATURE_FLAG_MONITORING_MS ||
                (entry.changedBy === 'owner' && entry.overrideEarly === true));
        if (!Number.isFinite(entry.deployedAt) || typeof entry.enabled !== 'boolean' || !(validDeployment || validChange)) {
            throw new Error('Invalid feature flag journal entry for ' + entry.id);
        }
        state[entry.id] = entry;
    }
    return state;
}

async function verifyFeatureFlagJournal(state, registry) {
    const journal = await readFeatureFlagJournal();
    const restored = parseFeatureFlagJournal(journal, registry);
    for (const id of Object.keys(registry)) {
        const saved = restored[id];
        const current = state[id];
        if (!saved) throw new Error('Missing feature flag deployment record for ' + id);
        const fields = Object.keys(saved);
        if (!current || fields.length !== Object.keys(current).length ||
            fields.some(field => !Object.hasOwn(current, field) || !Object.is(saved[field], current[field]))) {
            throw new Error('Feature flag journal does not match runtime state for ' + id);
        }
    }
    return journal;
}

function restoreFeatureFlags(now) {
    global.set('featureFlags', {});
    global.set('featureFlagJournalHealth', 'loading');
    return queueFeatureFlagOperation(async () => {
        try {
            const registry = featureRegistry();
            let journal = await readFeatureFlagJournal(true);
            const state = parseFeatureFlagJournal(journal, registry);
            for (const id of Object.keys(registry)) {
                if (state[id]) continue;
                const entry = { id, deployedAt: now, enabled: false };
                await appendFeatureFlag(journal, entry);
                journal += JSON.stringify(entry) + '\n';
                state[id] = entry;
            }
            global.set('featureFlags', state);
            global.set('featureFlagJournalHealth', 'healthy');
        } catch (error) {
            featureFlagJournalFailed();
            throw error;
        }
    });
}

async function setFeatureFlag(args, changedBy, now, overrideEarly = false) {
    if (!args || typeof args !== 'object' || Object.keys(args).length !== 3 ||
        !['id', 'enabled', 'reason'].every(key => Object.hasOwn(args, key))) {
        throw new Error('Expected exactly id, enabled and reason.');
    }
    const { id, enabled, reason } = args;
    const registry = featureRegistry();
    if (typeof id !== 'string' || !Object.hasOwn(registry, id)) throw new Error('Unknown feature flag.');
    if (typeof enabled !== 'boolean') throw new Error('Enabled must be a boolean.');
    if (enabled && registry[id].enableBlocked) throw new Error(registry[id].enableBlocked);
    if (!featureFlagReasonValid(reason)) throw new Error('Supply a reason of 1–500 characters.');
    if (changedBy !== 'owner' && changedBy !== 'mcp-token') throw new Error('Invalid feature flag actor.');
    requireHealthyFeatureFlagJournal();
    return queueFeatureFlagOperation(async () => {
        requireHealthyFeatureFlagJournal();
        const state = global.get('featureFlags');
        const previous = state[id];
        const failWrite = error => failFeatureFlagWrite(error, id, now);
        const journal = await verifyFeatureFlagJournal(state, registry).catch(failWrite);
        const early = enabled && now - previous.deployedAt < FEATURE_FLAG_MONITORING_MS;
        if (early && !(changedBy === 'owner' && overrideEarly === true)) {
            throw new Error('Cannot enable before 24 hours of monitoring without an owner dashboard override.');
        }
        if (previous.enabled === enabled) return state;
        const entry = { id, deployedAt: previous.deployedAt, enabled, changedAt: now, changedBy, reason: reason.trim() };
        if (early) entry.overrideEarly = true;
        await appendFeatureFlag(journal, entry).catch(failWrite);
        const next = { ...state, [id]: entry };
        if (global.get('featureFlagJournalHealth') === 'healthy') global.set('featureFlags', next);
        return next;
    });
}

function featureFlagReport(now) {
    return {
        journalHealth: global.get('featureFlagJournalHealth') ?? 'loading',
        lastWriteError: global.get('featureFlagLastWriteError') ?? null,
        flags: featureFlagList(global.get('featureFlags') ?? {}, now)
    };
}
