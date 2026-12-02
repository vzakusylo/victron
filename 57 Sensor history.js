// Read-only backend for the Temperatures page. Tools and logs remain on the GX.
const p = msg.payload || {};
if (msg.topic === 'read' || msg.topic === 'prune') {
    try {
        const model = JSON.parse(Buffer.isBuffer(msg.payload) ? msg.payload.toString('utf8') : msg.payload);
        if (model.error) node.warn('Sensor history: ' + model.error);
        if (msg.topic === 'prune') return null;
        if (model.invalidRows) node.warn('Sensor history: skipped ' + model.invalidRows + ' invalid archive rows');
        return [{ topic: 'sensorHistory', payload: model }, null];
    } catch (e) {
        node.warn('Sensor history returned invalid JSON: ' + e.message);
        if (msg.topic === 'prune') return null;
        return [{ topic: 'sensorHistory', payload: { error: 'Cannot read sensor history; see Node-RED log.' } }, null];
    }
}
let day = p.day;
if (!day) {
    let clock = context.get('historyDayFormatter');
    if (!clock || typeof clock.formatToParts !== 'function') {
        clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit' });
        context.set('historyDayFormatter', clock);
    }
    const parts = Object.fromEntries(clock.formatToParts(Date.now()).map((part) => [part.type, part.value]));
    day = parts.year + '-' + parts.month + '-' + parts.day;
}
day = String(day);
const dt = new Date(day + 'T00:00:00Z');
if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(dt.getTime()) || dt.toISOString().slice(0, 10) !== day) {
    node.warn('Sensor history: invalid day');
    return [{ topic: 'sensorHistory', payload: { error: 'Invalid calendar day.' } }, null];
}
return [null, { topic: 'read', day, payload: '--day ' + day }];
