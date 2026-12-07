'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnDocker } = require('../docker-command');
const ROOT = path.resolve(__dirname, '..', '..', '..');

const probe = spawnDocker(['compose', 'version']);
const composeSkip = probe.status === 0 ? false :
    `Docker Compose unavailable: ${probe.error?.message || probe.stderr?.trim() || `exit ${probe.status}`}`;
if (process.env.CI && composeSkip) throw new Error(`Docker Compose is required for fixture isolation tests in CI: ${composeSkip}`);
const cwd = path.join(ROOT, 'tools', 'test-gx');

function config({ fixture = false, backup, ports } = {}) {
    const env = { ...process.env };
    for (const key of ['TEST_GX_BACKUP', 'TEST_GX_TAG', 'TEST_GX_PALETTE', 'TEST_GX_NODERED_VERSION',
        'TEST_GX_SIM', 'COMPOSE_FILE', 'COMPOSE_PROFILES', 'TEST_GX_ADMIN_PORT', 'TEST_GX_SSH_PORT',
        'TEST_GX_API_PORT', 'TEST_GX_DBUS_PORT', 'TEST_GX_WEB_PORT']) delete env[key];
    if (backup) env.TEST_GX_BACKUP = backup;
    Object.assign(env, ports);
    const args = ['compose', '-p', 'test-gx-config-test', '-f', 'docker-compose.yml'];
    if (fixture) args.push('-f', 'docker-compose.fixture.yml');
    args.push('config', '--format', 'json');
    const result = spawnDocker(args, { cwd, env });
    if (result.error) throw result.error;
    return result;
}

test('bare Compose requires a backup before starting any services', { skip: composeSkip }, () => {
    const result = config();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SET_TEST_GX_BACKUP_OR_USE_FIXTURE_OVERRIDE/);
});

test('backup Compose keeps the original services and localhost ports', { skip: composeSkip }, () => {
    const backup = path.join(cwd, 'example-backup');
    const result = config({ backup });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(parsed.services).sort(), ['mosquitto', 'nodered', 'venus']);
    assert.notEqual(parsed.networks.default.internal, true);
    const ports = ['nodered', 'venus'].flatMap(name => parsed.services[name].ports);
    assert.deepEqual(ports.map(port => Number(port.published)).sort((a, b) => a - b),
        [1881, 2222, 3000, 8080, 8081]);
    assert.ok(ports.every(port => port.host_ip === '127.0.0.1'));
    assert.equal(parsed.services.nodered.image, 'test-gx-nodered:local');
    assert.equal(parsed.services.nodered.build.additional_contexts.backup, backup);
});

test('fixture override isolates the stack and exposes only the five gateway ports', { skip: composeSkip }, () => {
    const result = config({ fixture: true });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    const gateway = parsed.services['fixture-gateway'];
    assert.equal(parsed.networks.default.internal, true);
    assert.equal(parsed.services.nodered.build.additional_contexts.backup, path.join(cwd, 'fixture-synthetic'));
    for (const name of ['nodered', 'venus', 'mosquitto']) {
        assert.deepEqual(Object.keys(parsed.services[name].networks), ['default']);
    }
    assert.ok(!parsed.services.nodered.ports);
    assert.ok(!parsed.services.venus.ports);
    assert.deepEqual(Object.keys(gateway.networks).sort(), ['default', 'fixture-ingress']);
    assert.deepEqual(gateway.ports.map(port => Number(port.published)).sort((a, b) => a - b),
        [1881, 2222, 3000, 8080, 8081]);
    assert.ok(gateway.ports.every(port => port.host_ip === '127.0.0.1'));
    assert.match(gateway.image, /^alpine\/socat:1\.8\.0\.3@sha256:/);
});

test('the isolation override retains an explicitly selected backup source', { skip: composeSkip }, () => {
    const backup = path.join(cwd, 'example-backup');
    const result = config({ fixture: true, backup });
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.services.nodered.build.additional_contexts.backup, backup);
    assert.equal(parsed.networks.default.internal, true);
});

test('a parallel lane changes only the localhost side of fixture gateway ports', { skip: composeSkip }, () => {
    const result = config({ fixture: true, ports: {
        TEST_GX_ADMIN_PORT: '1981', TEST_GX_SSH_PORT: '2322', TEST_GX_DBUS_PORT: '3100',
        TEST_GX_WEB_PORT: '8180', TEST_GX_API_PORT: '8181'
    } });
    assert.equal(result.status, 0, result.stderr);
    const gateway = JSON.parse(result.stdout).services['fixture-gateway'];
    assert.deepEqual(gateway.ports.map(({ host_ip, published, target }) => [host_ip, Number(published), target])
        .sort((a, b) => a[2] - b[2]), [
        ['127.0.0.1', 1981, 1881], ['127.0.0.1', 2322, 2222], ['127.0.0.1', 3100, 3000],
        ['127.0.0.1', 8180, 8080], ['127.0.0.1', 8181, 8081]
    ]);
});
