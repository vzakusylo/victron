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
    if ($a -like 'run list*') { return (ConvertTo-Json -InputObject @($fx.deploys) -Compress) }
    if ($a -like 'run view*') { return $fx.deployLogs."$($args[2])" }
    if ($a -like 'pr list*') {
        return ($fx.prs | Select-Object number, isDraft, @{n='headRefName';e={if ($_.headRefName) {$_.headRefName} else {'b'}}} | ConvertTo-Json -AsArray -Compress)
    }
    if ($a -like 'pr view*') {
        $n = [int]$args[2]; $p = $fx.prs | Where-Object number -eq $n
        $roll = @($p.rollup | ForEach-Object {
            if ($_ -like 'state:*') { @{ state = $_.Substring(6) } }
            elseif ($_ -in 'QUEUED','IN_PROGRESS','PENDING','WAITING') { @{ status = $_ } }
            else { @{ conclusion = $_ } } })
        return (@{ statusCheckRollup = $roll; autoMergeRequest = $p.autoMergeRequest; reviewDecision = $p.reviewDecision } | ConvertTo-Json -Depth 4 -Compress)
    }
    if ($a -like 'api graphql*') {
        $q = $args[3]; $n = [int]([regex]::Match($q, 'pullRequest\\(number:(\\d+)').Groups[1].Value)
        $threads = ($fx.prs | Where-Object number -eq $n).threads
        if ($args -notcontains '--paginate' -and $threads -is [array]) { $threads = $threads[0] }
        return (@($threads) | ForEach-Object { "$_" })
    }
    if ($a -like 'pr merge*') {
        Write-Host "MERGE-CALLED $($args[2])"
        if ($env:LOOP_MERGE_FAILS) { $global:LASTEXITCODE = 1; return 'GraphQL: auto-merge is not allowed' }
        return
    }
    throw "unexpected gh $a"
}
function herdr {
    if ($fx.agentListFails) { $global:LASTEXITCODE = 1; return }
    $global:LASTEXITCODE = 0
    if (($args -join ' ') -like 'agent read*') {
        if ($fx.screens) { return $fx.screens[[Math]::Min($global:poll, $fx.screens.Count - 1)] -split "\`n" }
        return
    }
    if (($args -join ' ') -like 'agent prompt*') {
        Write-Host "STATUS-PROMPT $($args[2]) at $global:poll"
        if ($args -contains '--wait') { throw 'prompt must not wait' }
        return
    }
    (@{ result = @{ agents = @($fx.agents) } } | ConvertTo-Json -Depth 4 -Compress)
}
function git { $global:LASTEXITCODE = 0; $c = $fx.commits[[Math]::Min($global:poll, $fx.commits.Count - 1)]; for ($i = 0; $i -lt $c; $i++) { "c$i commit" } }
function Get-Date([string]$Format) {
    $now = [datetime]::new(2026, 12, 7).AddSeconds($global:poll)
    if ($Format) { return $now.ToString($Format) }
    $now
}
function Start-Sleep { $global:poll++ }
$extra = @{}; if ($env:LOOP_NOAUTO) { $extra.NoAutoMerge = $true }; if ($env:LOOP_ONCE) { $extra.Once = $true }
& $env:LOOP_SCRIPT -Workers $fx.workers -StateDir $env:LOOP_STATE -WorktreeRoot $env:LOOP_ROOT -Seconds 1 -StatusEverySeconds 2 -MaxHours 1 @extra
`;

function run(fixture, { once = true, noAuto = false, state, mergeFails = false } = {}) {
    const dir = state ?? mkdtempSync(join(tmpdir(), 'herdr-loop-'));
    const root = join(dir, 'wt');
    for (const w of fixture.workers ?? []) mkdirSync(join(root, w), { recursive: true });
    const r = spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-Command', harness], {
        encoding: 'utf8',
        timeout: 60_000,
        env: {
            ...process.env, LOOP_FIXTURE: JSON.stringify({ workers: [], agents: [], commits: [0], prs: [], deploys: [], ...fixture }),
            LOOP_SCRIPT: loop, LOOP_STATE: dir, LOOP_ROOT: root,
            LOOP_ONCE: once ? '1' : '', LOOP_NOAUTO: noAuto ? '1' : '', LOOP_MERGE_FAILS: mergeFails ? '1' : '',
        },
    });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout, dir };
}

const green = ['SUCCESS', 'SUCCESS', 'SKIPPED'];

test('failed deploy health reports the total, first three owned errors, and deploy outcome once across restarts', { skip: !hasPwsh }, t => {
    const fx = {
        deploys: [{ databaseId: 51, headSha: '0123456789', status: 'completed', conclusion: 'failure' }],
        deployLogs: { 51: [
            'deploy\tUNKNOWN STEP\t2026-12-06T04:39:39Z   HEALTH_OUTCOME: failure',
            'deploy\tUNKNOWN STEP\t2026-12-06T04:39:48Z   DEPLOY_OUTCOME: success',
            ...[1, 2, 3, 4].map(i => `deploy\tUNKNOWN STEP\t2026-12-06T04:39:48Z | owned-error | id${i} | Node${i} | Error &#124; detail | first | last | ${i} |`),
            '| classified-warning | warn | Warning | Ignore | first | last | 99 |'
        ] }
    };
    const first = run(fx);
    t.after(() => rmSync(first.dir, { recursive: true, force: true }));
    assert.match(first.out, /DEPLOY 0123456 health FAILED: 10 new error\(s\): Node1 Error \| detail; Node2 Error \| detail; Node3 Error \| detail \(deploy outcome: success\)/);
    assert.doesNotMatch(first.out, /Node4|Warning/);
    assert.match(readFileSync(join(first.dir, 'herdr-loop.seen'), 'utf8'), /^deploy51\r?$/m);
    assert.match(run(fx, { state: first.dir }).out, /^no events/m);
});

test('successful deploys and failed runs with green health produce no deploy event', { skip: !hasPwsh }, t => {
    const { out, dir } = run({
        deploys: [
            { databaseId: 52, status: 'completed', conclusion: 'success' },
            { databaseId: 53, status: 'completed', conclusion: 'failure' },
            { databaseId: 54, status: 'in_progress' }
        ],
        deployLogs: { 52: ['HEALTH_OUTCOME: success'], 53: ['HEALTH_OUTCOME: success'], 54: ['HEALTH_OUTCOME: failure'] }
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    assert.match(out, /^no events/m);
    assert.equal(existsSync(join(dir, 'herdr-loop.seen')), false);
});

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
        [{ number: 308, isDraft: false, rollup: green, threads: [0, 1] }, /1 open review thread/],
        [{ number: 309, isDraft: false, rollup: green, threads: 0, autoMergeRequest: { enabled: true } }, /no events/],
        [{ number: 314, isDraft: false, rollup: green, threads: 0, reviewDecision: 'CHANGES_REQUESTED' }, /no events/],
    ];
    for (const [pr, expected] of cases) {
        const { out, dir } = run({ prs: [pr] });
        assert.doesNotMatch(out, /MERGE-CALLED/, `PR ${pr.number}`);
        assert.match(out, expected, `PR ${pr.number}`);
        rmSync(dir, { recursive: true, force: true });
    }
});

test('working green PR is deferred once and retried when its worker is done', { skip: !hasPwsh }, t => {
    const fx = { workers: ['demo'], prs: [{ number: 315, headRefName: 'demo', isDraft: false, rollup: green, threads: 0 }] };
    const withStatus = agent_status => ({ ...fx, agents: [{ name: 'w-demo', agent_status }] });
    const first = run(withStatus('working'));
    t.after(() => rmSync(first.dir, { recursive: true, force: true }));
    assert.match(first.out, /PR #315 green but worker demo still working: auto-merge NOT enabled/);
    assert.doesNotMatch(first.out, /MERGE-CALLED/);
    assert.match(run(withStatus('working'), { state: first.dir }).out, /no events/);
    assert.match(run(withStatus('done'), { state: first.dir }).out, /MERGE-CALLED 315/);
});

test('a blocked matching worker holds its PR, but an unrelated worker does not', { skip: !hasPwsh }, t => {
    const { out, dir } = run({
        workers: ['demo'],
        agents: [{ name: 'w-demo', agent_status: 'blocked' }],
        prs: [
            { number: 316, headRefName: 'demo', isDraft: false, rollup: green, threads: 0 },
            { number: 317, headRefName: 'other', isDraft: false, rollup: green, threads: 0 },
        ]
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    assert.match(out, /worker demo is not idle or done \(blocked\)/);
    assert.doesNotMatch(out, /MERGE-CALLED 316/);
    assert.match(out, /MERGE-CALLED 317/);
});

test('Herdr listing failure does not count as an absent worker', { skip: !hasPwsh }, t => {
    const { out, dir } = run({
        agentListFails: true, prs: [{ number: 318, headRefName: 'demo', isDraft: false, rollup: green, threads: 0 }]
    });
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    assert.match(out, /worker state unavailable: auto-merge NOT enabled/);
    assert.doesNotMatch(out, /MERGE-CALLED/);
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
    const blocked = run({ workers: ['demo'], agents: [{ name: 'w-demo', agent_status: 'blocked' }], commits: [1], screens: ['Waiting for input'] });
    assert.match(blocked.out, /demo BLOCKED[^\n]*\nWaiting for input/);
    const again = run({ workers: ['demo'], agents: [{ name: 'w-demo', agent_status: 'blocked' }], commits: [1] }, { state: blocked.dir });
    assert.match(again.out, /no events/);
    rmSync(blocked.dir, { recursive: true, force: true });

    const commits = run({ workers: ['demo'], agents: [{ name: 'w-demo', agent_status: 'working' }], commits: [1, 1, 3] }, { once: false });
    assert.match(commits.out, /demo new commit\(s\): working\|1 -> working\|3/);
    assert.ok(existsSync(join(commits.dir, 'herdr-loop.log')));
    rmSync(commits.dir, { recursive: true, force: true });
});

test('prompts only after an unchanged interval, and finds a new help request once across restarts', { skip: !hasPwsh }, t => {
    const fx = { workers: ['demo'], agents: [{ name: 'w-demo', agent_status: 'working' }] };
    const help = '  NEED-CLAUDE: Which threshold is approved?   ┃';
    const first = run({ ...fx, screens: ['step one', 'step two', 'step two', 'step two', help] }, { once: false });
    t.after(() => rmSync(first.dir, { recursive: true, force: true }));
    assert.deepEqual(first.out.match(/STATUS-PROMPT.*$/gm), ['STATUS-PROMPT w-demo at 3']);
    assert.match(first.out, /^HELP demo: Which threshold is approved\?\r?$/m);
    assert.match(readFileSync(join(first.dir, 'herdr-loop.seen'), 'utf8'), /^status\|demo\|\d+\r?$/m);

    const second = run({ ...fx, screens: [help, help, help, `${help}\nNEED-CLAUDE: Second question?`] },
        { once: false, state: first.dir });
    assert.doesNotMatch(second.out, /STATUS-PROMPT|Which threshold/);
    assert.match(second.out, /^HELP demo: Second question\?/m);
});
