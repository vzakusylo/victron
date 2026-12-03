'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadNode } = require('./harness');
const { runInNewContext } = require('node:vm');

const NOW = Date.parse('2026-11-22T12:00:00Z');

test('backup mail button starts the selected archive, reports busy, then shows the sender result', () => {
    const flows = require('../flows.json');
    const template = flows.find(node => node.name === 'Backup manager');
    const manager = flows.find(node => node.name === 'Manage backup dashboard');
    const runner = flows.find(node => node.name === 'Run backup script');
    assert.ok(template.wires[0].includes(manager.id));
    assert.ok(manager.wires[0].includes(template.id));
    assert.ok(manager.wires[1].includes(runner.id));
    assert.ok(runner.wires[0].includes(manager.id));
    const button = template.format.match(/<button[^>]+ng-click="(\w+)\(\)"[^>]*>Send by e-mail now<\/button>/);
    assert.ok(button);
    const gx = loadNode('26 Manage backup dashboard.js');
    let response;
    const scope = {
        $watch() {},
        send(msg) { response = gx.run(msg, { now: NOW }).result; }
    };
    runInNewContext(template.format.match(/<script>([\s\S]*?)<\/script>/)[1], { scope });
    scope.mailForm.days = 31;
    scope[button[1]]();
    const [started, command] = response;
    assert.equal(command.backupAction, 'mail');
    assert.equal(command.mailDays, 31);
    assert.equal(command.mailAuto, false);
    assert.match(started.payload.result.message, /Packing and mailing/);

    gx.run({ topic: 'backup-exec', backupAction: 'refresh', payload: '' }, { now: NOW });
    scope[button[1]]();
    assert.equal(response[1], null);
    assert.match(response[0].payload.mailNotice, /mail is still running/);
    assert.match(response[0].payload.result.message, /Packing and mailing/);
    assert.doesNotMatch(button[0], /ng-disabled/);
    assert.match(template.format, /role="status"[^>]+>{{st.mailNotice .*st.result.message/);

    for (const [payload, expected] of [
        ['@@ERROR Data archive interrupted (stopped or timed out)', /Data archive interrupted/],
        ['@@MAIL {"ok":true}\n@@MAILFILES 2', /Data archive mailed/]
    ]) {
        const [result] = gx.run({ ...command, payload }, { now: NOW }).result;
        assert.match(result.payload.result.message, expected);
        assert.equal(result.payload.busy, '');
        assert.equal(result.payload.mailNotice, undefined);
    }
});

test('refresh clears mail busy feedback after the lock expires', () => {
    const gx = loadNode('26 Manage backup dashboard.js');
    const mail = { topic: 'backup-command', payload: { action: 'mail', days: 7 } };
    gx.run(mail, { now: NOW });
    const [busy] = gx.run(mail, { now: NOW + 1000 }).result;
    assert.match(busy.payload.mailNotice, /still running/);
    const [refreshed] = gx.run({
        topic: 'backup-command', payload: { action: 'refresh' }
    }, { now: NOW + 15 * 60 * 1000 + 1 }).result;
    assert.equal(refreshed.payload.busy, '');
    assert.equal(refreshed.payload.mailNotice, undefined);
});

test('offload commands dispatch only when configured and not busy', () => {
    const gx = loadNode('26 Manage backup dashboard.js');
    const env = { OFFLOAD_HOST: 'backup.example', OFFLOAD_CONFIRM_URL: 'https://dashboard.example/ui/#!/0' };
    const command = { topic: 'backup-command', payload: { action: 'offload' } };
    const [disabled, missing] = gx.run(command, { now: NOW }).result;
    assert.equal(disabled.payload.offloadConfigured, false);
    assert.equal(missing, null);
    const [started, pack] = gx.run(command, { now: NOW, env }).result;
    assert.equal(started.payload.busy, 'offload');
    assert.equal(pack.backupAction, 'offload');
    assert.match(pack.payload, /exec node -e/);
    const [busy, duplicate] = gx.run(command, { now: NOW, env }).result;
    assert.match(busy.payload.offloadMessage, /still running/);
    assert.equal(duplicate, null);
    gx.run({ topic: 'backup-exec', backupAction: 'offload', payload: '@@OFFLOAD Delivered' }, { now: NOW, env });
    const confirm = { topic: 'backup-command', payload: {
        action: 'offload-confirm', confirmation: `2026-10.${'a'.repeat(64)}.${'b'.repeat(64)}`
    } };
    const [, remove] = gx.run(confirm, { now: NOW, env }).result;
    assert.equal(remove.backupAction, 'offload-confirm');
    assert.match(remove.payload, /exec node -e/);
});

test('send to Omarchy only accepts a listed full backup and reports progress without clearing the busy guard', () => {
    const gx = loadNode('26 Manage backup dashboard.js');
    const env = { OFFLOAD_HOST: 'backup.example' };
    const name = 'grid-backup-20261122-120000.tar.gz';
    const command = name => ({ topic: 'backup-command', payload: { action: 'send-omarchy', name } });
    const exec = (action, payload, now = NOW) => gx.run({ topic: 'backup-exec', backupAction: action, payload }, { env, now }).result;
    exec('refresh', `@@B\t1\t2026-11-22\t${name}\n@@B\t1\t2026-11-22\tuploaded-test.tar.gz`);
    assert.equal(gx.run(command(name), { now: NOW }).result[1], null);
    for (const rejected of ['../' + name, 'missing.tar.gz', 'uploaded-test.tar.gz']) {
        const [state, request] = gx.run(command(rejected), { now: NOW, env }).result;
        assert.equal(request, null);
        assert.match(state.payload.transferMessage, /Select a full backup/);
    }
    const [state, request] = gx.run(command(name), { now: NOW, env }).result;
    assert.equal(state.payload.busy, 'send-omarchy');
    assert.match(request.payload, /sendOffloadParts/);
    assert.equal(gx.run({ topic: 'backup-command', payload: { action: 'offload' } }, { now: NOW, env }).result[1], null);
    const [, poll] = gx.run({ topic: 'backup-command', payload: { action: 'send-progress' } }, { now: NOW, env }).result;
    assert.equal(poll.backupAction, 'send-progress');
    assert.equal(exec('send-progress', `@@PROGRESS ${NOW - 1} part 2 / 3`), null);
    const [progress] = exec('send-progress', `@@PROGRESS ${NOW} part 1 / 3`);
    assert.equal(progress.payload.transferMessage, 'part 1 / 3');
    assert.equal(progress.payload.busy, 'send-omarchy');
    const [done] = exec('send-omarchy', '@@OFFLOAD Uploaded; verify the joined archive');
    assert.equal(done.payload.busy, '');
    assert.match(done.payload.transferMessage, /verify the joined archive/);
    assert.equal(done.payload.backups.length, 2);
});

test('delete validates the entire stage suffix, not the digest of a different backup with the same prefix', () => {
    const gx = loadNode('26 Manage backup dashboard.js');
    const name = 'a.tar.gz';
    gx.run({ topic: 'backup-exec', payload: `@@B\t1\t2026-11-22\t${name}` }, { now: NOW });
    const [, request] = gx.run({ topic: 'backup-command', payload: { action: 'delete', name } }, { now: NOW }).result;
    assert.ok(request.payload.includes('h=${d#"$B/.offload-parts/parts-a.tar.gz."}; [ "${#h}" -eq 64 ]'));
});

test('backup exec keeps the dashboard and exec outputs in order and sorts the catalog newest first', () => {
    const gx = loadNode('26 Manage backup dashboard.js');
    const payload = [
        '@@B\t1024\t2026-11-20\tbackup-older.tar.gz',
        '@@B\t2048\t2026-11-22\tuploaded-current.tar.gz',
        '@@B\t512\t2026-11-21\tpre-restore-test.tar.gz',
        '@@USER synthetic', '@@DF device 1000 750 250 75% /data'
    ].join('\r\n');
    const [dashboard, exec] = gx.run({ topic: 'backup-exec', payload }, { now: NOW }).result;
    assert.equal(exec, null);
    assert.equal(dashboard.topic, 'backup-state');
    const { user, backups, disk, busy, updatedAt } = dashboard.payload;
    assert.equal(user, 'synthetic');
    assert.equal(busy, '');
    assert.equal(updatedAt, '2026-11-22T12:00:00.000Z');
    assert.deepEqual(backups, [
        { name: 'uploaded-current.tar.gz', size: 2048, date: '2026-11-22', kind: 'uploaded', sizeText: '2.0 KB' },
        { name: 'pre-restore-test.tar.gz', size: 512, date: '2026-11-21', kind: 'safety', sizeText: '512 B' },
        { name: 'backup-older.tar.gz', size: 1024, date: '2026-11-20', kind: 'backup', sizeText: '1.0 KB' }
    ]);
    assert.deepEqual(disk, { totalText: '1000.0 KB', usedText: '750.0 KB', availableText: '250.0 KB', usePct: 75 });
    assert.deepEqual(gx.flow.get('backupDashboardState').backups, backups.map(({ sizeText, ...item }) => item));
});

test('restore stdout reports partial failures and keeps the existing dashboard disk and user', () => {
    const gx = loadNode('26 Manage backup dashboard.js');
    const initial = gx.run({ topic: 'backup-exec', payload: '@@USER synthetic\n@@DF device 1000 750 250 75% /data' }, { now: NOW }).result[0].payload;
    const [dashboard, exec] = gx.run({
        topic: 'backup-exec', backupAction: 'restore',
        payload: '@@DONE uploaded-test.tar.gz\n@@SAFETY pre-restore-test.tar.gz\n@@RESTORED data/conf/settings.xml\n@@FAILED missing\n@@SKIP optional\n@@LOG diagnostic'
    }, { now: NOW + 1000 }).result;
    assert.equal(exec, null);
    assert.equal(dashboard.payload.user, initial.user);
    assert.deepEqual(dashboard.payload.disk, initial.disk);
    assert.deepEqual(dashboard.payload.result, {
        ok: false, action: 'restore',
        message: 'Restored 1 item(s) from uploaded-test.tar.gz, FAILED: 1. Safety backup: pre-restore-test.tar.gz. Reboot the GX device to apply Venus OS settings.',
        at: '2026-11-22T12:00:01.000Z',
        included: [], restored: ['data/conf/settings.xml'], failed: ['missing'], skipped: ['optional'], log: ['diagnostic']
    });
});
