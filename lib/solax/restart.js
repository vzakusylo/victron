const SOLAX_RESTART_LIMIT_MS = 10 * 60 * 1000;
const SOLAX_RESTART_COMMANDS = new Map([
    ['release', 'release'], ['unlock-off', 'unlock'], ['system-off', 'off'], ['wait-off', null],
    ['wait-delay', null], ['unlock-on', 'unlock'], ['system-on', 'on'], ['wait-on', null],
    ['recovery-delay', null], ['recovery-unlock', 'recovery-unlock'], ['recovery-on', 'recovery-on']
]);

function solaxRestartCanStart(running, lastStartedAt, at) {
    return !running && (!Number.isFinite(lastStartedAt) || at - lastStartedAt >= SOLAX_RESTART_LIMIT_MS);
}

function solaxRestartBegin(at) {
    return { status: 'running', phase: 'release', step: 'release remote command', command: 'release',
        attempts: 0, startedAt: at, deadlineAt: null, failure: null };
}

function solaxRestartCommandAllowed(phase, command) {
    return typeof phase === 'string' && SOLAX_RESTART_COMMANDS.has(phase) && SOLAX_RESTART_COMMANDS.get(phase) === command;
}

function solaxRestartRecoverBegin(at) {
    const recoveryAt = at + 10000;
    const delayed = at < recoveryAt;
    return { status: 'running', phase: delayed ? 'recovery-delay' : 'recovery-unlock',
        step: delayed ? 'wait 10 seconds after Node-RED start before recovery' : 'recover System On after Node-RED restart',
        command: delayed ? null : 'recovery-unlock', attempts: 0, startedAt: at,
        deadlineAt: delayed ? recoveryAt : null, failure: null, recovery: true,
        message: 'Recovering inverter after Node-RED restart' };
}

function solaxRestartRecoverVerifyBegin(at, remainingMs = 180000, timingVerified = true) {
    return { status: 'running', phase: 'wait-on', step: 'verify inverter after previous System On attempt',
        command: null, attempts: 0, startedAt: at, deadlineAt: at +
            (timingVerified ? Math.max(0, Math.min(180000, remainingMs)) : 180000), failure: null,
        onTimingUnverified: !timingVerified,
        recovery: true, verificationOnly: true, message: 'Checking inverter after previous System On attempt' };
}

function solaxRestartJournalBlocked(at, message) {
    return { status: 'failed', phase: 'journal-error', step: 'read restart recovery journal', command: null,
        attempts: 0, startedAt: at, deadlineAt: null, failure: null, message };
}

function solaxRestartTransition(restart, event, at) {
    if (restart.status !== 'running') return restart;
    const phase = (name, step, command, deadlineAt = null) => ({ ...restart, phase: name, step, command,
        attempts: 0, deadlineAt });
    const failed = (step, error) => restart.failure ?? { step, error };
    const observedAt = Number.isFinite(event.observedAt) ? event.observedAt : at;
    if (event.type === 'write' && event.phase === restart.phase) {
        if (restart.phase === 'recovery-unlock') {
            const next = phase('recovery-on', 'turn system on after Node-RED restart', 'recovery-on');
            return event.ok ? next : { ...next, failure: failed(restart.step, event.error || 'write failed') };
        }
        if (restart.phase === 'recovery-on') {
            if (event.ok) return phase('wait-on', 'verify inverter after Node-RED restart recovery', null,
                at + Math.max(0, Math.min(180000, event.verificationRemainingMs ?? 180000)));
            const failure = failed(restart.step, event.error || 'write failed');
            return { ...restart, status: 'failed', step: restart.step, command: null, failure,
                message: 'Node-RED restart recovery could not confirm System On; check the inverter and turn it On locally if it is Off' };
        }
        if (!event.ok) {
            if (restart.phase === 'system-off') {
                return { ...restart, phase: 'wait-off', step: 'System Off acknowledgement failed; wait for inverter state',
                    command: null, attempts: Math.min(2, restart.attempts + 1), deadlineAt: at + 30000,
                    failure: failed(restart.step, event.error || 'write failed') };
            }
            if (restart.phase === 'system-on') {
                return { ...phase('wait-on', 'verify inverter after unacknowledged System On write', null,
                    at + Math.max(0, Math.min(180000, event.verificationRemainingMs ?? 180000))),
                failure: failed(restart.step, event.error || 'write failed') };
            }
            if (restart.attempts < 1) return { ...restart, attempts: restart.attempts + 1 };
            const failure = failed(restart.step, event.error || 'write failed');
            if (restart.phase === 'release' || restart.phase === 'unlock-off') {
                return { ...restart, status: 'failed', command: null, failure,
                    message: `${restart.step} failed twice; System Off was not sent` };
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
        if (restart.phase === 'system-on') return phase('wait-on', 'wait for inverter to return', null,
            at + Math.max(0, Math.min(180000, event.verificationRemainingMs ?? 180000)));
    }
    if (event.type === 'tick' && restart.phase === 'wait-off') {
        const timedOut = observedAt >= restart.deadlineAt;
        if ([0, 3].includes(event.runMode)) return { ...phase('wait-delay', timedOut
            ? 'Off confirmation timed out; wait 10 seconds before turning on'
            : 'wait 10 seconds before turning on', null, at + 10000), offTimedOut: timedOut || restart.offTimedOut };
        if (timedOut) return { ...phase('wait-delay', 'Off confirmation timed out; wait 10 seconds before turning on', null, at + 10000),
            offTimedOut: true };
        if (restart.attempts === 1 && [2, 20, 9].includes(event.runMode)) {
            return { ...restart, phase: 'system-off', step: 'retry System Off after fresh On telemetry', command: 'off',
                deadlineAt: null, retryDeadlineAt: restart.deadlineAt };
        }
    }
    if (event.type === 'tick' && restart.phase === 'wait-delay' && at >= restart.deadlineAt) {
        return phase('unlock-on', 'unlock system on', 'unlock');
    }
    if (event.type === 'tick' && restart.phase === 'recovery-delay') {
        if (at < restart.deadlineAt) return restart;
        if ([2, 20, 9].includes(event.runMode)) {
            const unverified = restart.offTimedOut === true;
            return { ...restart, status: restart.failure || unverified ? 'failed' : 'done', phase: 'complete',
                step: 'verify inverter on', command: null, runMode: event.runMode,
                message: restart.failure
                    ? `Failed at ${restart.failure.step}; System On was confirmed after Node-RED restart` +
                        (unverified ? '; restart unverified because System Off was not observed' : '')
                    : unverified
                        ? 'Restart unverified: System On was confirmed, but System Off was not observed before Node-RED restart'
                        : 'Inverter was already On after Node-RED restart; no recovery write was needed' };
        }
        return phase('recovery-unlock', 'recover System On after Node-RED restart', 'recovery-unlock');
    }
    if (event.type === 'tick' && restart.phase === 'wait-on') {
        if (restart.journalClearFailed) {
            if ([2, 20, 9].includes(event.runMode)) return { ...restart, status: 'failed',
                step: 'verify inverter on', command: null, runMode: event.runMode,
                message: 'System On was confirmed, but the restart journal could not be cleared' };
            return restart;
        }
        if ([2, 20, 9].includes(event.runMode)) {
            const offUnconfirmed = restart.offTimedOut === true;
            const onTimedOut = restart.onTimedOut === true || observedAt >= restart.deadlineAt;
            const onTimingUnverified = restart.onTimingUnverified === true;
            return { ...restart, status: restart.failure || offUnconfirmed || onTimedOut || onTimingUnverified ? 'failed' : 'done',
                onTimedOut: onTimedOut || restart.onTimedOut,
                step: 'verify inverter on', command: null,
                runMode: event.runMode, message: restart.failure
                    ? `Failed at ${restart.failure.step}; system on was restored${onTimedOut ? ' after the verification timeout' :
                        onTimingUnverified ? '; verification timing is unverified after Node-RED restart' : ''}`
                    : offUnconfirmed ? `Restart unverified: System On confirmed, but System Off was not observed${onTimedOut
                        ? ' after the verification timeout' : onTimingUnverified ? '; verification timing is also unverified' : ''}`
                    : onTimedOut ? restart.recovery
                        ? 'Node-RED restart recovery confirmed after the verification timeout'
                        : 'Timed out waiting for the inverter to return; System On was confirmed late'
                    : onTimingUnverified ? 'System On was confirmed, but verification timing is unverified after Node-RED restart'
                    : restart.recovery ? 'Node-RED restart recovery confirmed'
                    : 'Restart complete' };
        }
        if (at >= restart.deadlineAt) return { ...restart, status: 'failed', step: 'verify inverter on', command: null,
            failure: failed(restart.step, 'timed out waiting for inverter to return'),
            onTimedOut: true,
            message: restart.recovery
                ? 'Timed out waiting for On after Node-RED restart; check the inverter and turn it On locally if it is Off'
                : 'Timed out waiting for the inverter to return to Normal or Idle; check the inverter and turn it On locally if it is Off' };
    }
    return restart;
}

if (typeof module !== 'undefined') module.exports = {
    SOLAX_RESTART_LIMIT_MS, solaxRestartBegin, solaxRestartCommandAllowed, solaxRestartRecoverBegin, solaxRestartRecoverVerifyBegin,
    solaxRestartJournalBlocked, solaxRestartCanStart, solaxRestartTransition
};
