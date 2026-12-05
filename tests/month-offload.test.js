const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { createHash } = require('node:crypto');

const root = path.join(__dirname, '..');
const manager = fs.readFileSync(path.join(root, '26 Manage backup dashboard.js'), 'utf8');
const quote = manager.match(/function shellQuote\(script\) \{[\s\S]*?\n\}/)[0];
const mail = fs.readFileSync(path.join(root, 'lib', 'backup', 'mail-scripts.js'), 'utf8');
const source = fs.readFileSync(path.join(root, 'lib', 'backup', 'offload.js'), 'utf8');
const chunks = fs.readFileSync(path.join(root, 'lib', 'backup', 'chunked-offload.js'), 'utf8');
const { offloadFileMonth, oldestOffloadMonth, offloadConfirmationError, sendOffloadParts, runMonthOffload, backupTimeoutFallback } = new Function(
    'require', [quote, mail, chunks, source,
        'return { offloadFileMonth, oldestOffloadMonth, offloadConfirmationError, sendOffloadParts, runMonthOffload, backupTimeoutFallback };'].join('\n')
)(require);

test('month offload recognizes closed day logs but not temporary or unsupported files', () => {
    for (const name of ['automations/2026-11-11.jsonl', 'automations/2026-11-11.jsonl.gz',
        'sensor-events/2026-11-11.jsonl.gz', 'air/2026-11-11.csv.gz', 'heatpump/2026-11-11/00.csv.gz']) {
        assert.equal(offloadFileMonth(name), '2026-11');
    }
    assert.equal(offloadFileMonth('temperatures/2026-11-11.jsonl.gz'), null);
    assert.equal(offloadFileMonth('air/2026-11-11.csv.gz.tmp'), null);
});

const sum = bytes => createHash('sha256').update(bytes).digest('hex');

function fakeFileCommand(command, args, options) {
    if (command === 'sha256sum') {
        return sum(fs.readFileSync(path.resolve(options?.cwd || '.', args[1])));
    }
    if (command === 'dd') {
        const [file, part, size, index, count] = args.map(arg => arg.slice(arg.indexOf('=') + 1));
        assert.equal(count, '1');
        fs.writeFileSync(part, fs.readFileSync(file).subarray(index * size, (Number(index) + 1) * size));
        return '';
    }
    assert.equal(command, 'sleep');
    assert.deepEqual(args, ['2']);
    return '';
}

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

test('uploads exact parts and commits with metadata last, including an empty archive', t => {
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-parts-'));
    t.after(() => fs.rmSync(backupDir, { recursive: true, force: true }));
    const file = path.join(backupDir, 'grid-backup.tar.gz');
    const size = 1048576;
    for (const [bytes, lengths] of [[0, []], [1, [1]], [size, [size]], [2.5 * size, [size, size, size / 2]]]) {
        const data = Buffer.alloc(bytes, 123);
        fs.writeFileSync(file, data);
        const uploaded = new Map();
        const config = { host: 'backup.example', backupDir };
        sendOffloadParts(config, file, (command, args, options) => {
            if (command !== 'rsync') return fakeFileCommand(command, args, options);
            assert.ok(args.includes('--timeout=60'));
            assert.match(args[args.indexOf('-e') + 1], /ConnectTimeout=10 .*ServerAliveInterval=15/);
            assert.equal(args.at(-1), 'user1@backup.example:./');
            uploaded.set(path.basename(args.at(-2)), fs.readFileSync(path.join(options.cwd, args.at(-2))));
        });
        const parts = lengths.map((_, i) => 'part.00' + i);
        assert.deepEqual([...uploaded.keys()], [...parts, 'SHA256SUMS', 'MANIFEST']);
        assert.deepEqual(parts.map(part => uploaded.get(part).length), lengths);
        assert.deepEqual(Buffer.concat(parts.map(part => uploaded.get(part))), data);
        assert.equal(String(uploaded.get('SHA256SUMS')), parts.map(part => `${sum(uploaded.get(part))}  ${part}\n`).join(''));
        assert.equal(String(uploaded.get('MANIFEST')), ['grid-backup.tar.gz', bytes, sum(data), parts.length, size, ''].join('\n'));
        assert.deepEqual(fs.readdirSync(path.join(backupDir, '.offload-parts')), []);
    }
    assert.throws(() => sendOffloadParts({ host: 'host;echo unexpected', backupDir }, file, assert.fail), /Invalid offload host/);
});

test('retries a part, preserves staging on failure, and resumes only unsent parts', t => {
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-resume-'));
    t.after(() => fs.rmSync(backupDir, { recursive: true, force: true }));
    const file = path.join(backupDir, 'grid-backup.tar.gz');
    fs.writeFileSync(file, Buffer.alloc(1048577));
    const config = { host: 'backup.example', backupDir };
    const calls = [];
    let recover = false;
    const run = (command, args, options) => {
        if (command !== 'rsync') return fakeFileCommand(command, args, options);
        const name = path.basename(args.at(-2));
        calls.push(name);
        if (!recover && (calls.length === 1 || name === 'part.001')) throw new Error('dropped connection');
    };
    assert.throws(() => sendOffloadParts(config, file, run), /part 2 \/ 2: dropped connection/);
    assert.deepEqual(calls, ['part.000', 'part.000', 'part.001', 'part.001', 'part.001']);
    const staging = path.join(backupDir, '.offload-parts');
    const stage = path.join(staging, fs.readdirSync(staging)[0]);
    assert.equal(fs.readFileSync(path.join(stage, '.sent'), 'utf8'), 'part.000\n');
    assert.ok(fs.existsSync(path.join(stage, 'part.001')));
    calls.length = 0;
    recover = true;
    sendOffloadParts(config, file, run);
    assert.deepEqual(calls, ['part.001', 'SHA256SUMS', 'MANIFEST']);
    assert.deepEqual(fs.readdirSync(staging), []);
});

test('offload removes expired staging and refuses to cut new parts without a disk reserve', t => {
    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offload-space-'));
    t.after(() => fs.rmSync(backupDir, { recursive: true, force: true }));
    const file = path.join(backupDir, 'grid-backup.tar.gz');
    fs.writeFileSync(file, 'backup');
    const root = path.join(backupDir, '.offload-parts');
    const expired = path.join(root, 'parts-old.tar.gz.' + 'a'.repeat(64));
    const recent = path.join(root, 'parts-recent.tar.gz.' + 'b'.repeat(64));
    for (const dir of [expired, recent]) fs.mkdirSync(dir, { recursive: true });
    fs.utimesSync(expired, 0, 0);
    t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }));
    assert.throws(() => sendOffloadParts({ backupDir, host: 'backup.example' }, file, (command, args) => {
        assert.equal(command, 'sha256sum');
        return fakeFileCommand(command, args);
    }), /Insufficient free space/);
    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.existsSync(recent), true);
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
    const uploads = [];
    const exec = (_shell, args, options) => {
        const [command, ...argv] = args.slice(4);
        if (command === 'tar') {
            if (argv[0] === '-czf') fs.writeFileSync(argv[1], 'mock archive');
            return '';
        }
        if (command === 'rsync') {
            if (rejectRsync) throw Object.assign(new Error('mock rsync failure'), { status: 1 });
            uploads.push(path.basename(argv.at(-2)));
            return '';
        }
        if (command !== process.execPath) return fakeFileCommand(command, argv, options);
        assert.equal(command, process.execPath);
        const mail = JSON.parse(fs.readFileSync(argv[2], 'utf8'));
        if (argv.length === 3) confirmationLink = mail.text.match(/offload=(.+)$/)[1];
        return '{"ok":true}';
    };
    runMonthOffload(config, exec);
    assert.deepEqual(uploads, []);
    assert.equal(fs.existsSync(receiptPath), false);
    assert.equal(fs.readFileSync(old, 'utf8'), 'old');
    rejectRsync = false;
    runMonthOffload(config, exec);
    assert.deepEqual(uploads, ['part.000', 'SHA256SUMS', 'MANIFEST']);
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
