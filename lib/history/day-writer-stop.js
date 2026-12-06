//! @shared
const state = context.get('dayWriter');
if (state) {
    if (state.timer != null) clearInterval(state.timer);
    state.timer = null;
    // Node-RED does not await On Stop; sequence the disk writes here.
    const flush = state.flush;
    return Promise.resolve(state.active)
        .then(() => flush?.(false))
        .catch(error => node.error('Day log shutdown: ' + error.message));
}
