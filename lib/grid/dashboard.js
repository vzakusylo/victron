function gridDashboardOutput(previous, before, after, command, wallNow, tolerance) {
    let read = previous?.read ?? null;
    if (before?.phase === 'reading' && before.reading) {
        const { value, error } = before.reading;
        read = Number.isFinite(value)
            ? { value, state: Math.abs(value - before.value) <= tolerance ? 'Match' : 'Mismatch' }
            : { value: null, state: 'Read failed', error };
    }
    if (command && command.payload !== before?.value) read = null;
    return {
        value: after.value ?? null,
        sentAt: command ? wallNow : previous?.sentAt ?? null,
        phase: after.phase ?? 'not sent',
        fault: after.fault ?? '',
        read
    };
}

function gridDashboardReason(decision, waiting, cache) {
    if (waiting) return waiting;
    const flags = decision?.limitFlags || [];
    if (!flags.length) return 'Tariff and charge schedule';
    if (cache?.flags?.length === flags.length && cache.flags.every((flag, i) => Object.is(flag, flags[i]))) {
        return cache.reason;
    }
    const reason = flags.join(' / ');
    if (cache) {
        cache.flags = [...flags];
        cache.reason = reason;
    }
    return reason;
}

function gridDashboardSnapshot(decision, waiting, arrivals, outputs, feedbackAlerts, health, cache, sensorCache) {
    return {
        decision: decision?.windowName ?? 'Waiting',
        reason: cache ? gridDashboardReason(decision, waiting, cache)
            : waiting || (decision?.limitFlags?.length ? decision.limitFlags.join(' / ') : 'Tariff and charge schedule'),
        targets: decision ? [decision.finalChargeCurrent, decision.finalGridSetpoint, decision.gridCurrentLimitA] : null,
        ...(decision?.lineVoltage ? { lineVoltage: decision.lineVoltage } : {}),
        arrivals: Object.values(SENSOR_KEYS).map(key =>
            (sensorCache && Object.hasOwn(sensorCache, key) ? sensorCache[key].at : arrivals?.[key]) ?? null),
        outputs,
        safeMode: 'not implemented',
        feedbackAlerts,
        heartbeatAlerts: health?.alerts ?? 0,
        cadenceMs: health?.intervalP95Ms ?? null,
        lagMs: health?.lagP95Ms ?? null
    };
}

function gridOsloDay(now) {
    const parts = new Intl.DateTimeFormat('en', {
        timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(now);
    return `${parts.find(part => part.type === 'year').value}-${parts.find(part => part.type === 'month').value}-${parts.find(part => part.type === 'day').value}`;
}

function gridDailyFeedbackAlerts(previous, now, increment, day = gridOsloDay(now)) {
    const sameDay = previous?.day === day;
    const count = (sameDay ? previous.count : 0) + increment;
    const total = (Number.isFinite(previous?.total) ? previous.total : previous?.count ?? 0) + increment;
    return { day, count, total };
}

function gridDashboardStatus(previous, snapshot, now, wallNow) {
    if (previous && now - previous.at < 2000) return { state: previous, message: null };
    if (typeof snapshot === 'function') snapshot = snapshot();
    // Timestamps of actual input arrivals and queued writes are part of the snapshot;
    // wall time itself isn't. The browser ages the last reported arrivals.
    const signature = JSON.stringify(snapshot);
    if (previous?.signature === signature) return { state: previous, message: null };
    return { state: { at: now, signature }, message: { payload: { ...snapshot, reportedAt: wallNow } } };
}
