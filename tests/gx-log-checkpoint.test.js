'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { advanceLogCheckpoint } = require('../tools/gx/log-checkpoint');

const MIN = 60000;
const start = Date.UTC(2026, 11, 1);
const deployment = { sha: 'a'.repeat(40), d: 'd#322', i: 'i#170', at: start };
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

test('disjoint single and multiple rotations continue from saved identity and offset', () => {
    const first = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[info] first')]], start + 2 * MIN);
    const initial = advance(first, null);
    assert.equal(initial.complete, true);
    assert.equal(initial.checkpoint.counts.records, 1);

    const second = capture([[rotatedName(start + 10 * MIN), 'dev:1', Buffer.from(first.files['node-red/current'], 'base64').toString()],
        [rotatedName(start + 20 * MIN), 'dev:2', line(start + 5 * MIN, '[info] second')],
        ['node-red/current', 'dev:3', line(start + 6 * MIN, '[info] third')]], start + 7 * MIN);
    const continued = advance(second, initial.checkpoint);
    assert.equal(continued.complete, true);
    assert.equal(continued.records.length, 2);
    assert.equal(continued.checkpoint.counts.records, 3);
});

test('restart recovery consumes only bytes after the persisted completed-record cursor', () => {
    const first = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[warn] persistent warning')]], start + 2 * MIN);
    const initial = advance(first, null);
    const reloaded = JSON.parse(JSON.stringify(initial.checkpoint));
    const next = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[warn] persistent warning') + line(start + 2 * MIN, '[info] after restart')]], start + 3 * MIN);
    const resumed = advance(next, reloaded);
    assert.equal(resumed.complete, true);
    assert.equal(resumed.records.length, 1);
    assert.equal(resumed.checkpoint.counts.records, 2);
    assert.equal(resumed.checkpoint.counts.warnings, 1);
});

test('partial trailing lines are not consumed until newline completes the record', () => {
    const partialText = line(start, '[info] Started flows') + `${timestamp(start + MIN)}[error] unfinished`;
    const first = capture([['node-red/current', 'dev:1', partialText]], start + 2 * MIN);
    const initial = advance(first, null);
    assert.equal(initial.complete, true);
    assert.equal(initial.checkpoint.counts.errors, 0);
    const finished = capture([['node-red/current', 'dev:1', `${partialText}\n`]], start + 3 * MIN);
    const next = advance(finished, initial.checkpoint);
    assert.equal(next.complete, true);
    assert.equal(next.records.length, 1);
    assert.equal(next.checkpoint.counts.errors, 1);
});

test('repeated captures do not count a completed record twice', () => {
    const sample = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[error] repeated message')]], start + 2 * MIN);
    const first = advance(sample, null);
    const repeated = advance(sample, first.checkpoint);
    assert.equal(repeated.complete, true);
    assert.equal(repeated.records.length, 0);
    assert.equal(repeated.checkpoint.counts.errors, 1);

    const repeatedMessage = capture([['node-red/current', 'dev:2', line(start, '[info] Started flows') +
        line(start + MIN, '[error] same message') + line(start + 2 * MIN, '[error] same message')]], start + 3 * MIN);
    assert.equal(advance(repeatedMessage, null).checkpoint.counts.errors, 2);
});

test('removed, truncated, or replaced checkpointed files break coverage', () => {
    const original = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[info] record')]], start + 2 * MIN);
    const first = advance(original, null);
    const removed = capture([['node-red/current', 'dev:2', line(start + 3 * MIN, '[info] new')]], start + 4 * MIN);
    assert.ok(advance(removed, first.checkpoint).reasons.includes('missing-file'));

    const truncated = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows')]], start + 4 * MIN);
    const truncatedResult = advance(truncated, first.checkpoint);
    assert.equal(truncatedResult.complete, false);
    assert.ok(truncatedResult.reasons.length > 0);

    const replaced = capture([['node-red/current', 'dev:2', line(start, '[info] Started flows') +
        line(start + 3 * MIN, '[info] new')]], start + 4 * MIN);
    const replacedResult = advance(replaced, first.checkpoint);
    assert.equal(replacedResult.complete, false);
    assert.ok(replacedResult.reasons.length > 0);
});

test('missing intermediate rotations, failed reads, unstable capture, corrupt checkpoint and revision changes fail closed', () => {
    const base = capture([['node-red/current', 'dev:1', line(start, '[info] Started flows') +
        line(start + MIN, '[info] initial')]], start + 2 * MIN);
    const first = advance(base, null);
    const middle = rotatedName(start + 5 * MIN);
    const next = capture([[rotatedName(start + 4 * MIN), 'dev:1', Buffer.from(base.files['node-red/current'], 'base64').toString()],
        [middle, 'dev:2', line(start + 3 * MIN, '[info] middle')],
        ['node-red/current', 'dev:3', line(start + 4 * MIN, '[info] newest')]], start + 5 * MIN);
    const second = advance(next, first.checkpoint);
    assert.equal(second.complete, true);
    const withoutMiddle = capture([[rotatedName(start + 4 * MIN), 'dev:1', Buffer.from(base.files['node-red/current'], 'base64').toString()],
        ['node-red/current', 'dev:3', line(start + 4 * MIN, '[info] newest')]], start + 6 * MIN);
    assert.ok(advance(withoutMiddle, second.checkpoint).reasons.includes('missing-file'));

    assert.ok(advance(base, null, deployment, applied, { invalidCheckpoint: 'checkpoint-invalid' }).reasons.includes('checkpoint-invalid'));
    assert.ok(advance({ ...base, unavailable: ['node-red/current: EIO'] }, first.checkpoint).reasons.includes('log-capture-incomplete'));
    assert.ok(advance({ ...base, unavailable: ['node-red/current: log rotation or identity change during capture'] },
        first.checkpoint).reasons.includes('log-capture-incomplete'));
    assert.ok(advance(base, first.checkpoint, deployment, { ...applied, sha: 'b'.repeat(40) }).reasons.includes('revision-change'));
});

function replay(removeAt = -1) {
    let current = { identity: 'inode-0', content: line(start, '[info] Started flows') +
        line(start + MIN, '[info] synthetic capture 0') };
    const rotations = [];
    let previous = null;
    let complete = 0;
    const reasonCounts = {};
    for (let index = 0; index < 96; index++) {
        const at = start + (index + 1) * 15 * MIN;
        if (index) {
            if (index % 2 === 0) {
                rotations.push({ name: rotatedName(at), ...current });
                current = { identity: `inode-${index}`, content: '' };
            }
            current.content += line(at, `[info] synthetic capture ${index}`);
        }
        if (index === removeAt && rotations.length > 1) rotations.splice(1, 1);
        const sample = capture([...rotations.map(file => [file.name, file.identity, file.content]),
            ['node-red/current', current.identity, current.content]], at);
        const result = advance(sample, previous);
        previous = result.checkpoint;
        if (result.complete) complete++;
        for (const reason of result.reasons) reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
    }
    return { complete, checkpoint: previous, reasonCounts };
}

test('96-capture synthetic 24-hour replay stays continuous; removing a file never passes again', () => {
    const positive = replay();
    assert.equal(positive.complete, 96);
    assert.equal(positive.checkpoint.counts.records, 96);
    assert.deepEqual(positive.reasonCounts, {});

    const negative = replay(50);
    assert.ok(negative.complete < 96);
    assert.equal(negative.complete, 50);
    assert.ok(negative.reasonCounts['missing-file'] > 0);
    console.log(`log continuity replay: positive coverage ${positive.complete}/96; reasons none; negative coverage ${negative.complete}/96; reason counts ${JSON.stringify(negative.reasonCounts)}`);
});
