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

test('PC backup leaves private SSH keys out and collects uncommitted files', () => {
    assert.match(pc, /-Filter \*\.pub/);
    assert.doesNotMatch(pc, /id_ed25519['"]?\s*\)/);
    assert.match(pc, /ls-files -m -o --exclude-standard/);
    assert.match(pc, /\[switch\]\$DryRun/);
});
