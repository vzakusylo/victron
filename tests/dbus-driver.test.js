'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('pinned D-Bus driver contains a late Hello write error and the next read succeeds', () => {
    const fixture = path.join(__dirname, 'fixtures', 'dbus-late-write-child.js');
    const run = (...args) => spawnSync(process.execPath, [fixture, ...args], { encoding: 'utf8', timeout: 10000 });

    const unfixed = run('--omit-hello-callback');
    assert.ifError(unfixed.error);
    assert.equal(unfixed.status, 1, unfixed.stderr);
    assert.match(unfixed.stderr, /ERR_STREAM_WRITE_AFTER_END/);
    assert.match(unfixed.stderr, /at doCallback/);

    const fixed = run();
    assert.ifError(fixed.error);
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.match(fixed.stdout, /Late driver write contained; next read succeeded/);
    assert.equal(fixed.stderr, '');
});
