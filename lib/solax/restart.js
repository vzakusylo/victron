const SOLAX_RESTART_LIMIT_MS = 10 * 60 * 1000;

function solaxRestartCanStart(running, lastStartedAt, at) {
    return !running && (!Number.isFinite(lastStartedAt) || at - lastStartedAt >= SOLAX_RESTART_LIMIT_MS);
}

function solaxRestartBegin(at) {
    return { status: 'running', phase: 'release', step: 'release remote command', command: 'release',
        attempts: 0, startedAt: at, deadlineAt: null, failure: null };
}

function solaxRestartTransition(restart, event, at) {
    if (restart.status !== 'running') return restart;
    const phase = (name, step, command, deadlineAt = null) => ({ ...restart, phase: name, step, command,
        attempts: 0, deadlineAt });
    const failed = (step, error) => restart.failure ?? { step, error };
    if (event.type === 'write' && event.phase === restart.phase) {
        if (!event.ok) {
            if (restart.attempts < 1) return { ...restart, attempts: restart.attempts + 1 };
            const failure = failed(restart.step, event.error || 'write failed');
            if (restart.phase === 'system-on') {
                return { ...restart, status: 'failed', step: restart.step, command: null, failure,
                    message: 'Inverter is OFF - turn on from the inverter menu' };
            }
            if (restart.phase === 'unlock-on') {
                return { ...restart, phase: 'system-on', step: 'turn system on', command: 'on', attempts: 0,
                    deadlineAt: null, failure };
            }
            return { ...restart, phase: 'unlock-on', step: 'unlock system on', command: 'unlock', attempts: 0,
                deadlineAt: null, failure };
        }
        if (restart.phase === 'release') return phase('unlock-off', 'unlock system off', 'unlock');
        if (restart.phase === 'unlock-off') return phase('system-off', 'turn system off', 'off');
        if (restart.phase === 'system-off') return phase('wait-off', 'wait for inverter to stop', null, at + 30000);
        if (restart.phase === 'unlock-on') return phase('system-on', 'turn system on', 'on');
        if (restart.phase === 'system-on') return phase('wait-on', 'wait for inverter to return', null, at + 180000);
    }
    if (event.type === 'tick' && restart.phase === 'wait-off') {
        if ([0, 3].includes(event.runMode)) return phase('wait-delay', 'wait 10 seconds before turning on', null, at + 10000);
        if (at >= restart.deadlineAt) return { ...phase('wait-delay', 'Off confirmation timed out; wait 10 seconds before turning on', null, at + 10000),
            offTimedOut: true };
    }
    if (event.type === 'tick' && restart.phase === 'wait-delay' && at >= restart.deadlineAt) {
        return phase('unlock-on', 'unlock system on', 'unlock');
    }
    if (event.type === 'tick' && restart.phase === 'wait-on') {
        if ([2, 20, 9].includes(event.runMode)) {
            return { ...restart, status: restart.failure ? 'failed' : 'done', step: 'verify inverter on', command: null,
                runMode: event.runMode, message: restart.failure ? `Failed at ${restart.failure.step}; system on was restored` : 'Restart complete' };
        }
        if (at >= restart.deadlineAt) return { ...restart, status: 'failed', step: 'verify inverter on', command: null,
            failure: failed(restart.step, 'timed out waiting for inverter to return'),
            message: 'Timed out waiting for the inverter to return to Normal or Idle' };
    }
    return restart;
}

if (typeof module !== 'undefined') module.exports = {
    SOLAX_RESTART_LIMIT_MS, solaxRestartBegin, solaxRestartCanStart, solaxRestartTransition
};
