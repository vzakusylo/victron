//! Physical grid tracking; independent of the write and notification decisions.
const TRACK_WINDOW_MS = 120000;
const TRACK_BREACH_MS = 300000;
const TRACK_SETTLE_MS = 60000;
const TRACK_MAX_GAP_MS = 10000;
const TRACK_HOUR_MS = 3600000;
const TRACK_ESS_STEP_W = 200;
const TRACK_DVCC_STEP_A = 1;

function advanceGridTracking(previous, input) {
    const { now, hourStart, gridW, sampleAt, ready, constraint, factor, tierW } = input;
    const targets = input.targets?.every(Number.isFinite) ? input.targets : null;
    const dt = now - previous?.now;
    if (dt === 0) return { state: previous, events: [] };
    const continuous = dt > 0 && dt <= TRACK_MAX_GAP_MS;
    const fresh = Number.isFinite(gridW) && now >= sampleAt && now - sampleAt <= TRACK_MAX_GAP_MS;
    const validInterval = continuous && fresh && previous.fresh &&
        previous.now <= previous.sampleAt + TRACK_MAX_GAP_MS &&
        (sampleAt === previous.sampleAt ? fresh : sampleAt - previous.sampleAt <= TRACK_MAX_GAP_MS);
    const newHour = previous?.hourStart !== hourStart;
    const hourKnown = newHour
        ? (fresh && now === hourStart) || (validInterval && previous.now <= hourStart)
        : previous.hourKnown && validInterval;
    const hourWh = hourKnown
        ? (newHour ? 0 : previous.hourWh) +
            (validInterval ? Math.max(0, previous.gridW) * (now - Math.max(previous.now, hourStart)) / TRACK_HOUR_MS : 0)
        : null;

    const changed = !previous?.anchor || !targets ||
        Math.abs(targets[0] - previous.anchor[0]) >= TRACK_ESS_STEP_W ||
        Math.abs(targets[1] - previous.anchor[1]) >= TRACK_DVCC_STEP_A || targets[2] !== previous.anchor[2];
    const settleUntil = changed || !continuous ? now + TRACK_SETTLE_MS : previous.settleUntil;
    const eligible = Boolean(targets && fresh && ready && !constraint && now >= settleUntil);
    const segments = validInterval
        ? [...previous.segments.filter(segment => segment.end > now - TRACK_WINDOW_MS),
            { start: previous.now, end: now, gridW: previous.gridW, target: previous.target,
                eligible: eligible && previous.eligible && !changed }]
        : [];
    let projectedW = null;
    let metrics = null;
    let direction = null;
    if (segments.length && segments[0].start <= now - TRACK_WINDOW_MS) {
        let measured = 0, target = 0, positiveImport = 0;
        for (const segment of segments) {
            const duration = segment.end - Math.max(segment.start, now - TRACK_WINDOW_MS);
            measured += segment.gridW * duration;
            target += segment.target * duration;
            positiveImport += Math.max(0, segment.gridW) * duration;
        }
        if (hourKnown) projectedW = factor *
            (hourWh + positiveImport / TRACK_WINDOW_MS * (1 - (now - hourStart) / TRACK_HOUR_MS));
        if (segments.every(segment => segment.eligible)) {
            measured /= TRACK_WINDOW_MS;
            target /= TRACK_WINDOW_MS;
            const residual = measured - target;
            const margin = Math.max(350, Math.abs(target) * 0.08);
            direction = residual > margin ? 'over' : residual < -margin ? 'under' : null;
            metrics = { measured, target, residual, projectedW, tierW,
                tierRisk: projectedW === null ? null : projectedW > tierW };
        }
    }
    const since = direction && direction === previous?.direction ? previous.since : now;
    const active = direction && now - since >= TRACK_BREACH_MS ? direction : null;
    const events = [];
    if (previous?.active && previous.active !== active) {
        // An interruption has no valid current window; report the last eligible measurement.
        events.push({ phase: metrics ? 'end' : 'interrupted', direction: previous.active,
            reason: metrics ? 'back within margin or reversed' :
                constraint || (!fresh ? 'stale CT' : !ready ? 'ESS unverified' : !eligible ? 'settling' : 'sample gap'),
            metrics: metrics || previous.metrics });
    }
    if (active && active !== previous?.active) {
        events.push({ phase: 'start', direction: active, reason: 'constraint unknown', metrics });
    }
    return { state: { now, fresh, sampleAt, gridW, hourStart, hourKnown, hourWh, settleUntil,
        anchor: changed ? targets : previous.anchor, target: targets?.[0], eligible,
        segments, direction, since, active, metrics, projectedW }, events };
}

function gridTrackingEss(previous, priorEss, ess, target) {
    if (!Number.isFinite(target) || ess.fault || ess.phase === 'retry' ||
        (priorEss?.reading && priorEss.reading.value !== priorEss.value)) {
        return { verified: null, ready: false };
    }
    // A verified value survives routine refreshes and sub-threshold target adjustments.
    // A retry only restores readiness once its read-back matches.
    const observed = priorEss?.reading?.value;
    const verified = ess.phase === 'verified' ? ess.value
        : Number.isFinite(observed) && observed === priorEss.value ? observed : ess.retried ? null : previous;
    return { verified, ready: Number.isFinite(verified) && Math.abs(verified - target) < TRACK_ESS_STEP_W };
}

function gridTrackingMessages(decision, priorEss, ess, now, nowTs) {
    const { verified, ready } = gridTrackingEss(context.get('gridTrackingVerifiedEss'), priorEss, ess,
        decision?.finalGridSetpoint);
    context.set('gridTrackingVerifiedEss', verified);
    const previous = context.get('gridTracking');
    const input = {
        now: nowTs, hourStart: getHourStartTs(now), gridW: hasGridPowerReading ? gridPowerSignedW : NaN,
        sampleAt: context.get('gridInputArrivals')?.gridPowerW,
        targets: decision && [decision.finalGridSetpoint, decision.finalChargeCurrent, decision.gridCurrentLimitA],
        ready,
        constraint: decision?.voltageLimitActive ? 'HV limit' : decision?.exportGuard.active ? 'export guard'
            : decision?.forceChargeEnabled ? 'force charge' : decision?.manualDischarge.active ? 'manual discharge' : null,
        factor: getBillingFactor(now.getHours(), C), tierW: decision?.seasonProfile.tierLimitW
    };
    const trackingStart = gridBlockStart();
    const result = advanceGridTracking(previous, input);
    trackingSyncMs = gridBlockEnd('advanceGridTracking', trackingStart);
    context.set('gridTracking', result.state);
    const events = result.events.map(({ phase, direction, reason, metrics }) => {
        const { target, measured, residual, projectedW, tierW, tierRisk } = metrics;
        const event = { t: nowTs, kind: 'info', rule: 'grid_tracking', live: true, phase, direction, reason,
            target, measured, residual, projectedW, tierW, tierRisk,
            text: `Grid tracking ${direction}-import ${phase}: ${Math.round(measured)} W vs ${Math.round(target)} W (${reason})` };
        return gridAutomationLogMessage(event, now);
    });
    context.set('gridTrackingView', {
        active: result.state.active,
        projectedW: result.state.projectedW,
        lastEvent: events.at(-1)?.event ?? context.get('gridTrackingView')?.lastEvent
    });
    return events;
}
