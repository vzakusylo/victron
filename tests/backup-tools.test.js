'use strict';
// The backup must carry everything a restored GX needs to start and to be checked / deployed again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { loadNode, ROOT } = require('./harness');

const TOOLS = 'data/home/nodered/tools';
const texts = (call) => JSON.stringify([call.result, call.sent]);

test('26: the backup includes the tool scripts folder, and a restore accepts it', () => {
    const node = loadNode('26 Manage backup dashboard.js');
    const create = texts(node.run({ topic: 'backup-command', payload: { action: 'create' } }, {}));
    assert.ok(create.includes(TOOLS), 'the create script archives the tools folder');
    assert.ok(create.includes('Tool scripts'), 'the page lists it');

    const restore = loadNode('26 Manage backup dashboard.js');
    restore.flow.set('backupDashboardState', { backups: [{ name: 'grid-backup-1.tar.gz' }] });
    const script = texts(restore.run({ topic: 'backup-command',
        payload: { action: 'restore', name: 'grid-backup-1.tar.gz', confirm: 'RESTORE' } }, {}));
    assert.ok(script.includes(TOOLS), 'the restore allow-list and copy loop include the tools folder');
});

test('every script the flow or the secret loader runs on the GX is a tracked tool', () => {
    const flows = JSON.parse(fs.readFileSync(path.join(ROOT, 'flows.json'), 'utf8'));
    const used = new Set();
    for (const node of flows) {
        for (const field of ['command', 'func', 'append']) {
            for (const m of String(node[field] || '').matchAll(/\/data\/home\/nodered\/tools\/([\w.-]+\.js)/g)) used.add(m[1]);
        }
    }
    assert.ok(used.size >= 3, 'found: ' + [...used].join(', '));
    for (const file of used) assert.ok(fs.existsSync(path.join(ROOT, 'tools', file)), 'tools/' + file + ' is used by the flow but not in the repository');
    for (const file of ['victron-secrets.js', 'reload-victron-secrets.js']) assert.ok(fs.existsSync(path.join(ROOT, 'tools', file)));
    for (const file of ['live-snapshot.js', 'compare.js', 'deploy.js', 'verify.js']) assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'gx', file)));
});

const LOGS = 'grid-control-logs/';
const MIB = 1024 * 1024;
const NOW = '2026-07-12T22:30:00Z'; // Monday 00:30 in Oslo
const backupNode = '26 Manage backup dashboard.js';
const action = (action, days) => ({ topic: 'backup-command', payload: { action, days } });

function runArchive(t, entries, command, now = NOW, { withoutFlock = false, lockHeld = false, packingStub = '', expectedStatus = 0, fallback = false, hang = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-mail-test-'));
    t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }));
    for (const [file, content] of Object.entries(entries)) {
        const target = path.join(root, 'data', 'home', 'nodered', file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, typeof content === 'number' ? randomBytes(content * MIB) : content);
    }
    const home = path.join(root, 'data', 'home', 'nodered');
    const mailing = command.topic === 'backup-mail-tick' || command.payload?.action === 'mail';
    if (mailing) {
        const orphan = path.join(home, 'grid-data-mail.orphan');
        fs.mkdirSync(orphan, { recursive: true });
        fs.writeFileSync(path.join(orphan, 'mail.json'), '{}');
        fs.writeFileSync(path.join(orphan, 'mail-result.json'), '{}');
        fs.writeFileSync(path.join(orphan, 'mail-stderr'), 'interrupted');
        fs.writeFileSync(path.join(home, 'grid-data-old.tar.gz'), 'stale');
    }
    fs.writeFileSync(path.join(home, 'fake-mail.js'), `
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const [, , , mail, , archive] = process.argv;
fs.writeFileSync('sent.json', JSON.stringify({
    mail: JSON.parse(fs.readFileSync(mail, 'utf8')),
    size: fs.statSync(archive).size,
    entries: execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split(/\\r?\\n/)
}));
console.log('{"ok":true}');
`);
    const node = loadNode(backupNode);
    if (command.topic === 'backup-mail-tick') {
        node.run(command, { now: '2026-07-12T22:00:00Z' });
    }
    const message = node.run(command, { now }).result[1];
    assert.ok(message);
    let script = message.payload.slice(1, -1).replaceAll("'\\''", "'")
        .replace('R=""', 'R="$PWD"')
        .replace('cd "/data/home/nodered"', 'cd "./data/home/nodered"')
        .replaceAll('/tmp/grid-data-', './grid-data-')
        .replace('/data/home/nodered/tools/send-mail.js', './fake-mail.js');
    assert.ok(!script.includes('/tmp/grid-data-') && !script.includes('node /data/home/nodered/'));
    if (withoutFlock) script = script.replace('command -v flock', 'false');
    if (packingStub) script = script.replace('START=$(uptime_seconds)', start => packingStub + '\n' + start)
        .replace('SZ=$(wc -c < "$T")', 'SZ=$(archive_size)');
    if (lockHeld) script = [
        'command -v flock >/dev/null 2>&1 || exit 77',
        'exec 8<"./data/home/nodered/grid-control-logs" || exit 1',
        'flock -x 8 || exit 1',
        script
    ].join('\n');
    const windows = process.platform === 'win32';
    if (windows && !fallback) script = script.replace('bounded node ', 'bounded node.exe ');
    if (hang) {
        fs.mkdirSync(path.join(home, 'fake-bin'));
        const tar = path.join(home, 'fake-bin', 'tar');
        fs.writeFileSync(tar, '#!/bin/sh\ntrap "" TERM\nprintf partial > "$2"\nexec sleep 30\n', { mode: 0o755 });
        script = script.replace('BUDGET=420', 'BUDGET=1')
            .replace('START=$(uptime_seconds)', 'export PATH="$PWD/fake-bin:$PATH"\nSTART=$(uptime_seconds)');
    }
    const shell = spawnSync(windows ? 'wsl.exe' : 'sh', windows ? ['-e', 'sh', '-s'] : ['-s'], {
        cwd: root, input: (windows && !fallback ? 'node() { node.exe "$@"; }\n' : '') +
            'tar() { if [ "$1" = -czf ]; then echo "@@TEST_PACK"; fi; command tar "$@"; }\n' +
            'timeout() { case "$4" in tar) shift 4; tar "$@";; *) command timeout "$@";; esac; }\n' + script,
        encoding: 'utf8', timeout: 60000
    });
    assert.ifError(shell.error);
    if (lockHeld && shell.status === 77) {
        t.skip('flock is unavailable in the test shell');
        return null;
    }
    assert.equal(shell.status, expectedStatus, shell.stderr + shell.stdout);
    const sentFile = path.join(home, 'sent.json');
    const sent = fs.existsSync(sentFile) ? JSON.parse(fs.readFileSync(sentFile, 'utf8')) : null;
    const remaining = fs.readdirSync(home).filter(file => file.startsWith('grid-data-'));
    assert.deepEqual(remaining, withoutFlock || lockHeld ? ['grid-data-mail.orphan', 'grid-data-old.tar.gz'] : [],
        'the current archive is always cleaned up; old files are swept only under lock');
    return { sent, stdout: shell.stdout, packs: (shell.stdout.match(/@@TEST_PACK/g) || []).length, message, root, node };
}

test('26: a second send while the archive lock is held fails with a clear reason and sweeps nothing', t => {
    const result = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'synthetic' },
        action('mail', 7), NOW, { lockHeld: true });
    if (!result) return;
    assert.equal(result.sent, null);
    assert.match(result.stdout, /@@ERROR Another data archive mail is running/);
});

test('26: dated mail still sends without flock and does not sweep shared mail files', t => {
    const { sent, stdout } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'synthetic' },
        action('mail', 7), NOW, { withoutFlock: true });
    assert.ok(sent);
    assert.match(stdout, /@@LOG flock unavailable; skipping stale mail sweep/);
});

for (const mode of [7, 31, 'weekly']) {
    test('26: ' + mode + ' mail takes core, air and events from UTC dates, temperatures from Oslo dates', t => {
        const weekly = mode === 'weekly';
        const now = weekly ? '2026-07-13T05:00:00Z' : '2026-07-12T23:30:00Z';
        const utc = weekly ? '2026-07-13' : '2026-07-12';
        const oslo = '2026-07-13';
        const firstUtc = mode === 31 ? '2026-06-11' : weekly ? '2026-07-06' : '2026-07-05';
        const firstOslo = mode === 31 ? '2026-06-12' : '2026-07-06';
        const expected = [...new Set([
            'heatpump/' + utc + '/00.csv', 'automations/' + utc + '.jsonl.gz', 'energy-2026-07.csv',
            'energy-' + firstUtc + '.log', 'air/' + firstUtc + '.csv.gz', 'air/' + utc + '.csv',
            'temperatures/' + firstOslo + '.jsonl', 'temperatures/' + oslo + '.jsonl', 'temperatures/catalog.json',
            'sensor-events/' + firstUtc + '.jsonl.gz', 'sensor-events/' + utc + '.jsonl'
        ])];
        if (mode === 31) expected.push('energy-2026-06.csv');
        const outOfRange = [
            'air/2026-07-14.csv', 'grid-control-2026-07-14.log', 'sensor-events/2026-07-14.jsonl',
            'air/2026-06-10.csv', 'temperatures/2026-06-11.jsonl', 'sensor-events/2026-06-10.jsonl'
        ];
        if (!weekly) outOfRange.push('air/' + oslo + '.csv', 'energy-' + oslo + '.log',
            'temperatures/' + firstUtc + '.jsonl', 'sensor-events/' + oslo + '.jsonl');
        const files = Object.fromEntries([...expected, ...outOfRange].map(file => [LOGS + file, 'synthetic']));
        files[LOGS + 'temperatures/' + firstOslo + '.jsonl'] = '{"key":"room","t":1783339200000,"value":20}\n';
        files[LOGS + 'temperatures/' + oslo + '.jsonl'] = '["room",1783944000000,21]\n';
        files['grid-control-config/email.json'] = 'synthetic config';
        const { sent, stdout, message } = runArchive(t, files,
            weekly ? { topic: 'backup-mail-tick' } : action('mail', mode), now);
        assert.equal(message.mailAuto, weekly);
        assert.equal(message.mailDays, weekly ? 7 : mode);
        assert.match(stdout, /@@MAIL \{"ok":true\}/);
        assert.deepEqual(sent.entries.filter(file => !file.endsWith('/')).sort(), expected.map(file => LOGS + file).sort());
        assert.doesNotMatch(sent.mail.text, /Left out/);
    });
}

test('26: dated mail trims largest files first and goes through events, temperatures, then air', t => {
    const files = {
        'energy-2026-07.csv': 13,
        'sensor-events/2026-07-11.jsonl': 1,
        'sensor-events/2026-07-12.jsonl': 2,
        'temperatures/2026-07-11.jsonl': 1,
        'temperatures/2026-07-12.jsonl': 2,
        'temperatures/catalog.json': '{}',
        'air/2026-07-11.csv': 2,
        'air/2026-07-12.csv': 5
    };
    const { sent, packs } = runArchive(t, Object.fromEntries(Object.entries(files).map(([k, v]) => [LOGS + k, v])), action('mail', 7));
    assert.equal(packs, 5, 'core and full archive, then one repack per trimmed set');
    assert.ok(sent.size <= 18 * MIB);
    assert.deepEqual(sent.entries, [LOGS + 'energy-2026-07.csv', LOGS + 'air/2026-07-11.csv']);
    assert.deepEqual(sent.mail.text.split('\n\nLeft out')[1].split('\n- ').slice(1), [
        'sensor-events/2026-07-12.jsonl', 'sensor-events/2026-07-11.jsonl',
        'temperatures/2026-07-12.jsonl', 'temperatures/2026-07-11.jsonl', 'temperatures/catalog.json',
        'air/2026-07-12.csv'
    ]);
});

test('26: dated mail stops pruning as soon as the archive fits, retaining the shared catalogue', t => {
    const { sent } = runArchive(t, {
        [LOGS + 'energy-2026-07.csv']: 12,
        [LOGS + 'temperatures/2026-07-13.jsonl']: 5,
        [LOGS + 'temperatures/2026-07-12.jsonl']: 1,
        [LOGS + 'temperatures/catalog.json']: '{}',
        [LOGS + 'air/2026-07-12.csv']: 1
    }, action('mail', 31));
    assert.ok(sent.size <= 18 * MIB);
    assert.ok(sent.entries.includes(LOGS + 'temperatures/2026-07-12.jsonl'));
    assert.ok(sent.entries.includes(LOGS + 'temperatures/catalog.json'));
    assert.match(sent.mail.text, /Left out.*\n- temperatures\/2026-07-13\.jsonl$/);
});

for (const secondsPerPack of [20, 40]) {
    test(`26: short estimates across all optional sets with ${secondsPerPack}s synthetic repacks`, t => {
        const files = { [LOGS + 'energy-2026-07.csv']: 'core' };
        const omitted = [];
        for (const [set, ext] of [['sensor-events', 'jsonl'], ['temperatures', 'jsonl'], ['air', 'csv']]) {
            for (let day = 12; day >= 8; day--) {
                const file = `${set}/2026-07-${String(day).padStart(2, '0')}.${ext}`;
                files[LOGS + file] = 'x'.repeat(day);
                omitted.push(file);
            }
        }
        const packingStub = `
PACKS=0
uptime_seconds() { echo $((PACKS * ${secondsPerPack})); }
timeout() {
    if [ "$4" = gzip ]; then printf '%0100d' 0; return; fi
    if [ "$4" != tar ]; then command timeout "$@"; return; fi
    shift 4
    if [ "$1" = -czf ]; then PACKS=$((PACKS + 1)); fi
    tar "$@"
}
archive_size() {
    if [ "$PACKS" -gt 1 ] && [ "$PACKS" -lt 17 ]; then echo 18874369
    else wc -c < "$T"; fi
}`;
        const { sent, stdout, packs } = runArchive(t, files, action('mail', 7), NOW, { packingStub });
        if (secondsPerPack === 40) {
            assert.equal(packs, 11);
            assert.equal(sent, null);
            assert.match(stdout, /@@ERROR Data archive interrupted.*timed out after 420 s/);
        } else {
            assert.equal(packs, 17);
            assert.ok(sent.size <= 18 * MIB);
            assert.deepEqual(sent.entries, [LOGS + 'energy-2026-07.csv']);
            assert.deepEqual(sent.mail.text.split('\n\nLeft out')[1].split('\n- ').slice(1), omitted);
        }
    });
}

test('26: a pack that overruns its remaining time is stopped and staging is removed', t => {
    const packingStub = `
timeout() {
    if [ "$4" = tar ] && [ "$5" = -czf ]; then
        echo "@@TEST_PACK"
        command timeout -k 1 1 sh -c 'sleep 30'
    else
        command timeout "$@"
    fi
}`;
    const { sent, stdout, packs } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'core' },
        action('mail', 7), NOW, { packingStub });
    assert.equal(packs, 1);
    assert.equal(sent, null);
    assert.match(stdout, /@@ERROR Data archive interrupted/);
});

test('26: a signal interrupting a mail command still lists existing backups', t => {
    const backup = 'grid-backup-20260712-120000.tar.gz';
    const { sent, stdout } = runArchive(t, {
        [LOGS + 'energy-2026-07.csv']: 'core',
        ['grid-control-backups/' + backup]: 'backup'
    }, action('mail', 7), NOW, {
        packingStub: 'timeout() { [ "$4" = true ] || kill -TERM "$$"; }',
        expectedStatus: 1
    });
    assert.equal(sent, null);
    assert.match(stdout, /@@ERROR Data archive interrupted \(stopped or timed out\)/);
    assert.ok(stdout.split(/\r?\n/).some(line => line.startsWith('@@B\t') && line.endsWith('\t' + backup)));
});

test('26: a signal after a successful weekly send does not schedule an hourly retry', t => {
    const tick = { topic: 'backup-mail-tick' };
    const now = '2026-07-13T05:00:00Z';
    const { sent, stdout, message, node } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'core' }, tick, now, {
        packingStub: `archive_size() { wc -c < "$T"; }
timeout() {
    case "$4" in
        node|node.exe) shift 3; "$@" && kill -TERM "$$";;
        *) command timeout "$@";;
    esac
}`
    });
    assert.ok(sent);
    assert.match(stdout, /@@MAIL \{"ok":true\}/);
    assert.doesNotMatch(stdout, /@@ERROR/);
    const result = node.run({ ...message, topic: 'backup-exec', payload: stdout }, { now }).result;
    assert.equal(result[0].payload.result.ok, true);
    assert.equal(node.run(tick, { now: '2026-07-13T06:15:00Z' }).result, null);
});

for (const [status, error] of [
    [1, 'Archive delivery returned no receipt (node)'],
    [137, 'Data archive interrupted (SIGKILL or timed out after 540 s): archive delivery (node)']
]) {
test(`26: a sender failure without a receipt reports the right error (status ${status})`, t => {
    const { sent, stdout } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'core' }, action('mail', 7), NOW, {
        packingStub: `archive_size() { wc -c < "$T"; }
timeout() {
    case "$4" in
        node|node.exe) echo "sender diagnostic" >&2; return ${status};;
        *) command timeout "$@";;
    esac
}`
    });
    assert.equal(sent, null);
    assert.ok(stdout.split(/\r?\n/).includes(`@@ERROR ${error} (exit ${status}): sender diagnostic`));
});
}

for (const [status, diagnostic] of [
    [125, 'timeout: invalid option'],
    [126, 'timeout: cannot run tar: Permission denied'],
    [127, 'timeout: not found'],
    [1, 'timeout: unrecognized option: k'],
    [2, 'tar: write error: No space left on device']
]) {
    test(`26: weekly archive packing reports the tool error (status ${status})`, t => {
        const { sent, stdout, message, node } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'core' },
            { topic: 'backup-mail-tick' }, '2026-07-13T05:00:00Z', {
                packingStub: `timeout() { [ "$4" != true ] || return 0; printf '%s\\n' 'first line' '${diagnostic}' >&2; return ${status}; }`
            });
        assert.equal(sent, null);
        const completed = node.run({ ...message, topic: 'backup-exec', payload: stdout }, {
            now: '2026-07-13T07:42:00Z'
        }).result[0].payload;
        assert.equal(completed.result.ok, false);
        assert.equal(completed.mail.lastAtText, 'Mon 2026-07-13 09:42');
        assert.equal(node.run({ topic: 'backup-mail-tick' }, { now: '2026-07-13T08:41:00Z' }).result, null);
        assert.match(completed.result.message, /archive packing/i);
        assert.ok(completed.result.message.endsWith(`(exit ${status}): ${diagnostic}`));
        assert.doesNotMatch(stdout, /first line/);
    });
}

test('26: dated archive accepts a readable pack with only a recorder-change warning', t => {
    const { sent } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'core' }, action('mail', 7), NOW, {
        packingStub: `archive_size() { wc -c < "$T"; }
timeout() {
    if [ "$4" = tar ] && [ "$5" = -czf ]; then
        shift 3
        "$@" || return
        echo 'tar: grid-control-logs/energy-2026-07.csv: file changed as we read it' >&2
        return 1
    fi
    command timeout "$@"
}`
    });
    assert.ok(sent);
});

test('26: weekly archive can use the BusyBox applet when timeout is missing from PATH', t => {
    const { sent, stdout } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'core' },
        { topic: 'backup-mail-tick' }, '2026-07-13T05:00:00Z', {
            packingStub: `archive_size() { wc -c < "$T"; }
command() {
    case "$*" in
        "-v timeout") return 1;;
        "-v busybox") return 0;;
        *) env "$@";;
    esac
}
busybox() {
    [ "$1" = timeout ] || return 127
    shift 4
    "$@"
}`
        });
    assert.ok(sent);
    assert.match(stdout, /@@MAIL \{"ok":true\}/);
});

for (const hang of [false, true]) {
    test(`26: missing timeout applets ${hang ? 'still kill a stuck pack and clean staging' : 'still allow weekly mail'}`, t => {
        if (process.platform === 'win32' && spawnSync('wsl.exe', ['-e', 'sh', '-c', 'command -v node']).status !== 0) {
            return t.skip('fallback requires Linux Node.js in WSL');
        }
        const started = Date.now();
        const { sent, stdout } = runArchive(t, { [LOGS + 'energy-2026-07.csv']: 'core' },
            { topic: 'backup-mail-tick' }, '2026-07-13T05:00:00Z', {
                fallback: true, hang,
                packingStub: `archive_size() { wc -c < "$T"; }
timeout() { echo 'timeout: applet not found' >&2; return 127; }
busybox() { echo 'timeout: applet not found' >&2; return 127; }`
            });
        if (hang) {
            assert.ok(Date.now() - started < 20000, 'the stuck process did not run to completion');
            assert.equal(sent, null);
            assert.match(stdout, /archive packing \(tar\) timed out after 1 s/);
        } else {
            assert.deepEqual(sent.entries, [LOGS + 'energy-2026-07.csv']);
            assert.match(stdout, /@@MAIL \{"ok":true\}/);
        }
    });
}

test('26: dated mail refuses oversized core, even with optional files', t => {
    const { sent, stdout } = runArchive(t, {
        [LOGS + 'energy-2026-07.csv']: 19, [LOGS + 'air/2026-07-12.csv']: 1
    }, action('mail', 7));
    assert.equal(sent, null);
    assert.match(stdout, /@@ERROR Core data alone is too large.*max 18 MiB/);
});

test('26: all-history mail still refuses an oversized archive without removing optional logs', t => {
    const { sent, stdout } = runArchive(t, { [LOGS + 'sensor-events/1999-01-01.jsonl']: 19 }, action('mail', 0));
    assert.equal(sent, null);
    assert.match(stdout, /@@ERROR Data archive is too large for e-mail/);
});

test('26: all-history mail still packs all logs while full backup includes config', t => {
    const files = {
        [LOGS + 'sensor-events/1999-01-01.jsonl']: 'old log',
        [LOGS + 'other.log']: 'not a dated selection',
        'grid-control-config/settings.json': 'synthetic config'
    };
    const all = runArchive(t, files, action('mail', 0));
    assert.deepEqual(all.sent.entries.filter(file => !file.endsWith('/')).sort(),
        [LOGS + 'other.log', LOGS + 'sensor-events/1999-01-01.jsonl']);
    assert.doesNotMatch(all.sent.mail.text, /Left out/);
    const full = runArchive(t, files, action('create'));
    const dir = path.join(full.root, 'data', 'home', 'nodered', 'grid-control-backups');
    const [backup] = fs.readdirSync(dir).filter(name => name.endsWith('.tar.gz'));
    const listing = spawnSync('tar', ['-tzf', path.join(dir, backup)], { encoding: 'utf8' });
    assert.equal(listing.status, 0, listing.stderr);
    for (const file of Object.keys(files)) assert.ok(listing.stdout.includes('data/home/nodered/' + file));
    assert.equal(full.sent, null);
});
