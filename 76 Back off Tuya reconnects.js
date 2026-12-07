// The palette owns the connection and its timer. Change only the delay for its next retry.
const ids = ['hp-tuya-pump-01', 'hp-tuya-valve-01', 'hp-tuya-bypass-01', 'rooms-tuya-01', 'stua-tuya-01'];
const status = msg.status;
const id = status?.source?.id;
const index = ids.indexOf(id);
if (index < 0) return null;

const base = 5000, cap = id.startsWith('hp-tuya-') ? 60000 : 300000;
const key = 'retry-' + id;
const state = context.get(key) || { delay: base, failed: false, active: false };
let next;
if (status.fill === 'green' && status.text === 'connected') {
    if (state.delay !== base) next = base;
    state.delay = base;
    state.failed = false;
    state.active = false;
} else if (status.fill === 'red') {
    state.failed = true;
    state.active = false;
} else if (status.fill === 'yellow' && status.text === 'connecting' && !state.active) {
    if (state.failed) next = state.delay = Math.min(state.delay * 2, cap);
    state.active = true;
} else {
    return null;
}
context.set(key, state);
if (next === undefined) return null;
const outputs = Array(ids.length).fill(null);
outputs[index] = { payload: { operation: 'CONTROL', action: 'SET_RETRY_TIMEOUT', value: next } };
return outputs;
