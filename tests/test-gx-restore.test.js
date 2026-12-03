'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { command, compare, snapshot } = require('../tools/test-gx/compare-live');
const { backupPath, restore } = require('../tools/test-gx/restore-backup');
const { loadNode } = require('./harness');

function temp(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gx-restore-test-'));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    return root;
}

function fixture(root, token = 'synthetic-only') {
    const home = path.join(root, 'data', 'home', 'nodered');
    const user = path.join(home, '.node-red');
    fs.mkdirSync(path.join(user, 'context', 'tab'), { recursive: true });
    fs.mkdirSync(path.join(home, 'grid-control-config'));
    fs.writeFileSync(path.join(user, 'settings.js'), `module.exports = {\n    credentialSecret: '${token}',\n};\n`);
    fs.writeFileSync(path.join(user, 'flows.json'), JSON.stringify([
        { id: 'tab', type: 'tab', label: 'Test d#1' },
        { id: 'fn', type: 'function', func: 'return msg;' },
        { id: 'ui', type: 'ui_tab', name: 'Test dashboard' }
    ]));
    fs.writeFileSync(path.join(user, 'flows_cred.json'), '{"synthetic":true}');
    fs.writeFileSync(path.join(user, 'context', 'tab', 'fn.json'), '{"gridSetpoint":500}');
    return home;
}

function makeArchive(t) {
    const source = temp(t);
    const home = fixture(source);
    const gx = loadNode('26 Manage backup dashboard.js');
    const [, request] = gx.run({ topic: 'backup-command', payload: { action: 'create' } }).result;
    const asPosix = value => process.platform === 'win32'
        ? command('wsl.exe', ['--exec', 'wslpath', '-a', value]).trim() : value;
    // The node emits a shell-quoted script. Set its synthetic filesystem root before running it.
    const script = `bash -c ${request.payload.replace('R=""', `R="${asPosix(source)}"`)}\n`;
    const scriptFile = path.join(source, 'create.sh');
    fs.writeFileSync(scriptFile, script);
    const output = process.platform === 'win32'
        ? command('wsl.exe', ['--exec', 'bash', asPosix(scriptFile)])
        : command('bash', [scriptFile]);
    assert.match(output, /@@CREATED \S+/, output);
    return path.join(home, 'grid-control-backups', output.match(/@@CREATED (\S+)/)[1]);
}

test('restores a Backup page archive and cleans up the isolated runtime', async t => {
    const archive = makeArchive(t);
    const extracted = temp(t);
    const python = process.platform === 'win32' ? 'python' : 'python3';
    const calls = [];
    const result = await restore(archive, {
        run(executable, args, options) {
            assert.equal(executable, 'docker');
            calls.push(args);
            if (args[3] === 'python3') return command(python, ['-c', args[5], extracted], options);
            if (args[3] === 'node') return JSON.stringify(snapshot(path.join(extracted, 'data', 'home', 'nodered'), 'test'));
            return '';
        },
        report: restored => restored.rows
    });

    assert.equal(result['flows/count'], 3);
    assert.equal(result['grid/setpoint/tab/fn.json'], 500);
    const user = path.join(extracted, 'data', 'home', 'nodered', '.node-red');
    assert.equal(fs.readFileSync(path.join(user, 'flows_cred.json'), 'utf8'), '{"synthetic":true}');
    assert.ok(calls[0].includes('--network=none'));
    assert.ok(calls[0].includes('--log-driver=none'));
    assert.ok(calls.some(args => args.some(arg => arg.includes('node-red/red.js --safe'))));
    assert.deepEqual(calls.at(-1), ['rm', '-f', calls[0][calls[0].indexOf('--name') + 1]]);
});

test('starts isolated Node-RED and serves restored synthetic flows over loopback', {
    skip: process.env.TEST_GX_RESTORE_SYNTHETIC_DOCKER !== '1'
}, async t => {
    const archive = backupPath(makeArchive(t));
    let ready = false;
    const result = await restore(archive, {
        run(executable, args, options) {
            if (args[0] === 'exec' && args[1] === '-d') {
                args = args.map(arg => arg.replace('>/dev/null 2>&1', '>/restore/synthetic-startup.log 2>&1'));
            }
            if (args[0] === 'rm' && !ready) {
                try {
                    console.error(command('docker', ['exec', args[2], 'cat', '/restore/synthetic-startup.log']));
                } catch {
                    console.error('Synthetic Node-RED produced no startup diagnostics.');
                }
            }
            return command(executable, args, options);
        },
        report: restored => {
            ready = true;
            return restored.rows;
        }
    });
    assert.equal(result['flows/count'], 3);
    assert.equal(result['grid/setpoint/tab/fn.json'], 500);
});

test('compares structural and masked differences without exposing values', t => {
    const a = fixture(temp(t), 'first-synthetic-secret');
    const b = fixture(temp(t), 'second-synthetic-secret');
    fs.writeFileSync(path.join(b, '.node-red', 'context', 'tab', 'fn.json'), '{"gridSetpoint":750,"newKey":true}');
    const table = compare(snapshot(a, 'test').rows, snapshot(b, 'test').rows);
    assert.match(table, /settings\/settings.js\/key\/credentialSecret \(masked\) \| different/);
    assert.match(table, /grid\/setpoint\/tab\/fn.json \| different/);
    assert.match(table, /context\/tab\/fn.json\/newKey \| missing in restore/);
    assert.match(table, /node\/fn\/code \| same/);
    assert.doesNotMatch(table, /synthetic-secret|500|750/);
});

test('rejects an archive inside the repository before Docker starts', () => {
    assert.throws(() => backupPath(__filename), /outside the repository/);
});

test('rejects an archive in a sibling Git worktree', t => {
    const repo = temp(t);
    const sibling = temp(t);
    const archive = path.join(sibling, 'backup.tar.gz');
    const git = (args, cwd = repo) => command('git', args, { cwd });
    git(['init']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'Initial commit']);
    git(['worktree', 'add', '--detach', sibling]);
    fs.writeFileSync(archive, '');
    assert.throws(() => backupPath(archive, repo), /outside the repository/);
});
