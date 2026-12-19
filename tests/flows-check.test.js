'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const run = (dir, command) => spawnSync(process.execPath, [path.join(dir, 'tools', 'flows.js'), command], { encoding: 'utf8' });
const check = dir => run(dir, 'check');

function flowFixture(t, flows) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flows-check-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.cpSync(path.join(root, 'tools', 'perf'), path.join(dir, 'tools', 'perf'), { recursive: true });
    for (const file of ['flows.js', 'includes.js', 'anenji-topology.js', 'rooms-topology.js']) {
        fs.copyFileSync(path.join(root, 'tools', file), path.join(dir, 'tools', file));
    }
    fs.writeFileSync(path.join(dir, 'flows.json'), JSON.stringify([{ id: 'tab', type: 'tab', label: 'd#1 Test' }, ...flows], null, 2));
    return dir;
}

test('repository flow has no unapproved unwired inputs', () => {
    const result = check(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('sync appends the local sensor feature argument to the exec command', t => {
    const dir = flowFixture(t, [{ id: 'hpls-exec-01', type: 'exec', name: 'Read local battery sensors', addpay: '',
        z: 'tab', wires: [[], [], []] }]);
    let result = run(dir, 'sync');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    let flows = JSON.parse(fs.readFileSync(path.join(dir, 'flows.json'), 'utf8'));
    assert.equal(flows.find(node => node.id === 'hpls-exec-01').addpay, 'payload');
    result = check(dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);

    flows.find(node => node.id === 'hpls-exec-01').addpay = '';
    fs.writeFileSync(path.join(dir, 'flows.json'), JSON.stringify(flows, null, 2));
    result = check(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Heat-pump local sensor flag wiring differs/);
});

test('flows check rejects unwired inputs and injects but accepts a wired inject', t => {
    const dir = flowFixture(t, [
        { id: 'sink', type: 'debug', z: 'tab', wires: [] },
        { id: 'wired', type: 'inject', z: 'tab', wires: [[], ['sink']] },
        { id: 'unused-inject', type: 'inject', z: 'tab', wires: [[]] },
        { id: 'unused-battery', type: 'victron-input-battery', z: 'tab' },
        { id: 'unused-http', type: 'http in', z: 'tab', wires: [[]] }
    ]);
    const result = check(dir);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    for (const id of ['unused-inject', 'unused-battery', 'unused-http']) {
        assert.match(result.stderr, new RegExp(`${id}.*unwired`));
    }
    assert.doesNotMatch(result.stderr, /\bwired\b.*unwired/);
});

test('sync expands On Stop includes into finalize and check detects drift and invalid syntax', t => {
    const dir = flowFixture(t, [{ id: 'writer', type: 'function', name: 'Writer', z: 'tab', outputs: 1, wires: [[]], func: 'return msg;' }]);
    const stop = path.join(dir, '01 Writer.stop.js');
    const helper = path.join(dir, 'lib', 'stop.js');
    fs.mkdirSync(path.dirname(helper));
    fs.writeFileSync(stop, '// #include lib/stop.js\n');
    fs.writeFileSync(helper, 'clearInterval(context.get("timer"));\n');
    let result = run(dir, 'sync');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const [, writer] = JSON.parse(fs.readFileSync(path.join(dir, 'flows.json'), 'utf8'));
    assert.equal(writer.finalize, 'clearInterval(context.get("timer"));');
    assert.equal(writer.func, 'return msg;');
    result = check(dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    fs.writeFileSync(helper, 'await Promise.resolve();\n');
    result = check(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Writer\.stop\.js: differs .* \(finalize\)/);
    result = run(dir, 'sync');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    result = check(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /\(On Stop\): syntax error/);
});
