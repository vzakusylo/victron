//! Pure per-channel write planning for controller 01.
function gridWritePlan(channel, index, previous, value, now, hourKey, urgent = false, budgetEss = false, budgetCurrent = false) {
    const result = urgent
        ? { state: { ...previous, sent: now, value, due: now + 4000, phase: 'pending', retried: false }, write: value }
        : advanceGridFeedback(previous, {
        now, value: budgetEss && Number.isFinite(previous?.value) &&
            Math.abs(value - previous.value) < C.HOUR_BUDGET_WRITE_STEP_W &&
            now - previous.sent < C.HOUR_BUDGET_WRITE_S * 1000 ? previous.value : value,
        reading: previous?.reading,
        gap: budgetEss || budgetCurrent ? 0 : index === 2 && value !== previous?.value ? 60000 : channel.gap,
        tolerance: channel.tolerance,
        refresh: budgetEss ? now - previous?.sent >= C.HOUR_BUDGET_WRITE_S * 1000
            : index < 2 || previous?.hour !== hourKey, reassert: previous?.hour !== hourKey
    });
    const state = result.state;
    delete state.reading;
    const command = result.write === undefined ? null : { topic: channel.topic, payload: result.write };
    if (command) state.hour = hourKey;
    return { state, command, read: result.read };
}
