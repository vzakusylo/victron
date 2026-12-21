'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { advanceLogCheckpoint, breakLogCheckpoint, MAX_FILES } = require('../tools/gx/log-checkpoint');

const MIN = 60000;
const start = Date.UTC(2026, 11, 1);
const deployment = { id: 20, sha: 'a'.repeat(40), d: 'd#322', i: 'i#170', at: start };
const applied = { sha: deployment.sha, d: deployment.d, i: deployment.i };
const timestamp = at => '@' + (BigInt(Math.floor(at / 1000)) + (1n << 62n) + 10n).toString(16) + '00000000 ';
const line = (at, message) => `${timestamp(at)}${message}\n`;
const rotatedName = at => 'node-red/@' + (BigInt(Math.floor(at / 1000)) + (1n << 62n) + 10n)
    .toString(16).padStart(16, '0') + '00000000.s';

function capture(entries, at, unavailable = []) {
    const files = {};
    const logFiles = {};
    for (const [name, identity, content] of entries) {
        const data = Buffer.from(content);
        files[name] = data.toString('base64');
        logFiles[name] = { identity, size: data.length, completeSize: data.lastIndexOf(10) + 1, stable: true };
    }
    return { at, files, logFiles, unavailable };
}

function advance(value, previous, revision = deployment, currentRevision = applied, options = {}) {
    return advanceLogCheckpoint(value, revision, currentRevision, previous, options);
}

function anchored(content = line(start, '[info] Started flows')) {
    return advance(capture([['node-red/current', 'dev:1', content]], start + 2 * MIN), null);
}

test('a rotation unseen between polls fails closed even when the old current survives', () => {
    const first = anchored(line(start, '[info] Started flows') + line(start + MIN, '[info] initial'));
    const missed = capture([
        [rotatedName(start + 3 * MIN), 'dev:1', line(start, '[info] Started flows') + line(start + MIN, '[info] initial')],
        [rotatedName(start + 4 * MIN), 'dev:2', line(start + 2 * MIN, '[info] never observed as current')],
        ['node-red/current', 'dev:3', line(start + 3 * MIN, '[info] current')]
    ], start + 5 * MIN);
    const result = advance(missed, first.checkpoint);
    assert.equal(result.complete, false);
    assert.ok(result.reasons.includes('unobserved-rotation'));
    assert.equal(advance(missed, result.checkpoint).complete, false, 'a later poll cannot heal a broken chain');
});

test('a single rotation extends the previously observed current prefix', () => {
    const content = line(start, '[info] Started flows') + line(start + MIN, '[info] first');
    const first = anchored(content);
    const second = capture([[rotatedName(start + 3 * MIN), 'dev:1', content],
        ['node-red/current', 'dev:2', line(start + 2 * MIN, '[info] second')]], start + 3 * MIN);
    const continued = advance(second, first.checkpoint);
    assert.equal(continued.complete, true);
    assert.equal(continued.records.length, 1);
    assert.equal(continued.checkpoint.counts.records, 3);
});

test('same-inode rewrites and truncation of a previously observed partial line fail prefix validation', () => {
    const original = line(start, '[info] Started flows') + line(start + MIN, '[info] earlier A') +
        line(start + 2 * MIN, '[info] final');
    const first = anchored(original);
    const rewritten = line(start, '[info] Started flows') + line(start + MIN, '[info] earlier B') +
        line(start + 2 * MIN, '[info] final');
    const changed = advance(capture([['node-red/current', 'dev:1', rewritten]], start + 3 * MIN), first.checkpoint);
    assert.ok(changed.reasons.includes('truncated-or-replaced'));
    assert.equal(changed.complete, false);

    const partial = line(start, '[info] Started flows') + `${timestamp(start + MIN)}[error] unfinished`;
    const partialFirst = anchored(partial);
    const truncated = advance(capture([['node-red/current', 'dev:1', line(start, '[info] Started flows')]], start + 3 * MIN),
        partialFirst.checkpoint);
    assert.ok(truncated.reasons.includes('truncated-or-replaced'));
    assert.equal(truncated.complete, false);
});

test('restart recovery consumes only bytes after the saved completed offset', () => {
    const first = anchored(line(start, '[info] Started flows') + line(start + MIN, '[warn] persistent warning'));
    const reloaded = JSON.parse(JSON.stringify(first.checkpoint));
    const next = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[warn] persistent warning') + line(start + 2 * MIN, '[info] after restart')]], start + 3 * MIN);
    const resumed = advance(next, reloaded);
    assert.equal(resumed.complete, true);
    assert.equal(resumed.records.length, 1);
    assert.equal(resumed.checkpoint.counts.warnings, 1);
});

test('partial trailing lines wait for completion and repeated captures do not recount', () => {
    const partialText = line(start, '[info] Started flows') + `${timestamp(start + MIN)}[error] unfinished`;
    const first = anchored(partialText);
    assert.equal(first.checkpoint.counts.errors, 0);
    const finished = capture([['node-red/current', 'dev:1', `${partialText}\n`]], start + 3 * MIN);
    const completed = advance(finished, first.checkpoint);
    assert.equal(completed.complete, true);
    assert.equal(completed.records.length, 1);
    assert.equal(completed.checkpoint.counts.errors, 1);
    assert.equal(advance(finished, completed.checkpoint).checkpoint.counts.errors, 1);
});

test('faults from a completed rotated record advance the cursor past a partial current line once', () => {
    const original = line(start, '[info] Started flows') + line(start + MIN, '[info] initial');
    const first = anchored(original);
    const next = capture([[rotatedName(start + 3 * MIN), 'dev:1', original + line(start + 2 * MIN, '[error] rotated fault')],
        ['node-red/current', 'dev:2', `${timestamp(start + 3 * MIN)}[error] partial`]], start + 4 * MIN);
    const result = advance(next, first.checkpoint);
    assert.equal(result.complete, true);
    assert.equal(result.checkpoint.counts.errors, 1);
    assert.equal(result.checkpoint.cursor.identity, 'dev:1');
    assert.equal(result.records.length, 1);
    const repeated = advance(next, result.checkpoint);
    assert.equal(repeated.records.length, 0);
    assert.equal(repeated.checkpoint.counts.errors, 1);
});

test('a readable fault survives an incomplete capture and later disappearance', () => {
    const fault = line(start, '[error] observed before marker') + line(start, '[info] Started flows');
    const interrupted = capture([['node-red/current', 'dev:1', fault]], start + MIN,
        ['node-red/@400000000000000000000000.s: EIO']);
    const first = advance(interrupted, null);
    assert.equal(first.complete, false);
    assert.equal(first.checkpoint.counts.errors, 1);
    const later = advance(capture([['node-red/current', 'dev:2', line(start + 2 * MIN, '[info] no fault')]], start + 3 * MIN),
        first.checkpoint);
    assert.equal(later.checkpoint.counts.errors, 1);
    assert.equal(later.complete, false);
});

test('corrupt and foreign checkpoints cannot be reused as the current deployment', () => {
    const clean = line(start, '[info] Started flows');
    const sample = capture([['node-red/current', 'dev:1', clean]], start + MIN);
    const corrupt = advance(sample, {});
    assert.equal(corrupt.complete, false);
    assert.ok(corrupt.reasons.includes('checkpoint-corrupt'));

    const first = advance(sample, null);
    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 5 * MIN };
    const wrongApplied = advance(sample, first.checkpoint, nextDeployment, applied);
    assert.equal(wrongApplied.complete, false);
    assert.ok(wrongApplied.reasons.includes('revision-change'));

    const trustedApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const noMarker = advance(capture([['node-red/current', 'dev:2', line(start + 2 * MIN, '[info] no marker')]],
        start + 3 * MIN), first.checkpoint, nextDeployment, trustedApplied);
    assert.equal(noMarker.complete, false);
    assert.ok(noMarker.reasons.includes('deploy-marker-missing'));

    const newMarker = capture([['node-red/current', 'dev:2', line(nextDeployment.at, '[info] Started flows')]],
        nextDeployment.at + MIN);
    assert.equal(advance(newMarker, first.checkpoint, nextDeployment, trustedApplied).complete, true);
});

test('same-revision reapplies require a fresh marker even inside the marker time window', () => {
    const content = line(start, '[info] Started flows') + line(start + MIN, '[info] before reapply');
    const first = anchored(content);
    for (const reapplied of [
        { ...deployment, at: start + 60 * MIN },
        { ...deployment, id: 21, at: start + 5 * MIN }
    ]) {
        const reapplyCapture = capture([['node-red/current', 'dev:1', content +
            line(reapplied.at + MIN, '[info] after reapply without marker')]], reapplied.at + 2 * MIN);
        const result = advance(reapplyCapture, first.checkpoint, reapplied, applied);
        assert.equal(result.complete, false);
        assert.ok(result.reasons.includes('deploy-marker-missing'));
        assert.equal(result.checkpoint.deployment,
            `${deployment.sha}/${deployment.d}/${deployment.i}/${reapplied.id}/${reapplied.at}`);
    }

    const sameRevisionReapply = { ...deployment, id: 21, at: start + 5 * MIN };
    const freshMarkerCapture = capture([['node-red/current', 'dev:1', content +
        line(sameRevisionReapply.at, '[info] Started flows') +
        line(sameRevisionReapply.at + MIN, '[info] after fresh marker')]], sameRevisionReapply.at + 2 * MIN);
    assert.equal(advance(freshMarkerCapture, first.checkpoint, sameRevisionReapply, applied).complete, true);

    const oldFormat = advance(capture([['node-red/current', 'dev:1', content]], start + 2 * MIN),
        { ...first.checkpoint, version: 3 });
    assert.equal(oldFormat.complete, false);
    assert.ok(oldFormat.reasons.includes('checkpoint-corrupt'));
});

test('reapply marker must be beyond the previous checkpoint consumed bytes', () => {
    const consumed = line(start, '[info] Started flows') + line(start + MIN, '[info] Started modified nodes');
    const first = advance(capture([['node-red/current', 'dev:1', consumed]], start + 2 * MIN), null);
    const reapplied = { ...deployment, id: 21, at: start + 5 * MIN };
    const withoutFreshMarker = advance(capture([['node-red/current', 'dev:1', consumed]], start + 6 * MIN),
        first.checkpoint, reapplied, applied);
    assert.equal(withoutFreshMarker.complete, false);
    assert.ok(withoutFreshMarker.reasons.includes('deploy-marker-missing'));

    const withFreshMarker = advance(capture([['node-red/current', 'dev:1', consumed +
        line(reapplied.at, '[info] Started flows')]], start + 6 * MIN), first.checkpoint, reapplied, applied);
    assert.equal(withFreshMarker.complete, true);
});

test('a marker completed after reapply is rejected when its start was already observed', () => {
    const partialMarker = `${timestamp(start + MIN)}[info] Started flows`;
    const content = line(start, '[info] Started flows') + partialMarker;
    const first = advance(capture([['node-red/current', 'dev:1', content]], start + 2 * MIN), null);
    assert.ok(first.checkpoint.observed[0].observedSize > first.checkpoint.observed[0].scanOffset);
    const reapplied = { ...deployment, id: 21, at: start + 5 * MIN };
    const completedByNewline = advance(capture([['node-red/current', 'dev:1', content + '\n']], start + 6 * MIN),
        first.checkpoint, reapplied, applied);
    assert.equal(completedByNewline.complete, false);
    assert.ok(completedByNewline.reasons.includes('deploy-marker-missing'));
});

test('every parsed falsy checkpoint value is rejected instead of treated as missing', () => {
    const sample = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows')]], start + MIN);
    for (const value of [null, false, 0, '']) {
        const result = advance(sample, value, deployment, applied, { checkpointPresent: true });
        assert.equal(result.complete, false, `checkpoint ${JSON.stringify(value)} cannot pass`);
        assert.ok(result.reasons.includes('checkpoint-corrupt'));
        assert.equal(result.checkpoint.broken, 'checkpoint-corrupt');
    }
});

test('a prior transport failure breaks continuity without discarding persisted faults', () => {
    const first = anchored(line(start, '[info] Started flows') + line(start + MIN, '[error] persistent fault'));
    const recovered = advance(capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[error] persistent fault') + line(start + 2 * MIN, '[info] recovered read')]], start + 3 * MIN),
    first.checkpoint, deployment, applied, { invalidCheckpoint: 'capture-failed' });
    assert.equal(recovered.complete, false);
    assert.equal(recovered.checkpoint.counts.errors, 1);
    assert.equal(recovered.checkpoint.broken, 'capture-failed');
});

test('a verified apply replays post-boundary faults once after a consumed transition marker', () => {
    const original = line(start, '[info] Started flows') + line(start + MIN, '[error] before transition');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + 2 * MIN), null);
    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const transition = original + line(nextDeployment.at + MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + 2 * MIN, '[error] transition fault');

    const poll15 = advance(capture([['node-red/current', 'dev:1', transition]], nextDeployment.at + 15 * MIN),
        first.checkpoint, deployment, nextApplied);
    assert.equal(poll15.checkpoint.broken, 'revision-change');
    const poll30Content = transition + line(nextDeployment.at + 29 * MIN, '[info] second pending poll');
    const poll30 = advance(capture([['node-red/current', 'dev:1', poll30Content]], nextDeployment.at + 30 * MIN),
        poll15.checkpoint, deployment, nextApplied);
    assert.equal(poll30.checkpoint.broken, 'revision-change');

    const finalContent = poll30Content + line(nextDeployment.at + 38 * MIN, '[info] apply artifact validated');
    const recovered = advance(capture([['node-red/current', 'dev:1', finalContent]], nextDeployment.at + 39 * MIN),
        poll30.checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.checkpoint.deployment,
        `${nextDeployment.sha}/${nextDeployment.d}/${nextDeployment.i}/${nextDeployment.id}/${nextDeployment.at}`);
    assert.equal(recovered.checkpoint.counts.errors, 1);
    assert.equal(recovered.records.length, 4);
    assert.equal(advance(capture([['node-red/current', 'dev:1', finalContent]], nextDeployment.at + 39 * MIN),
        recovered.checkpoint, nextDeployment, nextApplied).checkpoint.counts.errors, 1);
});

test('an unanchored checkpoint with a real frontier recovers at the next verified apply', () => {
    const before = line(start - 30 * MIN, '[info] Started flows') +
        line(start + MIN, '[error] prior deployment fault');
    const first = advance(capture([['node-red/current', 'dev:1', before]], start + 2 * MIN), null);
    assert.equal(first.checkpoint.anchored, false);
    assert.equal(first.checkpoint.broken, 'deploy-marker-missing');
    assert.ok(first.checkpoint.frontier);

    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const afterTransition = before + line(nextDeployment.at + MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + 2 * MIN, '[error] new deployment fault');
    const poll15 = advance(capture([['node-red/current', 'dev:1', afterTransition]], nextDeployment.at + 15 * MIN),
        first.checkpoint, deployment, nextApplied);
    assert.ok(poll15.checkpoint.transition);
    const poll30 = advance(capture([['node-red/current', 'dev:1', afterTransition +
        line(nextDeployment.at + 29 * MIN, '[info] pending poll')]], nextDeployment.at + 30 * MIN),
    poll15.checkpoint, deployment, nextApplied);
    const finalContent = afterTransition + line(nextDeployment.at + 29 * MIN, '[info] pending poll') +
        line(nextDeployment.at + 38 * MIN, '[info] artifact validated');
    const recovered = advance(capture([['node-red/current', 'dev:1', finalContent]], nextDeployment.at + 39 * MIN),
        poll30.checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.checkpoint.counts.errors, 1, 'new deployment counts do not inherit old checkpoint totals');
});

test('a transition marker retained in the rotated frontier can anchor recovery', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const rotated = rotatedName(nextDeployment.at + 15 * MIN);
    const rotatedLogs = original + line(nextDeployment.at + MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + 2 * MIN, '[error] rotated transition fault');
    const poll15 = advance(capture([[rotated, 'dev:1', rotatedLogs],
        ['node-red/current', 'dev:2', line(nextDeployment.at + 14 * MIN, '[info] current after rotation')]],
    nextDeployment.at + 15 * MIN), first.checkpoint, deployment, nextApplied);
    const poll30 = advance(capture([[rotated, 'dev:1', rotatedLogs],
        ['node-red/current', 'dev:2', line(nextDeployment.at + 14 * MIN, '[info] current after rotation') +
            line(nextDeployment.at + 29 * MIN, '[info] pending poll')]], nextDeployment.at + 30 * MIN),
    poll15.checkpoint, deployment, nextApplied);
    const recovered = advance(capture([[rotated, 'dev:1', rotatedLogs],
        ['node-red/current', 'dev:2', line(nextDeployment.at + 14 * MIN, '[info] current after rotation') +
            line(nextDeployment.at + 29 * MIN, '[info] pending poll')]], nextDeployment.at + 39 * MIN),
    poll30.checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.checkpoint.counts.errors, 1);
});

test('a fresh marker survives fully witnessed rotations during pending recovery', () => {
    const nextDeployment = { ...deployment, sha: 'b'.repeat(40), id: 21, at: start + 60 * MIN };
    const nextApplied = { ...applied, sha: nextDeployment.sha };
    const header = line(start, '[info] Started flows');
    const logs = [header + line(nextDeployment.at + MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + 3 * MIN, '[error] witnessed-rotation fault'),
    line(nextDeployment.at + 15 * MIN, '[error] second witnessed-rotation fault') +
        line(nextDeployment.at + 18 * MIN, '[info] B'), line(nextDeployment.at + 35 * MIN, '[info] C'),
    line(nextDeployment.at + 53 * MIN, '[info] D')];
    const entries = lastIndex => logs.slice(0, lastIndex + 1).map((content, index) => [
        index === lastIndex ? 'node-red/current' : rotatedName(nextDeployment.at + (8 + index * 21) * MIN),
        `dev:${index + 1}`, content
    ]);

    let checkpoint = anchored(header).checkpoint;
    for (const [minute, lastIndex] of [[12, 1], [27, 1], [42, 2], [57, 3]]) {
        const poll = advance(capture(entries(lastIndex), nextDeployment.at + minute * MIN), checkpoint,
            deployment, nextApplied);
        assert.equal(poll.checkpoint.transition.blocked, null, `continuity at +${minute} minutes`);
        checkpoint = poll.checkpoint;
    }

    const finalCapture = capture(entries(3), nextDeployment.at + 63 * MIN);
    const recovered = advance(finalCapture, checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.checkpoint.counts.errors, 2);
    assert.equal(advance(finalCapture, recovered.checkpoint, nextDeployment, nextApplied)
        .checkpoint.counts.errors, 2, 'both retained faults are counted once');

    const priorGap = { ...anchored(header).checkpoint, broken: 'unobserved-rotation' };
    const sameDeployment = advance(capture([['node-red/current', 'dev:1', header]], start + 3 * MIN), priorGap);
    assert.equal(sameDeployment.complete, false);
    assert.equal(sameDeployment.checkpoint.broken, 'unobserved-rotation');
    checkpoint = sameDeployment.checkpoint;
    for (const [minute, lastIndex] of [[12, 1], [27, 1], [42, 2], [57, 3]]) {
        checkpoint = advance(capture(entries(lastIndex), nextDeployment.at + minute * MIN), checkpoint,
            deployment, nextApplied).checkpoint;
    }
    const recoveredAfterPriorGap = advance(finalCapture, checkpoint, nextDeployment, nextApplied);
    assert.equal(recoveredAfterPriorGap.complete, true);
    assert.equal(recoveredAfterPriorGap.checkpoint.counts.errors, 2);
});

test('a missed rotation or a disappeared marker blocks old-file recovery', () => {
    const nextDeployment = { ...deployment, sha: 'b'.repeat(40), id: 21, at: start + 60 * MIN };
    const nextApplied = { ...applied, sha: nextDeployment.sha };
    const header = line(start, '[info] Started flows');
    const logs = [header + line(nextDeployment.at + MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + 3 * MIN, '[error] fault A'),
    line(nextDeployment.at + 15 * MIN, '[error] fault B'), line(nextDeployment.at + 35 * MIN, '[info] C'),
        line(nextDeployment.at + 53 * MIN, '[info] D')];
    const entries = (lastIndex, omitted = []) => logs.map((content, index) => [
        index === lastIndex ? 'node-red/current' : rotatedName(nextDeployment.at + (8 + index * 21) * MIN),
        `dev:${index + 1}`, content
    ]).filter((_, index) => index <= lastIndex && !omitted.includes(index));

    let checkpoint = anchored(header).checkpoint;
    for (const [minute, lastIndex] of [[12, 1], [27, 1], [57, 3]]) {
        checkpoint = advance(capture(entries(lastIndex), nextDeployment.at + minute * MIN), checkpoint,
            deployment, nextApplied).checkpoint;
    }
    const missed = advance(capture(entries(3), nextDeployment.at + 63 * MIN), checkpoint,
        nextDeployment, nextApplied);
    assert.equal(missed.complete, false);
    assert.ok(missed.reasons.includes('unobserved-rotation'));

    checkpoint = anchored(header).checkpoint;
    for (const [minute, lastIndex] of [[12, 1], [27, 1], [42, 2], [57, 3]]) {
        checkpoint = advance(capture(entries(lastIndex), nextDeployment.at + minute * MIN), checkpoint,
            deployment, nextApplied).checkpoint;
    }
    const markerLost = advance(capture(entries(3, [0]), nextDeployment.at + 63 * MIN), checkpoint,
        nextDeployment, nextApplied);
    assert.equal(markerLost.complete, false);
    assert.ok(markerLost.reasons.includes('deploy-marker-missing'));

    checkpoint = anchored(header).checkpoint;
    for (const [minute, lastIndex] of [[12, 1], [27, 1], [42, 2], [57, 3]]) {
        checkpoint = advance(capture(entries(lastIndex), nextDeployment.at + minute * MIN), checkpoint,
            deployment, nextApplied).checkpoint;
    }
    const missingIntermediate = advance(capture(entries(3, [1]), nextDeployment.at + 63 * MIN), checkpoint,
        nextDeployment, nextApplied);
    assert.equal(missingIntermediate.complete, false);
    assert.ok(missingIntermediate.reasons.includes('missing-file'));
    assert.equal(missingIntermediate.checkpoint.counts.errors, 1,
        'the missing rotated file cannot be silently omitted from a passing proof');
});

test('a missing intermediate rotation stays latched if it returns before the verified apply', () => {
    const nextDeployment = { ...deployment, sha: 'b'.repeat(40), id: 21, at: start + 4 * MIN };
    const nextApplied = { ...applied, sha: nextDeployment.sha };
    const header = line(start, '[info] Started flows');
    const rotatedA = rotatedName(start + 7 * MIN);
    const rotatedB = rotatedName(start + 8 * MIN);
    const marker = line(nextDeployment.at + MIN, '[info] Started modified nodes');
    const a = header + marker + line(nextDeployment.at + 2 * MIN, '[error] fault A');
    const b = line(nextDeployment.at + 3 * MIN, '[error] fault B');
    const c = line(nextDeployment.at + 5 * MIN, '[info] C');
    const laterMarker = line(nextDeployment.at + 7 * MIN, '[info] Started modified nodes');
    let checkpoint = anchored(header).checkpoint;
    const firstPoll = advance(capture([['node-red/current', 'dev:1', a]], start + 6 * MIN), checkpoint,
        deployment, nextApplied);
    checkpoint = firstPoll.checkpoint;
    const secondPoll = advance(capture([[rotatedA, 'dev:1', a], ['node-red/current', 'dev:2', b]],
        start + 7 * MIN), checkpoint, deployment, nextApplied);
    checkpoint = secondPoll.checkpoint;
    const thirdPoll = advance(capture([[rotatedA, 'dev:1', a], [rotatedB, 'dev:2', b],
        ['node-red/current', 'dev:3', c]], start + 8 * MIN), checkpoint, deployment, nextApplied);
    checkpoint = thirdPoll.checkpoint;
    const gap = advance(capture([[rotatedA, 'dev:1', a], ['node-red/current', 'dev:3', c]],
        start + 9 * MIN), checkpoint, deployment, nextApplied);
    assert.equal(gap.checkpoint.transition.blocked, 'missing-file');
    const returned = advance(capture([[rotatedA, 'dev:1', a], [rotatedB, 'dev:2', b],
        ['node-red/current', 'dev:3', c]], start + 10 * MIN), gap.checkpoint, deployment, nextApplied);
    assert.equal(returned.checkpoint.transition.blocked, 'missing-file');

    const result = advance(capture([[rotatedA, 'dev:1', a], [rotatedB, 'dev:2', b],
        ['node-red/current', 'dev:3', c + laterMarker]], start + 12 * MIN), returned.checkpoint,
    nextDeployment, nextApplied);
    assert.equal(result.complete, false);
    assert.ok(result.reasons.includes('missing-file'));
});

test('a marker in an older rotation still needs pending continuity proof', () => {
    const header = line(start, '[info] Started flows');
    const first = anchored(header);
    const nextDeployment = { ...deployment, sha: 'b'.repeat(40), id: 21, at: start + 10 * MIN };
    const nextApplied = { ...applied, sha: nextDeployment.sha };
    const entries = [header + line(nextDeployment.at + MIN, '[info] Started modified nodes'),
        line(nextDeployment.at + 12 * MIN, '[info] B'), line(nextDeployment.at + 20 * MIN, '[info] C'),
        line(nextDeployment.at + 28 * MIN, '[info] D')].map((content, index) => [
        index === 3 ? 'node-red/current' : rotatedName(nextDeployment.at + (8 + index * 8) * MIN),
        `dev:${index + 1}`, content
    ]);
    const result = advance(capture(entries, nextDeployment.at + 30 * MIN), first.checkpoint,
        nextDeployment, nextApplied);
    assert.equal(result.complete, false);
    assert.ok(result.reasons.includes('unobserved-rotation'));
});

test('unrelated older log aging before the transition frontier does not break recovery', () => {
    const older = rotatedName(start - MIN);
    const header = line(start, '[info] Started flows');
    const first = advance(capture([[older, 'dev:0', line(start - MIN, '[info] prior log')],
        ['node-red/current', 'dev:1', header]], start + MIN), null);
    const nextDeployment = { ...deployment, sha: 'b'.repeat(40), id: 21, at: start + 5 * MIN };
    const nextApplied = { ...applied, sha: nextDeployment.sha };
    const fresh = header + line(nextDeployment.at + MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + 2 * MIN, '[error] post-apply fault');
    const pending = advance(capture([['node-red/current', 'dev:1', fresh]], nextDeployment.at + 3 * MIN),
        first.checkpoint, deployment, nextApplied);
    assert.equal(pending.checkpoint.transition.blocked, null);
    const recovered = advance(capture([['node-red/current', 'dev:1', fresh]], nextDeployment.at + 4 * MIN),
        pending.checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.checkpoint.counts.errors, 1);
});

test('an unanchored checkpoint-missing state recovers only from a fresh post-boundary marker', () => {
    const before = line(start - 30 * MIN, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', before]], start + 2 * MIN), null);
    const old = { ...first.checkpoint, broken: 'checkpoint-missing' };
    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const transition = before + line(nextDeployment.at + MIN, '[info] Started flows');
    const pending = advance(capture([['node-red/current', 'dev:1', transition]], nextDeployment.at + 15 * MIN),
        old, deployment, nextApplied);
    const later = advance(capture([['node-red/current', 'dev:1', transition +
        line(nextDeployment.at + 29 * MIN, '[info] second pending poll')]], nextDeployment.at + 30 * MIN),
    pending.checkpoint, deployment, nextApplied);
    const recovered = advance(capture([['node-red/current', 'dev:1', transition +
        line(nextDeployment.at + 29 * MIN, '[info] second pending poll')]], nextDeployment.at + 39 * MIN),
    later.checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);

    const oldOnly = advance(capture([['node-red/current', 'dev:1', before]], nextDeployment.at + 39 * MIN),
        old, nextDeployment, nextApplied);
    assert.equal(oldOnly.complete, false);
    assert.ok(oldOnly.reasons.includes('deploy-marker-missing'));
});

test('transport failure latches a pending transition against later recovery', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const transition = original + line(nextDeployment.at + MIN, '[info] Started modified nodes');
    const pending = advance(capture([['node-red/current', 'dev:1', transition]], nextDeployment.at + 15 * MIN),
        first.checkpoint, deployment, nextApplied);
    const interrupted = breakLogCheckpoint(pending.checkpoint, 'capture-failed', deployment, true);
    assert.equal(interrupted.transition.blocked, 'capture-failed');
    const invalidated = advance(capture([['node-red/current', 'dev:1', transition +
        line(nextDeployment.at + 20 * MIN, '[info] prior report failure')]], nextDeployment.at + 21 * MIN),
    pending.checkpoint, deployment, nextApplied, { invalidCheckpoint: 'capture-failed' });
    assert.equal(invalidated.checkpoint.transition.blocked, 'capture-failed');
    const resumed = advance(capture([['node-red/current', 'dev:1', transition +
        line(nextDeployment.at + 38 * MIN, '[info] artifact visible')]], nextDeployment.at + 39 * MIN),
    interrupted, nextDeployment, nextApplied);
    assert.equal(resumed.complete, false);
    assert.ok(resumed.reasons.includes('capture-failed'));
    assert.equal(breakLogCheckpoint(pending.checkpoint, 'revision-change', deployment, true)
        .transition.blocked, 'revision-change');
});

test('a fresh same-SHA apply marker can reanchor after a failed pending transition', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const unrelatedRestart = original + line(start + 4 * MIN, '[info] Started modified nodes');
    const pending = advance(capture([['node-red/current', 'dev:1', unrelatedRestart]], start + 5 * MIN),
        first.checkpoint);
    const interrupted = breakLogCheckpoint(pending.checkpoint, 'capture-failed', deployment, true);
    const nextDeployment = { ...deployment, id: 21, at: start + 10 * MIN };
    const freshContent = unrelatedRestart + line(nextDeployment.at + MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + 2 * MIN, '[error] fresh deployment fault');
    const recovered = advance(capture([['node-red/current', 'dev:1', freshContent]], nextDeployment.at + 3 * MIN),
        interrupted, nextDeployment, applied);
    assert.equal(recovered.complete, true);
    assert.equal(recovered.checkpoint.counts.errors, 1);
});

test('a fresh same-SHA anchor cannot reuse an old marker or bytes already observed during recovery', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const unrelatedRestart = original + line(start + 4 * MIN, '[info] Started modified nodes');
    const pending = advance(capture([['node-red/current', 'dev:1', unrelatedRestart]], start + 5 * MIN),
        first.checkpoint);
    const interrupted = breakLogCheckpoint(pending.checkpoint, 'capture-failed', deployment, true);
    const nextDeployment = { ...deployment, id: 21, at: start + 10 * MIN };
    const freshMarker = line(nextDeployment.at + MIN, '[info] Started modified nodes');
    const observedMarker = advance(capture([['node-red/current', 'dev:1', unrelatedRestart + freshMarker]],
        nextDeployment.at + 2 * MIN), interrupted);
    const consumed = advance(capture([['node-red/current', 'dev:1', unrelatedRestart + freshMarker]],
        nextDeployment.at + 3 * MIN), observedMarker.checkpoint, nextDeployment, applied);
    assert.equal(consumed.complete, false);
    assert.ok(consumed.reasons.includes('capture-failed'));

    const oldMarkerOnly = advance(capture([['node-red/current', 'dev:1', unrelatedRestart]],
        nextDeployment.at + 3 * MIN), interrupted, nextDeployment, applied);
    assert.equal(oldMarkerOnly.complete, false);
    assert.ok(oldMarkerOnly.reasons.includes('capture-failed'));
});

test('a fresh same-SHA fallback anchor still requires a complete capture and current continuity', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const unrelatedRestart = original + line(start + 4 * MIN, '[info] Started modified nodes');
    const pending = advance(capture([['node-red/current', 'dev:1', unrelatedRestart]], start + 5 * MIN),
        first.checkpoint);
    const interrupted = breakLogCheckpoint(pending.checkpoint, 'capture-failed', deployment, true);
    const nextDeployment = { ...deployment, id: 21, at: start + 10 * MIN };
    const freshContent = unrelatedRestart + line(nextDeployment.at + MIN, '[info] Started modified nodes');
    const incompleteCapture = capture([['node-red/current', 'dev:1', freshContent]], nextDeployment.at + 2 * MIN,
        ['node-red/@ffffffffffffffffffffffff.s: EIO']);
    const incomplete = advance(incompleteCapture, interrupted, nextDeployment, applied);
    assert.equal(incomplete.complete, false);
    assert.ok(incomplete.reasons.includes('log-capture-incomplete'));

    const discontinuous = advance(capture([['node-red/current', 'dev:2', freshContent]], nextDeployment.at + 2 * MIN),
        interrupted, nextDeployment, applied);
    assert.equal(discontinuous.complete, false);
    assert.ok(discontinuous.reasons.includes('missing-file'));
});

test('a new live revision replaces an unrelated same-runtime transition boundary', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const unrelatedRestart = original + line(start + 4 * MIN, '[info] Started modified nodes');
    const preseeded = advance(capture([['node-red/current', 'dev:1', unrelatedRestart]], start + 5 * MIN),
        first.checkpoint);
    assert.equal(preseeded.checkpoint.transition.runtime.sha, deployment.sha);

    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const changed = unrelatedRestart + line(nextDeployment.at + MIN, '[info] Started flows');
    const poll15 = advance(capture([['node-red/current', 'dev:1', changed]], nextDeployment.at + 15 * MIN),
        preseeded.checkpoint, deployment, nextApplied);
    assert.equal(poll15.checkpoint.transition.runtime.sha, nextDeployment.sha);
    assert.equal(poll15.checkpoint.transition.boundary.observed[0].observedSize,
        Buffer.byteLength(unrelatedRestart));
    const poll30Content = changed + line(nextDeployment.at + 29 * MIN, '[info] pending poll');
    const poll30 = advance(capture([['node-red/current', 'dev:1', poll30Content]], nextDeployment.at + 30 * MIN),
        poll15.checkpoint, deployment, nextApplied);
    const recovered = advance(capture([['node-red/current', 'dev:1', poll30Content]], nextDeployment.at + 39 * MIN),
        poll30.checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);
});

test('same-SHA reapply recovery requires a startup marker newer than the verified apply', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const nextDeployment = { ...deployment, id: 21, at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const content = original + line(start + 4 * MIN, '[info] Started modified nodes') +
        line(nextDeployment.at + MIN, '[info] Started modified nodes');
    const pending = advance(capture([['node-red/current', 'dev:1', content]], nextDeployment.at + 15 * MIN),
        first.checkpoint);
    const later = advance(capture([['node-red/current', 'dev:1', content +
        line(nextDeployment.at + 29 * MIN, '[info] pending poll')]], nextDeployment.at + 30 * MIN), pending.checkpoint);
    const finalContent = content + line(nextDeployment.at + 29 * MIN, '[info] pending poll');
    const recovered = advance(capture([['node-red/current', 'dev:1', finalContent]], nextDeployment.at + 39 * MIN),
        later.checkpoint, nextDeployment, nextApplied);
    assert.equal(recovered.complete, true);

    const noNewMarker = advance(capture([['node-red/current', 'dev:1', original]], nextDeployment.at + 39 * MIN),
        first.checkpoint, nextDeployment, nextApplied);
    assert.equal(noNewMarker.complete, false);
    assert.ok(noNewMarker.reasons.includes('deploy-marker-missing'));
});

test('version 4 checkpoints migrate without losing their existing frontier', () => {
    const original = line(start, '[info] Started flows');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + MIN), null);
    const legacy = { ...first.checkpoint, version: 4 };
    delete legacy.transition;
    const migrated = advance(capture([['node-red/current', 'dev:1', original +
        line(start + 2 * MIN, '[info] after migration')]], start + 3 * MIN), legacy);
    assert.equal(migrated.complete, true);
    assert.equal(migrated.checkpoint.version, 5);
    assert.equal(migrated.checkpoint.frontier.identity, 'dev:1');
});

test('transition recovery rejects consumed, stale, incomplete, missing-frontier and mismatched evidence', () => {
    const original = line(start, '[info] Started flows') + line(start + MIN, '[info] old frontier');
    const first = advance(capture([['node-red/current', 'dev:1', original]], start + 2 * MIN), null);
    const nextDeployment = { id: 21, sha: 'b'.repeat(40), d: 'd#323', i: 'i#171', at: start + 10 * MIN };
    const nextApplied = { sha: nextDeployment.sha, d: nextDeployment.d, i: nextDeployment.i };
    const marker = line(nextDeployment.at + MIN, '[info] Started modified nodes');
    const pending = advance(capture([['node-red/current', 'dev:1', original + marker]], nextDeployment.at + 15 * MIN),
        first.checkpoint, deployment, nextApplied);
    const broken = advance(capture([['node-red/current', 'dev:1', original + marker +
        line(nextDeployment.at + 29 * MIN, '[info] pending poll')]], nextDeployment.at + 30 * MIN),
    pending.checkpoint, deployment, nextApplied).checkpoint;
    const pendingWithoutMarker = advance(capture([['node-red/current', 'dev:1', original +
        line(nextDeployment.at + 14 * MIN, '[info] pending poll')]], nextDeployment.at + 15 * MIN),
    first.checkpoint, deployment, nextApplied);
    const brokenWithoutMarker = advance(capture([['node-red/current', 'dev:1', original +
        line(nextDeployment.at + 14 * MIN, '[info] pending poll') +
        line(nextDeployment.at + 29 * MIN, '[info] second pending poll')]], nextDeployment.at + 30 * MIN),
    pendingWithoutMarker.checkpoint, deployment, nextApplied).checkpoint;

    const check = (value, appliedRevision = nextApplied) => advance(value, broken, nextDeployment, appliedRevision);
    const noFreshMarker = advance(capture([['node-red/current', 'dev:1', original +
        line(nextDeployment.at + 14 * MIN, '[info] pending poll') +
        line(nextDeployment.at + 29 * MIN, '[info] second pending poll') +
        line(nextDeployment.at + 38 * MIN, '[info] no new start')]], nextDeployment.at + 39 * MIN),
    brokenWithoutMarker, nextDeployment, nextApplied);
    assert.equal(noFreshMarker.complete, false, 'the consumed old anchor cannot stand in for the new apply marker');
    assert.ok(noFreshMarker.reasons.includes('deploy-marker-missing'), JSON.stringify(noFreshMarker.reasons));

    const stale = advance(capture([['node-red/current', 'dev:1', original +
        line(nextDeployment.at + 14 * MIN, '[info] pending poll') +
        line(nextDeployment.at + 29 * MIN, '[info] second pending poll') +
        line(nextDeployment.at - MIN, '[info] Started modified nodes')]], nextDeployment.at + 39 * MIN),
    brokenWithoutMarker, nextDeployment, nextApplied);
    assert.equal(stale.complete, false);
    assert.ok(stale.reasons.includes('deploy-marker-missing'), JSON.stringify(stale.reasons));

    const incompleteCapture = capture([['node-red/current', 'dev:1', original + marker]], nextDeployment.at + 39 * MIN,
        ['node-red/@ffffffffffffffffffffffff.s: EIO']);
    const incomplete = check(incompleteCapture);
    assert.equal(incomplete.complete, false);
    assert.ok(incomplete.reasons.includes('log-capture-incomplete'));

    const missingFrontier = check(capture([['node-red/current', 'dev:2', original + marker]], nextDeployment.at + 39 * MIN));
    assert.equal(missingFrontier.complete, false);
    assert.ok(missingFrontier.reasons.includes('missing-file'));

    const mismatched = check(capture([['node-red/current', 'dev:1', original + marker]], nextDeployment.at + 39 * MIN),
        { ...nextApplied, sha: 'c'.repeat(40) });
    assert.equal(mismatched.complete, false);
    assert.ok(mismatched.reasons.includes('revision-change'));
});

test('a rotated marker without a readable current file is stored as valid but unanchored evidence', () => {
    const content = line(start, '[info] Started flows') + line(start + MIN, '[error] readable rotated fault');
    const failedCurrent = advance(capture([[rotatedName(start + 2 * MIN), 'dev:1', content]], start + 3 * MIN,
        ['node-red/current: EIO']), null);
    assert.equal(failedCurrent.complete, false);
    assert.equal(failedCurrent.checkpoint.anchored, false);
    assert.equal(failedCurrent.checkpoint.frontier, null);
    assert.equal(failedCurrent.checkpoint.counts.errors, 1);
    assert.equal(advance(capture([[rotatedName(start + 2 * MIN), 'dev:1', content],
        ['node-red/current', 'dev:2', line(start + 2 * MIN, '[info] current')]], start + 4 * MIN),
    failedCurrent.checkpoint).checkpoint.broken, 'log-capture-incomplete');
});

test('duplicate file identities break coverage but retain deduplicated readable faults', () => {
    const content = line(start, '[info] Started flows') + line(start + MIN, '[error] duplicate-visible fault');
    const duplicate = advance(capture([[rotatedName(start + 2 * MIN), 'dev:1', content],
        ['node-red/current', 'dev:1', content]], start + 3 * MIN), null);
    assert.equal(duplicate.complete, false);
    assert.ok(duplicate.reasons.includes('duplicate-log-identity'));
    assert.equal(duplicate.checkpoint.counts.errors, 1);
    assert.equal(duplicate.records.filter(record => record.line.includes('duplicate-visible fault')).length, 1);
    const later = advance(capture([['node-red/current', 'dev:2', line(start + 3 * MIN, '[info] later')]], start + 4 * MIN),
        duplicate.checkpoint);
    assert.equal(later.complete, false);
    assert.equal(later.checkpoint.counts.errors, 1);
});

test('stable files retain observed faults when another rotated file is unstable', () => {
    const current = line(start, '[info] Started flows') + line(start + MIN, '[error] stable current fault');
    const rotated = rotatedName(start + 2 * MIN);
    const partial = capture([[rotated, 'dev:0', line(start, '[info] unstable rotation')],
        ['node-red/current', 'dev:1', current]], start + 3 * MIN);
    partial.logFiles[rotated].stable = false;
    const first = advance(partial, null);
    assert.equal(first.complete, false);
    assert.ok(first.reasons.includes('log-capture-incomplete'));
    assert.equal(first.checkpoint.counts.errors, 1);

    const later = advance(capture([['node-red/current', 'dev:2', line(start + 4 * MIN, '[info] clean later poll')]],
        start + 5 * MIN), first.checkpoint);
    assert.equal(later.complete, false);
    assert.equal(later.checkpoint.counts.errors, 1);
});

test('a temporarily unreadable rotated file retains its scan offset and does not recount on recovery', () => {
    const rotated = rotatedName(start + 2 * MIN);
    const fault = line(start + MIN, '[error] rotated fault');
    const firstCapture = capture([[rotated, 'dev:0', fault],
        ['node-red/current', 'dev:1', line(start, '[info] Started flows')]], start + 3 * MIN);
    const first = advance(firstCapture, null);
    assert.equal(first.checkpoint.counts.errors, 1);

    const unstableCapture = capture([[rotated, 'dev:0', fault],
        ['node-red/current', 'dev:1', line(start, '[info] Started flows') + line(start + 2 * MIN, '[info] current')]],
    start + 4 * MIN);
    unstableCapture.logFiles[rotated].stable = false;
    const unstable = advance(unstableCapture, first.checkpoint);
    assert.equal(unstable.complete, false);
    assert.equal(unstable.checkpoint.counts.errors, 1);

    const restored = advance(capture([[rotated, 'dev:0', fault],
        ['node-red/current', 'dev:1', line(start, '[info] Started flows') + line(start + 2 * MIN, '[info] current')]],
    start + 5 * MIN), unstable.checkpoint);
    assert.equal(restored.complete, false);
    assert.equal(restored.checkpoint.counts.errors, 1);
});

test('a rotated file omitted after an I/O error retains its offset for restoration', () => {
    const rotated = rotatedName(start + 2 * MIN);
    const fault = line(start + MIN, '[error] temporarily missing rotated fault');
    const first = advance(capture([[rotated, 'dev:0', fault],
        ['node-red/current', 'dev:1', line(start, '[info] Started flows')]], start + 3 * MIN), null);
    assert.equal(first.checkpoint.counts.errors, 1);

    const missing = advance(capture([['node-red/current', 'dev:1', line(start, '[info] Started flows')]],
        start + 4 * MIN, [`${rotated}: EIO`]), first.checkpoint);
    assert.equal(missing.checkpoint.counts.errors, 1);
    assert.ok(missing.checkpoint.observed.some(file => file.identity === 'dev:0'));

    const restored = advance(capture([[rotated, 'dev:0', fault],
        ['node-red/current', 'dev:1', line(start, '[info] Started flows')]], start + 5 * MIN), missing.checkpoint);
    assert.equal(restored.checkpoint.counts.errors, 1);
});

test('a rotated unreadable frontier retains its offset across the current-to-rotation rename', () => {
    const rotated = rotatedName(start + 2 * MIN);
    const content = line(start, '[info] Started flows') + line(start + MIN, '[error] rotated frontier fault');
    const first = advance(capture([['node-red/current', 'dev:A', content]], start + 2 * MIN), null);
    assert.equal(first.checkpoint.counts.errors, 1);

    const missing = advance(capture([['node-red/current', 'dev:B', line(start + 3 * MIN, '[info] current B')]],
        start + 4 * MIN, [`${rotated}: EIO`]), first.checkpoint);
    assert.equal(missing.checkpoint.counts.errors, 1);
    assert.ok(missing.checkpoint.observed.some(file => file.identity === 'dev:A'));

    const restored = advance(capture([[rotated, 'dev:A', content],
        ['node-red/current', 'dev:B', line(start + 3 * MIN, '[info] current B')]], start + 5 * MIN), missing.checkpoint);
    assert.equal(restored.checkpoint.counts.errors, 1);
});

test('repeated rotated-file I/O failures retain offsets until recovery', () => {
    const rotated = rotatedName(start + 2 * MIN);
    const content = line(start, '[info] Started flows') + line(start + MIN, '[error] preserved through repeated EIO');
    const first = advance(capture([['node-red/current', 'dev:A', content]], start + 2 * MIN), null);
    const poll1 = advance(capture([['node-red/current', 'dev:B', line(start + 3 * MIN, '[info] current B')]],
        start + 4 * MIN, [`${rotated}: EIO`]), first.checkpoint);
    const poll2Content = line(start + 3 * MIN, '[info] current B') + line(start + 4 * MIN, '[info] current B continued');
    const poll2 = advance(capture([['node-red/current', 'dev:B', poll2Content]], start + 5 * MIN,
        [`${rotated}: EIO`]), poll1.checkpoint);
    assert.equal(poll2.checkpoint.counts.errors, 1);
    assert.ok(poll2.checkpoint.observed.some(file => file.identity === 'dev:A'));
    assert.ok(poll2.checkpoint.observed.length <= MAX_FILES);

    const unchanged = advance(capture([[rotated, 'dev:A', content],
        ['node-red/current', 'dev:B', poll2Content]], start + 6 * MIN), poll2.checkpoint);
    assert.equal(unchanged.checkpoint.counts.errors, 1);

    const withNewFault = advance(capture([[rotated, 'dev:A', content +
        line(start + 5 * MIN, '[error] appended after recovery')],
    ['node-red/current', 'dev:B', poll2Content]], start + 6 * MIN), poll2.checkpoint);
    assert.equal(withNewFault.checkpoint.counts.errors, 2);
});

test('all unstable files preserve prior observations without duplicating identities', () => {
    const content = line(start, '[info] Started flows') + line(start + MIN, '[info] initial');
    const first = advance(capture([['node-red/current', 'dev:1', content]], start + 2 * MIN), null);
    const rotated = rotatedName(start + 3 * MIN);
    const second = advance(capture([[rotated, 'dev:1', content],
        ['node-red/current', 'dev:2', line(start + 2 * MIN, '[info] current')]], start + 3 * MIN), first.checkpoint);
    const unstable = capture([[rotated, 'dev:1', content],
        ['node-red/current', 'dev:2', line(start + 2 * MIN, '[info] current')]], start + 4 * MIN);
    for (const meta of Object.values(unstable.logFiles)) meta.stable = false;

    const result = advance(unstable, second.checkpoint);
    const identities = result.checkpoint.observed.map(file => file.identity);
    assert.equal(new Set(identities).size, identities.length);
    const next = advance(unstable, result.checkpoint);
    assert.ok(!next.reasons.includes('checkpoint-corrupt'));
});

test('an expired verified anchor retires its inode while retaining the continuity proof', () => {
    const content = line(start, '[info] Started flows') + line(start + MIN, '[info] initial');
    const first = anchored(content);
    const second = advance(capture([[rotatedName(start + 3 * MIN), 'dev:1', content],
        ['node-red/current', 'dev:2', line(start + 2 * MIN, '[info] second')]], start + 3 * MIN), first.checkpoint);
    assert.equal(second.complete, true);
    const expired = advance(capture([[rotatedName(start + 4 * MIN), 'dev:2', line(start + 2 * MIN, '[info] second')],
        ['node-red/current', 'dev:3', line(start + 3 * MIN, '[info] third')]], start + 4 * MIN), second.checkpoint);
    assert.equal(expired.complete, true);
    assert.equal(expired.checkpoint.anchor.identity, null);
    const reused = advance(capture([[rotatedName(start + 5 * MIN), 'dev:3', line(start + 3 * MIN, '[info] third')],
        ['node-red/current', 'dev:1', line(start + 4 * MIN, '[info] reused inode')]], start + 5 * MIN), expired.checkpoint);
    assert.equal(reused.complete, true);
    assert.equal(reused.checkpoint.anchored, true);
});

test('an in-window fault before the deploy marker is still persisted', () => {
    const beforeMarker = line(start, '[error] marker-adjacent controller fault') + line(start, '[info] Started flows');
    const result = advance(capture([['node-red/current', 'dev:1', beforeMarker]], start + MIN), null);
    assert.equal(result.complete, true);
    assert.equal(result.checkpoint.counts.errors, 1);
});

test('removed frontier, truncated file, unstable reads and revision changes fail closed', () => {
    const original = line(start, '[info] Started flows') + line(start + MIN, '[info] record');
    const first = anchored(original);
    const removed = capture([['node-red/current', 'dev:2', line(start + 3 * MIN, '[info] new')]], start + 4 * MIN);
    assert.ok(advance(removed, first.checkpoint).reasons.includes('missing-file'));

    const unstable = capture([['node-red/current', 'dev:1', original]], start + 4 * MIN,
        ['node-red/current: log rotation during capture']);
    assert.ok(advance(unstable, first.checkpoint).reasons.includes('log-capture-incomplete'));

    assert.ok(advance(capture([['node-red/current', 'dev:1', original]], start + 4 * MIN), first.checkpoint,
        deployment, { ...applied, sha: 'b'.repeat(40) }).reasons.includes('revision-change'));
});

function replay({ removeAt = -1, retention = 3 } = {}) {
    let current = { identity: 'inode-0', content: line(start, '[info] Started flows') };
    let rotations = [];
    let previous = null;
    let complete = 0;
    const reasonCounts = {};
    for (let index = 0; index < 96; index++) {
        const at = start + (index + 1) * 15 * MIN;
        if (index && index % 2 === 0) {
            rotations.push({ name: rotatedName(at), ...current });
            if (index === removeAt) rotations.pop();
            rotations = rotations.slice(-retention);
            current = { identity: `inode-${index}`, content: '' };
        }
        current.content += line(at, `[info] synthetic capture ${index}`);
        const sample = capture([...rotations.map(file => [file.name, file.identity, file.content]),
            ['node-red/current', current.identity, current.content]], at);
        const result = advance(sample, previous);
        previous = result.checkpoint;
        if (result.complete) complete++;
        for (const reason of result.reasons) reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
    }
    return { complete, checkpoint: previous, reasonCounts };
}

test('96-capture replay proves continuity with 30-minute rotations and three-file retention', () => {
    const positive = replay();
    assert.equal(positive.complete, 96);
    assert.equal(positive.checkpoint.counts.errors, 0);
    assert.deepEqual(positive.reasonCounts, {});

    const negative = replay({ removeAt: 50 });
    assert.equal(negative.complete, 50);
    assert.ok(negative.reasonCounts['missing-file'] > 0);
    console.log(`log continuity replay: positive coverage ${positive.complete}/96 (30-minute rotations, 3-file retention); ` +
        `reasons none; negative coverage ${negative.complete}/96; reason counts ${JSON.stringify(negative.reasonCounts)}`);
});
