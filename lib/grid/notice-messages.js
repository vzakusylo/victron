//! Pure feedback notification and automation-log messages for controller 01.
function gridNoticeMessages(text, now, nowTs) {
    const alarm = text ? { notification: { title: 'Grid control', type: 'alarm', message: text }, payload: text } : null;
    const event = text ? { t: nowTs, kind: 'fail', rule: 'grid_feedback', live: true, text } : null;
    const day = getHourKey(now).slice(0, 10);
    const logMessage = event ? { topic: 'log', filename: `/data/home/nodered/grid-control-logs/automations/${day}.jsonl`,
        payload: JSON.stringify(event) + '\n', event } : null;
    return { alarm, event, logMessage };
}
