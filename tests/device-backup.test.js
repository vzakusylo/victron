'use strict';
// Device backups (docs/device-backups.md): static checks on the device, Omarchy and PC scripts.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const device = read('tools/backup/device-backup.sh');
const omarchy = read('tools/omarchy/device-backups.sh');
const pc = read('tools/backup/pc-backup.ps1');
const timer = read('tools/omarchy/device-backups.timer');
const doc = read('docs/device-backups.md');

test('device script has the three profiles and refuses others', () => {
    for (const p of ['gx)', 'venus-pi)', 'zero2)']) assert.ok(device.includes(p), p);
    assert.match(device, /\*\)\s*\n\s*echo "usage/);
});

test('device script keeps hosts and keys out of the repo', () => {
    for (const text of [device, omarchy, pc, doc]) {
        assert.doesNotMatch(text, /\b(?:192\.168|10\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d+\.\d+\b/);
        assert.doesNotMatch(text, /BEGIN OPENSSH PRIVATE KEY/);
    }
    assert.match(device, /\. "\$ENV_FILE"/);
});

test('GX excludes node_modules, local deploy copies and F7 month data', () => {
    const gx = device.slice(device.indexOf('gx)'), device.indexOf('venus-pi)'));
    for (const e of ['node_modules', 'backup-*', 'grid-control-backups']) assert.ok(gx.includes(e), e);
});

test('device script splits with dd (BusyBox has no split) and sends the checksum last', () => {
    assert.doesNotMatch(device, /^\s*\(?.*\bsplit -b/m);
    assert.match(device, /dd if="\$WORK\/\$NAME"/);
    const lastSend = device.lastIndexOf('send "');
    assert.ok(device.slice(lastSend).startsWith('send "$WORK/$NAME.sha256"'));
    assert.match(device, /StrictHostKeyChecking=yes/);
});

test('Omarchy joins GX parts, verifies checksums and prunes', () => {
    assert.match(omarchy, /\.part-\*/);
    assert.match(omarchy, /sha256sum -c/);
    assert.match(omarchy, /KEEP=\$\{DEVICE_BACKUP_KEEP:-7\}/);
    assert.match(omarchy, /set -euo pipefail/);
});

test('Omarchy check runs between the device pushes (02:30-02:50) and restic (~03:30)', () => {
    assert.match(timer, /OnCalendar=\*-\*-\* 03:10/);
    for (const t of ['02:30', '02:40', '02:45', '02:50']) assert.ok(doc.includes(t), t);
});

test('PC backup takes all of ~/.ssh, locks the archive on Omarchy, and collects uncommitted files', () => {
    assert.match(pc, /Get-ChildItem \(Join-Path \$HOME '\.ssh'\) -File/);
    assert.doesNotMatch(pc, /-Filter \*\.pub/);
    assert.match(pc, /chmod 600 \$RemoteDir\/pc-\*\.tar\.gz/);
    assert.match(pc, /ls-files -m -o --exclude-standard/);
    assert.match(pc, /\[switch\]\$DryRun/);
});

test('device script turns off globbing before the exclude patterns (backup-* reaches tar as written)', () => {
    const setF = device.indexOf('set -f');
    assert.ok(setF > 0 && setF < device.indexOf('for e in $EXCLUDES'));
});

test('Omarchy joins parts in numeric order and drops stale parts', { skip: process.platform === 'win32' }, () => {
    const { execFileSync } = require('child_process');
    const os = require('os');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devbk-'));
    const top = path.join(home, 'gx-backups');
    fs.mkdirSync(path.join(top, 'devices'), { recursive: true });
    const name = 'gx-20261210T0240Z.tar.gz';
    const chunks = ['998', '999', '1000'].map((n) => [n, `chunk-${n}\n`]);
    for (const [n, body] of chunks.slice().reverse()) fs.writeFileSync(path.join(top, `${name}.part-${n}`), body);
    const whole = chunks.map(([, b]) => b).join('');
    const sum = require('crypto').createHash('sha256').update(whole).digest('hex');
    fs.writeFileSync(path.join(top, `${name}.sha256`), `${sum}  ${name}\n`);
    const stale = path.join(top, 'gx-20261201T0240Z.tar.gz.part-000');
    fs.writeFileSync(stale, 'x');
    const old = new Date(Date.now() - 5 * 86400e3);
    fs.utimesSync(stale, old, old);
    execFileSync('bash', [path.join(root, 'tools/omarchy/device-backups.sh')], {
        env: { ...process.env, HOME: home, DEVICE_BACKUP_ROOT: path.join(top, 'devices'), CAMERA_DIR: path.join(home, 'none') },
    });
    assert.strictEqual(fs.readFileSync(path.join(top, 'devices/gx', name), 'utf8'), whole);
    assert.ok(!fs.existsSync(stale));
});
