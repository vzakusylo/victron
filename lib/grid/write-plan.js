//! Pure per-channel write planning for controller 01.
function gridWritePlan(channel, index, previous, value, now, hourKey) {
    const result = advanceGridFeedback(previous, {
        now, value, reading: previous?.reading,
        gap: channel.gap, tolerance: channel.tolerance,
        refresh: index < 2 || previous?.hour !== hourKey, reassert: previous?.hour !== hourKey
    });
    const state = result.state;
    delete state.reading;
    const command = result.write === undefined ? null : { topic: channel.topic, payload: result.write };
    if (command) state.hour = hourKey;
    return { state, command, read: result.read };
}
