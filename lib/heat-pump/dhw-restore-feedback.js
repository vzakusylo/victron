//! @shared
function dhwRestoreMatches(dp, value, wanted) {
    if (dp === '132') return value === true || String(value) === '1';
    if (dp === '133' || dp === '134') {
        return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) &&
            Number(value) === wanted;
    }
    return value === wanted;
}

function observeDhwRestore(attempt, role, dps, at) {
    if (!attempt) return false;
    let confirmed = false;
    for (const [dp, value] of Object.entries(dps)) {
        const target = attempt.targets[role + ':' + dp];
        if (!target || target.status || target.superseded ||
            (target.queued ? target.sentAt === undefined || at < target.sentAt : at < attempt.at) ||
            at > (target.deadline ?? attempt.deadline) || (target.leaseUntil != null && at >= target.leaseUntil) ||
            !dhwRestoreMatches(dp, value, target.value)) continue;
        target.status = 'confirmed';
        confirmed = true;
    }
    return confirmed;
}
