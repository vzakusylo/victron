const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const watcher = join(__dirname, '..', 'tools', 'herdr', 'watch-worker.ps1');

test('Herdr watcher requires a branch, reports merges, and nudges workers toward gated auto-merge', () => {
    const script = readFileSync(watcher, 'utf8');
    assert.match(script, /\[Parameter\(Mandatory\)\]\s*(?:\[[^\]]+\]\s*)*\[string\]\$Branch,/);
    assert.match(script, /"RESULT merged: PR \$\(\$merged\.number\) MERGED"/);
    assert.match(script, /enable auto-merge \(gh pr merge [^\r\n]*--auto --merge\)/);
});

test('Herdr watcher stops on closure and only nudges an auto-merging PR when checks fail', (t) => {
    const command = `
        $ErrorActionPreference = 'Stop'
        function gh {
            $global:LASTEXITCODE = 0
            if ($global:polled) { return '[{"number":221,"state":"MERGED"}]' }
            $global:polled = $true
            $env:WATCH_TEST_PR
        }
        function herdr {
            $global:LASTEXITCODE = 0
            switch ($args[1]) {
                'list' { 'HERDR_LIST' | Write-Host; '{"result":{"agents":[{"name":"w-demo","pane_id":"w1:p1","agent_status":"idle"}]}}' }
                'send-text' { Write-Host "NUDGE $($args[3])" }
                'send-keys' { Write-Host "KEY $($args[3])" }
                default { throw "Unexpected Herdr command: $args" }
            }
        }
        function Start-Sleep {}
        & $env:WATCH_TEST_SCRIPT -Branch demo
    `;
    const cases = [
        [{ state: 'CLOSED' }, /RESULT closed: PR #221/, false],
        [{ state: 'OPEN', autoMergeRequest: {}, statusCheckRollup: [{ status: 'IN_PROGRESS' }] }, /RESULT merged: PR 221 MERGED/, false],
        [{ state: 'OPEN', autoMergeRequest: {}, statusCheckRollup: [{ conclusion: 'FAILURE' }] }, /RESULT merged: PR 221 MERGED/, true],
    ];
    for (const [pr, result, nudged] of cases) {
        const run = spawnSync('pwsh', ['-NoProfile', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
            encoding: 'utf8',
            env: { ...process.env, WATCH_TEST_SCRIPT: watcher, WATCH_TEST_PR: JSON.stringify([{ number: 221, ...pr }]) },
            timeout: 10000,
        });
        if (run.error?.code === 'ENOENT') return t.skip('PowerShell is not installed');
        assert.ifError(run.error);
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, result);
        assert.equal(run.stdout.includes('NUDGE'), nudged);
        assert.equal(run.stdout.includes('KEY Enter'), nudged);
        assert.equal(run.stdout.includes('HERDR_LIST'), pr.state !== 'CLOSED');
    }
});
