'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { isDockerUnavailable, runDocker } = require('../tools/test-gx/docker-command');

test('Docker deadline kills a hung CLI and surfaces an unavailable engine', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-gx-docker-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const windows = process.platform === 'win32';
    const docker = path.join(dir, windows ? 'docker.exe' : 'docker');
    if (windows) fs.copyFileSync(process.execPath, docker);
    else fs.symlinkSync(process.execPath, docker);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
    env.PATH = dir;
    assert.equal(runDocker(['-p', '"ready"'], { env, cwd: dir }).trim(), 'ready');
    assert.throws(() => runDocker(['-e', 'process.exit(7)'], { env, cwd: dir }), /failed: exit 7/);
    assert.throws(() => runDocker(['-e', 'setInterval(() => {}, 100)'], { env, cwd: dir, timeout: 200 }),
        error => isDockerUnavailable(error) && /Docker is not running \/ not responding.*timed out/.test(error.message));

    const runner = path.join(__dirname, '..', 'tools', 'test-gx', 'run-scenarios.js');
    const result = spawnSync(process.execPath, [runner, '--file', 'trivial.yml'], {
        cwd: dir, env, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL'
    });
    assert.ifError(result.error);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Docker is not running \/ not responding/);
});
