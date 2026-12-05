//! Pure feedback notification and automation-log messages for controller 01.
function gridNoticeMessages(text, now, nowTs, rule = "grid_feedback") {
    const alarm = text ? { notification: { title: 'Grid control', type: 'alarm', message: text }, payload: text } : null;
    const event = text ? { t: nowTs, kind: 'fail', rule, live: true, text } : null;
    const logMessage = event ? gridAutomationLogMessage(event, now) : null;
    return { alarm, event, logMessage };
}

function gridAutomationLogMessage(event, now) {
    const day = getHourKey(now).slice(0, 10);
    return { topic: 'log', filename: `/data/home/nodered/grid-control-logs/automations/${day}.jsonl`,
        payload: JSON.stringify(event) + '\n', event };
}
