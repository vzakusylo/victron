//! Paced writes, read-back alarms and status publication for controller 01.
function gridOutputStage(decision, hourKey, waiting, now, nowTs) {
    // Use the same monotonic clock as Node-RED's dropping rate gates, not wall time.
    const processAgeMs = Math.floor(gridClock.uptime() * 1000);
    const feedbackNow = Number(gridClock.hrtime.bigint() / 1000000n);
    const storedFeedback = context.get('gridWriteFeedback') || [];
    // Venus stores MaxChargeCurrent in whole amps; do not round a safety limit up.
    const chargeA = decision?.finalChargeCurrent;
    const dvcc = Number.isFinite(chargeA) ? Math.max(0, Math.floor(chargeA)) : undefined;
    const desired = [dvcc, decision?.finalGridSetpoint, decision?.gridCurrentLimitA];
    const commands = [];
    const urgentCommands = [null, null];
    const faults = [];
    const feedback = feedbackChannels.map((channel, i) => {
        const old = storedFeedback[i];
        const hold = Boolean(decision?.forceChargeTierGuard);
        const tierUrgent = hold && i < 2 && (old?.value == null || desired[i] < old.value) &&
            (i === 0 || !old?.tierHold || old.value > decision.seasonProfile.tierLimitW);
        const plan = decision?.budgetPlan;
        const tightening = plan?.tight && desired[i] < (old?.value ?? Infinity);
        const restoreFixedLimit = i === 2 && decision && !C.HOUR_BUDGET_ENABLED &&
            old?.budgetMode && desired[i] !== old.value;
        const urgent = tierUrgent || tightening || restoreFixedLimit;
        const bypass = urgent || (plan && i === 1);
        const { state, command, read } = gridWritePlan(channel, i, old, desired[i], feedbackNow, hourKey,
            Boolean(urgent), Boolean(plan && i === 1), Boolean(plan && i === 2));
        if (i === 1) state.tierHold = hold;
        if (i === 2 && decision) state.budgetMode = Boolean(plan);
        commands[i] = bypass && i < 2 ? null : command;
        if (bypass && i < 2) urgentCommands[i] = command;
        if (state.fault) faults.push(`${channel.name}: ${state.fault}`);
        if (read) {
            const finish = reading => {
                if (victronBusClosed()) return;
                const current = context.get('gridWriteFeedback')?.[i];
                if (current?.phase === 'reading' && current.sent === state.sent && current.value === state.value) current.reading = reading;
            };
            readGridOutput(channel).then(finish, error => finish({ error: error.message || String(error) }));
        }
        return state;
    });
    context.set('gridWriteFeedback', feedback);
    const alarmText = faults.length ? `grid not following setpoint: ${faults.join('; ')}` : '';
    context.set('gridFeedbackAlarm', { text: alarmText });
    if (alarmText) node.status({ fill: 'red', shape: 'dot', text: alarmText });
    const notice = gridFeedbackNotice(context.get('gridFeedbackNotice'), faults, feedbackNow, feedbackNow - processAgeMs);
    context.set('gridFeedbackNotice', notice.state);
    const budgetNotice = context.get("gridBudgetNotice");
    if (budgetNotice) context.set("gridBudgetNotice", null);
    const { alarm, event, logMessage } = gridNoticeMessages(budgetNotice || notice.text, now, nowTs,
        budgetNotice ? "grid_hour_budget" : "grid_feedback");
    if (msg.topic === CADENCE_TOPIC) flow.set('gridDecisionPulse', Number(gridClock.hrtime.bigint() / 1000000n));
    const oldDashboard = context.get('gridDashboard') || {};
    const dashboardOutputs = feedbackChannels.map(({ tolerance }, i) => gridDashboardOutput(
        oldDashboard.outputs?.[i], storedFeedback[i], feedback[i], urgentCommands[i] ?? commands[i], nowTs, tolerance));
    // Modern Oslo midnight always falls on a UTC hour boundary.
    const utcHour = Math.floor(nowTs / 3600000);
    const cachedDay = utcHour >= 0 && oldDashboard.feedbackAlertsUtcHour === utcHour
        ? oldDashboard.feedbackAlertsDay : undefined;
    const alertCounts = gridDailyFeedbackAlerts({
        day: oldDashboard.feedbackAlertsDay, count: oldDashboard.feedbackAlerts,
        total: oldDashboard.feedbackAlertsTotal
    }, now, event ? 1 : 0, cachedDay);
    const feedbackAlerts = alertCounts.count;
    const reuse = featureEnabled('perf-output-stage-reuse');
    const format = reuse ? oldDashboard.format || {} : undefined;
    const snapshot = reuse
        ? () => gridStageDashboardSnapshot(decision, waiting, dashboardOutputs, feedbackAlerts, format)
        : gridStageDashboardSnapshot(decision, waiting, dashboardOutputs, feedbackAlerts);
    const dashboard = gridDashboardStatus(oldDashboard.publisher, snapshot, feedbackNow, nowTs);
    context.set('gridDashboard', {
        publisher: dashboard.state, outputs: dashboardOutputs, feedbackAlerts, ...(reuse ? { format } : {}),
        feedbackAlertsDay: alertCounts.day, feedbackAlertsTotal: alertCounts.total, feedbackAlertsUtcHour: utcHour
    });
    const tracking = gridTrackingMessages(decision, storedFeedback[1], feedback[1], now, nowTs);
    return { commands, urgentCommands, alarm, logMessage: tracking.length ? [...(logMessage ? [logMessage] : []), ...tracking] : logMessage,
        dashboard: dashboard.message };
}
function gridStageDashboardSnapshot(decision, waiting, dashboardOutputs, feedbackAlerts, format) {
    let arrivals = context.get('gridInputArrivals');
    let sensorCache;
    if (format) sensorCache = flow.get('gridSensorCache');
    else {
        arrivals = { ...arrivals };
        for (const [key, entry] of Object.entries(flow.get('gridSensorCache') || {})) arrivals[key] = entry.at;
    }
    const snapshot = gridDashboardSnapshot(decision, waiting, arrivals, dashboardOutputs,
        feedbackAlerts, flow.get('gridLoopHealth'), format, sensorCache);
    if (decision?.budgetPlan) {
        const { usedWh, allowanceWh, projectedEndWh, reserveWh, plannedW, flags, riskAlert } = decision.budgetPlan;
        snapshot.hourBudget = { usedWh, allowanceWh, projectedEndWh, reserveWh, plannedW, flags, riskAlert,
            monthly: Object.values(context.get("gridBudgetMonthly") || {}).sort((a, b) => b.billedWh - a.billedWh).slice(0, 3) };
    }
    const lastLiveSample = context.get('gridLiveModel')?.points.at(-1)?.at;
    if (lastLiveSample != null) snapshot.lastLiveSample = lastLiveSample;
    return snapshot;
}
function gridOutputMessages(commands, alarm, bookkeeping, logMessage, dashboard, urgentCommands) {
    return [...commands, alarm, null, null, null, bookkeeping, logMessage, dashboard, ...urgentCommands];
}
