//! @shared
const state = context.get('dayWriter');
const base = typeof msg.filename === 'string' && msg.filename.startsWith(DIR + '/') && msg.filename.slice(DIR.length + 1);
const match = base && /^(\d{4}-\d{2}-\d{2})\.(csv|jsonl)$/.exec(base);
if (!state || !match || match[2] !== EXT || typeof msg.payload !== 'string') {
    node.error('Day log: invalid append or writer unavailable', msg);
    return null;
}
(state.queue[msg.filename] ||= []).push(msg.payload);
return null;
