const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');

const root = path.join(__dirname, '..');
const manager = fs.readFileSync(path.join(root, '26 Manage backup dashboard.js'), 'utf8');
const quote = manager.match(/function shellQuote\(script\) \{[\s\S]*?\n\}/)[0];
const mail = fs.readFileSync(path.join(root, 'lib', 'backup', 'mail-scripts.js'), 'utf8');
const source = fs.readFileSync(path.join(root, 'lib', 'backup', 'offload.js'), 'utf8');
const { oldestOffloadMonth, offloadConfirmationError, offloadRsyncCommand, runMonthOffload, backupTimeoutFallback } = new Function(
    'require', quote + '\n' + mail + '\n' + source + '\nreturn { oldestOffloadMonth, offloadConfirmationError, offloadRsyncCommand, runMonthOffload, backupTimeoutFallback };'
)(require);

test('the watchdog preserves exit 127 when a command cannot be spawned', () => {
    const { spawnSync } = require('node:child_process');
    const result = spawnSync(process.execPath, ['-e', `(${backupTimeoutFallback})()`, '--', '1',
        path.join(os.tmpdir(), 'nonexistent-gx-archive-command')], { encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, 127, result.stderr);
    assert.match(result.stderr, /ENOENT/);
});

test('selects only the oldest closed month with matching data', () => {
    assert.equal(oldestOffloadMonth(['2026-12', '2026-11', '2026-04', '2025-13'], '2026-12'), '2026-04');
    assert.equal(oldestOffloadMonth(['2026-11'], '2026-12'), '2026-11');
    assert.equal(oldestOffloadMonth(['2026-12', '2027-01'], '2026-12'), null);
});

test('requires both copies, a single-use token, an exact archive binding and a live expiry', () => {
    const confirmation = { month: '2026-11', token: 'a'.repeat(64), sha256: 'b'.repeat(64) };
    const receipt = { ...confirmation, mailOk: true, rsyncOk: true, expiresAt: 100 };
    assert.equal(offloadConfirmationError(receipt, confirmation, 99), null);
    for (const invalid of [{ mailOk: false }, { rsyncOk: false }, { consumed: true }, { expiresAt: 99 }]) {
        assert.ok(offloadConfirmationError({ ...receipt, ...invalid }, confirmation, 99));
    }
    for (const key of Object.keys(confirmation)) {
        assert.ok(offloadConfirmationError(receipt, { ...confirmation, [key]: 'different' }, 99));
    }
});

test('quotes rsync paths and rejects host strings that could change the command', () => {
    assert.equal(offloadRsyncCommand('backup.example', "/tmp/owner's archive.tar.gz"),
        "rsync -a -e 'ssh -i /data/home/root/.ssh/id_ed25519_gxbackup -o IdentitiesOnly=yes"
        + " -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes' -- '/tmp/owner'\\''s archive.tar.gz' 'user1@backup.example:./'");
    assert.throws(() => offloadRsyncCommand('host;echo unexpected', '/tmp/archive.tar.gz'));
});

test('mocked delivery failure keeps data; success allows one confirmation for unchanged files', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'month-offload-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    t.mock.method(console, 'log', () => {});
    const config = {
        backupDir: path.join(root, 'backups'), logs: path.join(root, 'logs'), host: 'backup.example',
        confirmUrl: 'https://dashboard.example/ui/#!/0', currentMonth: '2026-12', mailTool: 'mail.js', mailMaxBytes: 1024
    };
    fs.mkdirSync(config.logs);
    const old = path.join(config.logs, 'energy-2026-11.csv');
    const current = path.join(config.logs, 'energy-2026-12.csv');
    fs.writeFileSync(old, 'old');
    fs.writeFileSync(current, 'current');
    const recorder = path.join(config.logs, 'heatpump', '2026-11-02');
    const retained = path.join(config.logs, 'heatpump', '2026-11-03');
    fs.mkdirSync(recorder, { recursive: true });
    fs.mkdirSync(retained);
    fs.writeFileSync(path.join(recorder, '12.csv'), 'recorded');
    fs.writeFileSync(path.join(retained, '12.csv.gz'), 'recorded');
    fs.writeFileSync(path.join(retained, 'keep.txt'), 'not part of the archive');
    const receiptPath = path.join(config.backupDir, '.month-offload', 'pending.json');
    let rejectRsync = true;
    let confirmationLink;
    const exec = (_shell, args) => {
        const [command, ...argv] = args.slice(4);
        if (command === 'tar') {
            if (argv[0] === '-czf') fs.writeFileSync(argv[1], 'mock archive');
            return '';
        }
        if (command === 'sh') {
            if (rejectRsync) throw Object.assign(new Error('mock rsync failure'), { status: 1 });
            return '';
        }
        assert.equal(command, process.execPath);
        const mail = JSON.parse(fs.readFileSync(argv[2], 'utf8'));
        if (argv.length === 3) confirmationLink = mail.text.match(/offload=(.+)$/)[1];
        return '{"ok":true}';
    };
    runMonthOffload(config, exec);
    assert.equal(fs.existsSync(receiptPath), false);
    assert.equal(fs.readFileSync(old, 'utf8'), 'old');
    rejectRsync = false;
    runMonthOffload(config, exec);
    const [month, sha256, token] = confirmationLink.split('.');
    const confirmed = { ...config, confirmation: { month, sha256, token } };
    fs.writeFileSync(old, 'changed');
    runMonthOffload(confirmed, exec);
    assert.equal(fs.readFileSync(old, 'utf8'), 'changed');
    fs.writeFileSync(old, 'old');
    runMonthOffload(confirmed, exec);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(recorder), false);
    assert.deepEqual(fs.readdirSync(retained), ['keep.txt']);
    assert.equal(fs.existsSync(receiptPath), false);
    assert.equal(fs.readFileSync(current, 'utf8'), 'current');
    fs.writeFileSync(old, 'old');
    runMonthOffload(confirmed, exec);
    assert.equal(fs.readFileSync(old, 'utf8'), 'old');
});
