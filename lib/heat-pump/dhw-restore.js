//! Read-only observer of the existing DHW restore and dispatcher.
function beginDhwRestore(heat, restoreMode, canRestore = true) {
    if (!featureEnabled('dhw-restore-status')) return null;
    const targets = {
        'valve:1': { value: false },
        'hp:132': { value: true },
        ...(heat && { 'hp:133': { value: heat.p23 }, 'hp:134': { value: heat.p24 } }),
        ...(restoreMode && { 'hp:2': { value: 'mute' } })
    };
    if (!canRestore) for (const target of Object.values(targets)) target.status = 'not attempted';
    const attempt = { at: now, deadline: now + hpArbiter.leaseMs + VERIFY_MS, targets };
    flow.set('dhwRestore', attempt);
    return attempt;
}

function trackDhwRestore(attempt, item) {
    const target = attempt?.targets[item.role + ':' + item.dps];
    if (!target) return item;
    target.queued = true;
    return { ...item, dhwRestoreAt: attempt.at };
}

function dispatchDhwRestore(item, at) {
    if (item.dhwRestoreAt === undefined) return null;
    const attempt = flow.get('dhwRestore');
    const target = attempt?.targets[item.role + ':' + item.dps];
    if (attempt?.at !== item.dhwRestoreAt || !target || target.status) return null;
    target.sentAt = at;
    target.resource = writeResource(item);
    target.generation = item.modeGeneration;
    const lease = target.resource ? context.get(HP_LEASE_KEYS[target.resource]) : null;
    target.deadline = at + VERIFY_MS;
    target.leaseUntil = lease?.until;
    flow.set('dhwRestore', attempt);
    return () => {
        if (flow.get('dhwRestore')?.at === attempt.at) dhwRestoreView(Date.now());
    };
}

function supersedeDhwRestore(resource, lease) {
    if (!lease || !featureEnabled('dhw-restore-status')) return;
    const attempt = flow.get('dhwRestore');
    if (!attempt) return;
    for (const target of Object.values(attempt.targets)) {
        if (!target.status && target.resource === resource && target.generation === lease.generation) {
            target.superseded = true;
        }
    }
    flow.set('dhwRestore', attempt);
}

function dhwRestoreView(at) {
    const attempt = flow.get('dhwRestore');
    if (!featureEnabled('dhw-restore-status')) {
        if (attempt) flow.set('dhwRestore', null);
        return null;
    }
    if (!attempt) return null;
    const devices = flow.get('heatPump') || {};
    for (const [key, target] of Object.entries(attempt.targets)) {
        if (target.status) continue;
        if (target.queued) {
            if (target.sentAt !== undefined) {
                if (at >= target.deadline) target.status = 'failed';
            } else if (at >= attempt.deadline && !(context.get('queue') || []).some(item =>
                item.dhwRestoreAt === attempt.at && item.role + ':' + item.dps === key)) {
                target.status = 'not sent';
            }
            continue;
        }
        const [role, dp] = key.split(':');
        const dev = devices[role];
        const seen = dev?.dpObservedAt?.[dp];
        const actual = dev?.dps?.[dp];
        // A verified no-op needs a recent matching per-DP sample, not the merged cache age.
        if (seen >= attempt.at - VERIFY_MS && seen <= Math.min(at, attempt.deadline) &&
            freshAutomationDevice(dev, at) && dhwRestoreMatches(dp, actual, target.value)) {
            target.status = 'confirmed';
        } else if (at >= attempt.deadline) target.status = 'failed';
    }
    flow.set('dhwRestore', attempt);
    const status = (...keys) => {
        const states = keys.filter(key => attempt.targets[key]).map(key => attempt.targets[key].status);
        if (!states.length) return null;
        if (states.every(state => state === 'not attempted')) return 'not attempted';
        if (states.includes('failed')) return 'failed';
        if (states.includes('not sent')) return 'not sent';
        return states.every(state => state === 'confirmed') ? 'confirmed' : 'pending';
    };
    return { at: attempt.at, valve: status('valve:1'), curve: status('hp:132', 'hp:133', 'hp:134'), dp2: status('hp:2') };
}
