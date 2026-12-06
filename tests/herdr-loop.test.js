const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const loop = join(__dirname, '..', 'tools', 'herdr', 'herdr-loop.ps1');
const pwsh = process.platform === 'win32' ? 'pwsh' : 'pwsh';
const hasPwsh = spawnSync(pwsh, ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0;

// Mocks gh / herdr / git / Start-Sleep. Each scenario is a JSON fixture:
//   prs: [{ number, isDraft, rollup: [...states], threads }], agents: [{ name, agent_status }],
//   commits: [n per poll] for worker "demo".
const harness = `
$ErrorActionPreference = 'Stop'
$fx = $env:LOOP_FIXTURE | ConvertFrom-Json
$global:poll = 0
function gh {
    $global:LASTEXITCODE = 0
    $a = $args -join ' '
    if ($a -like 'pr list*') { return ($fx.prs | Select-Object number, isDraft, @{n='headRefName';e={'b'}} | ConvertTo-Json -AsArray -Compress) }
    if ($a -like 'pr view*') {
        $n = [int]$args[2]; $p = $fx.prs | Where-Object number -eq $n
        $roll = @($p.rollup | ForEach-Object {
            if ($_ -like 'state:*') { @{ state = $_.Substring(6) } }
            elseif ($_ -in 'QUEUED','IN_PROGRESS','PENDING','WAITING') { @{ status = $_ } }
            else { @{ conclusion = $_ } } })
        return (@{ statusCheckRollup = $roll } | ConvertTo-Json -Depth 4 -Compress)
    }
    if ($a -like 'api graphql*') { $q = $args[3]; $n = [int]([regex]::Match($q, 'pullRequest\\(number:(\\d+)').Groups[1].Value); return "$(($fx.prs | Where-Object number -eq $n).threads)" }
    if ($a -like 'pr merge*') {
        Write-Host "MERGE-CALLED $($args[2])"
        if ($env:LOOP_MERGE_FAILS) { $global:LASTEXITCODE = 1; return 'GraphQL: auto-merge is not allowed' }
        return
    }
    throw "unexpected gh $a"
}
function herdr { $global:LASTEXITCODE = 0; (@{ result = @{ agents = @($fx.agents) } } | ConvertTo-Json -Depth 4 -Compress) }
function git { $global:LASTEXITCODE = 0; $c = $fx.commits[[Math]::Min($global:poll, $fx.commits.Count - 1)]; 1..$c | ForEach-Object { "c$_ commit" } }
function Start-Sleep { $global:poll++ }
$extra = @{}; if ($env:LOOP_NOAUTO) { $extra.NoAutoMerge = $true }; if ($env:LOOP_ONCE) { $extra.Once = $true }
& $env:LOOP_SCRIPT -Workers $fx.workers -StateDir $env:LOOP_STATE -WorktreeRoot $env:LOOP_ROOT -Seconds 1 -MaxHours 1 @extra
`;

function run(fixture, { once = true, noAuto = false, state, mergeFails = false } = {}) {
    const dir = state ?? mkdtempSync(join(tmpdir(), 'herdr-loop-'));
    const root = join(dir, 'wt');
    for (const w of fixture.workers ?? []) mkdirSync(join(root, w), { recursive: true });
    const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', harness], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
            ...process.env, LOOP_FIXTURE: JSON.stringify({ workers: [], agents: [], commits: [0], prs: [], ...fixture }),
            LOOP_SCRIPT: loop, LOOP_STATE: dir, LOOP_ROOT: root,
            LOOP_ONCE: once ? '1' : '', LOOP_NOAUTO: noAuto ? '1' : '', LOOP_MERGE_FAILS: mergeFails ? '1' : '',
        },
    });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout, dir };
}

const green = ['SUCCESS', 'SUCCESS', 'SKIPPED'];

test('loop script documents the auto-merge rule and the seen-state file', () => {
    const s = readFileSync(loop, 'utf8');
    assert.match(s, /gh pr merge \$p\.number --repo \$Repo --auto --merge/);
    assert.match(s, /herdr-loop\.seen/);
    assert.match(s, /-not \$p\.isDraft/);
});

test('green ready PR with no open threads gets auto-merge once, and a restart does not repeat it', { skip: !hasPwsh }, () => {
    const fx = { prs: [{ number: 301, isDraft: false, rollup: green, threads: 0 }] };
    const first = run(fx);
    assert.match(first.out, /MERGE-CALLED 301/);
    assert.match(first.out, /PR #301 green, 0 open threads: auto-merge enabled/);
    assert.match(readFileSync(join(first.dir, 'herdr-loop.seen'), 'utf8'), /auto301/);
    const second = run(fx, { state: first.dir });
    assert.doesNotMatch(second.out, /MERGE-CALLED/);
    assert.match(second.out, /no events/);
    rmSync(first.dir, { recursive: true, force: true });
});

test('open review threads, drafts, failures and pending checks never enable auto-merge', { skip: !hasPwsh }, () => {
    const cases = [
        [{ number: 302, isDraft: false, rollup: green, threads: 2 }, /PR #302 green but 2 open review thread\(s\): auto-merge NOT enabled/],
        [{ number: 303, isDraft: true, rollup: green, threads: 0 }, /no events/],
        [{ number: 304, isDraft: false, rollup: ['SUCCESS', 'FAILURE'], threads: 0 }, /no events/],
        [{ number: 305, isDraft: false, rollup: ['SUCCESS', 'IN_PROGRESS'], threads: 0 }, /no events/],
        [{ number: 306, isDraft: false, rollup: green, threads: -1 }, /no events/],
    ];
    for (const [pr, expected] of cases) {
        const { out, dir } = run({ prs: [pr] });
        assert.doesNotMatch(out, /MERGE-CALLED/, `PR ${pr.number}`);
        assert.match(out, expected, `PR ${pr.number}`);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('cancelled, timed-out and legacy error states count as failures, never as green', { skip: !hasPwsh }, () => {
    for (const bad of ['TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'state:ERROR', 'state:FAILURE']) {
        const { out, dir } = run({ prs: [{ number: 310, isDraft: false, rollup: ['SUCCESS', bad], threads: 0 }] });
        assert.doesNotMatch(out, /MERGE-CALLED/, bad);
        rmSync(dir, { recursive: true, force: true });
    }
    const pendingLegacy = run({ prs: [{ number: 311, isDraft: false, rollup: ['SUCCESS', 'state:PENDING'], threads: 0 }] });
    assert.doesNotMatch(pendingLegacy.out, /MERGE-CALLED/);
    rmSync(pendingLegacy.dir, { recursive: true, force: true });
    const neutral = run({ prs: [{ number: 312, isDraft: false, rollup: ['SUCCESS', 'NEUTRAL', 'state:SUCCESS'], threads: 0 }] });
    assert.match(neutral.out, /MERGE-CALLED 312/);
    rmSync(neutral.dir, { recursive: true, force: true });
});

test('a failed auto-merge call is reported once and retried on the next run', { skip: !hasPwsh }, () => {
    const fx = { prs: [{ number: 313, isDraft: false, rollup: green, threads: 0 }] };
    const failed = run(fx, { mergeFails: true });
    assert.match(failed.out, /MERGE-CALLED 313/);
    assert.match(failed.out, /PR #313 auto-merge FAILED \(will retry\): GraphQL: auto-merge is not allowed/);
    assert.doesNotMatch(readFileSync(join(failed.dir, 'herdr-loop.seen'), 'utf8'), /^auto313$/m);
    const retried = run(fx, { state: failed.dir });
    assert.match(retried.out, /MERGE-CALLED 313/);
    assert.match(retried.out, /auto-merge enabled/);
    rmSync(failed.dir, { recursive: true, force: true });
});

test('default state directory is outside the repository', () => {
    const s = readFileSync(loop, 'utf8');
    assert.match(s, /\[string\]\$StateDir = \(Join-Path \$HOME '\.herdr\\loop'\)/);
    assert.doesNotMatch(s, /\$StateDir = \$PSScriptRoot/);
});

test('-NoAutoMerge reports instead of merging', { skip: !hasPwsh }, () => {
    const { out, dir } = run({ prs: [{ number: 307, isDraft: false, rollup: green, threads: 0 }] }, { noAuto: true });
    assert.doesNotMatch(out, /MERGE-CALLED/);
    assert.match(out, /auto-merge would be enabled \(-NoAutoMerge\)/);
    rmSync(dir, { recursive: true, force: true });
});

test('blocked worker is reported once; new commits wake the loop, idle/working flips do not', { skip: !hasPwsh }, () => {
    const blocked = run({ workers: ['demo'], agents: [{ name: 'w-demo', agent_status: 'blocked' }], commits: [1] });
    assert.match(blocked.out, /demo BLOCKED/);
    const again = run({ workers: ['demo'], agents: [{ name: 'w-demo', agent_status: 'blocked' }], commits: [1] }, { state: blocked.dir });
    assert.match(again.out, /no events/);
    rmSync(blocked.dir, { recursive: true, force: true });

    const commits = run({ workers: ['demo'], agents: [{ name: 'w-demo', agent_status: 'working' }], commits: [1, 1, 3] }, { once: false });
    assert.match(commits.out, /demo new commit\(s\): working\|1 -> working\|3/);
    assert.ok(existsSync(join(commits.dir, 'herdr-loop.log')));
    rmSync(commits.dir, { recursive: true, force: true });
});
