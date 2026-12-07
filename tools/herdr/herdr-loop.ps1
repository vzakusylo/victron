<#
.SYNOPSIS
  Watches Herdr workers and open PRs; exits (waking the orchestrator) when something needs attention.

.DESCRIPTION
  Every -Seconds it records each worker's state and commit count, and each open PR's check summary.
  After -StatusEverySeconds of no commits or visible changes, ask a working worker for status without waiting.
  It exits with the events when:
    - a worker has new commits, emits NEED-CLAUDE:, or is blocked on a question / prompt;
    - a PR's checks finish, or a new failure appears;
    - a completed master deploy failed post-deploy health (read-only, once per run ID);
    - a ready PR is fully green with no unresolved review thread, and its worker is idle/done or absent: auto-merge is enabled;
    - a green PR has an active worker: auto-merge is deferred and the reason is reported once;
    - a ready PR is green but has unresolved threads (reported once per check count / thread count).
  Events already reported are kept in <StateDir>/herdr-loop.seen so a restart does not repeat them.
  -Once runs a single poll (used by tests and for a quick status).
#>
param(
    [string[]]$Workers = @(),
    [int]$Seconds = 60,
    [ValidateRange(1, 2147483647)][int]$StatusEverySeconds = 900,
    [double]$MaxHours = 12,
    [string]$Repo = 'vzakusylo/victron',
    [string]$WorktreeRoot = (Join-Path $HOME '.herdr\worktrees\victron'),
    # Outside the repo by default so the log / seen files can never be committed.
    [string]$StateDir = (Join-Path $HOME '.herdr\loop'),
    [switch]$Once,
    [switch]$NoAutoMerge
)

New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
$log = Join-Path $StateDir 'herdr-loop.log'
$seenFile = Join-Path $StateDir 'herdr-loop.seen'
$seen = @{}
if (Test-Path $seenFile) { Get-Content $seenFile | Where-Object { $_ } | ForEach-Object { $seen[$_] = 1 } }

function Test-NewEvent([string]$Key) {
    if ($script:seen.ContainsKey($Key)) { return $false }
    $script:seen[$Key] = 1
    Add-Content -Path $script:seenFile -Value $Key
    return $true
}

function Get-TextHash([string]$Text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text))).Replace('-', '') }
    finally { $sha.Dispose() }
}

function Get-CheckSummary($Rollup) {
    # Check runs carry conclusion/status; legacy status contexts carry only state. Anything that is neither
    # pending nor in the green allowlist (CANCELLED, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE, ERROR, ...)
    # counts as a failure, so "fully green" really means green.
    $states = @($Rollup | ForEach-Object {
        if ($_.conclusion) { "$($_.conclusion)".ToUpper() } elseif ($_.state) { "$($_.state)".ToUpper() } elseif ($_.status) { "$($_.status)".ToUpper() } else { 'UNKNOWN' }
    })
    $pending = @($states | Where-Object { $_ -in 'QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING', 'REQUESTED', 'EXPECTED' }).Count
    $green = @($states | Where-Object { $_ -in 'SUCCESS', 'SKIPPED', 'NEUTRAL' }).Count
    [pscustomobject]@{
        Total   = $states.Count
        Fail    = $states.Count - $pending - $green
        Pending = $pending
    }
}

function Get-WorkerState([string]$Branch, $Agents) {
    $agent = $Agents | Where-Object { $_.name -ceq "w-$Branch" } | Select-Object -First 1
    $status = if ($agent) { $agent.agent_status } else { 'missing' }
    $path = Join-Path $script:WorktreeRoot $Branch
    $commits = 0
    if (Test-Path $path) { $commits = @(git -C $path log --oneline 'origin/master..HEAD' 2>$null).Count }
    [pscustomobject]@{ Status = $status; Commits = $commits }
}

function Get-OpenThreadCount([int]$Number) {
    $owner, $name = $script:Repo -split '/', 2
    $query = 'query($endCursor:String){repository(owner:"' + $owner + '",name:"' + $name + '"){pullRequest(number:' + $Number +
        '){reviewThreads(first:100,after:$endCursor){nodes{isResolved} pageInfo{hasNextPage endCursor}}}}}'
    $counts = @(gh api graphql -f "query=$query" --paginate --jq '[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length' 2>$null)
    if ($LASTEXITCODE -ne 0 -or !$counts.Count -or ($counts -notmatch '^\d+$').Count) { return -1 }
    ($counts | Measure-Object -Sum).Sum
}

function Get-DeployHealthEvents {
    $listedRuns = gh run list --repo $Repo --workflow deploy-gx-code.yml --branch master --limit 10 --json databaseId,headSha,status,conclusion 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $listedRuns) { return }
    foreach ($run in ($listedRuns | Out-String | ConvertFrom-Json)) {
        if ($run.status -ne 'completed' -or $run.conclusion -eq 'success') { continue }
        $key = "deploy$($run.databaseId)"
        if ($seen.ContainsKey($key) -or $inspectedDeploys.Contains($key)) { continue }
        $lines = gh run view $run.databaseId --repo $Repo --log 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $lines) { continue }
        [void]$inspectedDeploys.Add($key)
        if (-not ($lines -match '\bHEALTH_OUTCOME:\s*failure\s*$')) { continue }
        $outcome = $run.conclusion
        $count = 0
        $details = @()
        foreach ($line in $lines) {
            if ($line -match '\bDEPLOY_OUTCOME:\s*(\w+)\s*$') { $outcome = $Matches[1] }
            if ($line -match '\|\s*owned-error\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|[^|]*\|[^|]*\|\s*(\d+)\s*\|\s*$') {
                $count += [long]$Matches[4]
                if ($details.Count -lt 3) {
                    $label = if ($Matches[2]) { $Matches[2] } else { $Matches[1] }
                    $details += [System.Net.WebUtility]::HtmlDecode("$label $($Matches[3])") -replace '[\x00-\x1F\x7F]', ' '
                }
            }
        }
        $sha = "$($run.headSha)" -replace '^(.{7}).*$', '$1'
        $summary = if ($details) { $details -join '; ' } else { 'no owned-error rows in log' }
        if (Test-NewEvent $key) {
            "DEPLOY $sha health FAILED: $count new error(s): $summary (deploy outcome: $outcome)"
        }
    }
}

$prev = @{}
$workerActivity = @{}
$lastPrompt = @{}
foreach ($key in $seen.Keys) {
    if ($key -match '^status\|([^|]+)\|(\d+)$') {
        $name = $Matches[1]
        $time = [long]$Matches[2]
        if (!$lastPrompt.ContainsKey($name) -or $time -gt $lastPrompt[$name]) { $lastPrompt[$name] = $time }
    }
}
$inspectedDeploys = [System.Collections.Generic.HashSet[string]]::new()
$end = (Get-Date).AddHours($MaxHours)
while ($true) {
    $events = @(Get-DeployHealthEvents)
    $agents = @()
    $listed = herdr agent list 2>$null
    $agentsKnown = $false
    if ($LASTEXITCODE -eq 0 -and $listed) {
        try {
            $agentList = ($listed | Out-String | ConvertFrom-Json -ErrorAction Stop).result.agents
            if ($agentList -is [array]) {
                $agents = $agentList
                $agentsKnown = $true
            }
        } catch {
            Write-Warning "Could not read Herdr worker state: $($_.Exception.Message)"
        }
    }

    foreach ($branch in $Workers) {
        $w = Get-WorkerState $branch $agents
        $key = "$($w.Status)|$($w.Commits)"
        $screen = @()
        if ($w.Status -ne 'missing') {
            $visible = @(herdr agent read "w-$branch" --source visible 2>$null)
            if ($LASTEXITCODE -eq 0) {
                $screen = @($visible | ForEach-Object { ($_ -replace '\s*[│┃]\s*$', '').TrimEnd() })
                foreach ($line in $screen) {
                    if ($line -cmatch '^\s*NEED-CLAUDE:\s*(\S.*)$') {
                        $question = $Matches[1]
                        if (Test-NewEvent "help|$branch|$(Get-TextHash $question)") {
                            $events += "HELP ${branch}: $question"
                        }
                    }
                }
            }
        }
        if ($prev.ContainsKey($branch) -and $prev[$branch] -ne $key) {
            $oldCommits = ($prev[$branch] -split '\|')[1]
            if ("$($w.Commits)" -ne $oldCommits) { $events += "$branch new commit(s): $($prev[$branch]) -> $key" }
        }
        if ($w.Status -eq 'blocked' -and (Test-NewEvent "blocked-$branch-$($w.Commits)")) {
            $tail = @($screen | Where-Object { $_ -match '\S' } | Select-Object -Last 8)
            $events += (@("$branch BLOCKED (question or prompt)") + $tail) -join "`n"
        }
        if ($w.Status -eq 'working' -and $screen.Count) {
            $now = ([DateTimeOffset](Get-Date)).ToUnixTimeSeconds()
            $fingerprint = "$key|$(Get-TextHash ($screen -join "`n"))"
            if (!$workerActivity.ContainsKey($branch) -or $workerActivity[$branch].Fingerprint -ne $fingerprint) {
                $workerActivity[$branch] = @{ Fingerprint = $fingerprint; Since = $now }
            }
            if (!$events -and $now - $workerActivity[$branch].Since -ge $StatusEverySeconds -and
                (!$lastPrompt.ContainsKey($branch) -or $now - $lastPrompt[$branch] -ge $StatusEverySeconds)) {
                $lastPrompt[$branch] = $now
                [void](Test-NewEvent "status|$branch|$now")
                herdr agent prompt "w-$branch" 'Status? One line: step, blocker, ETA. If you need Claude, start the line with NEED-CLAUDE:' 2>$null | Out-Null
                if ($LASTEXITCODE -ne 0) { Write-Warning "Could not request status from w-$branch (Herdr exit $LASTEXITCODE)." }
            }
        } else {
            $workerActivity.Remove($branch)
        }
        $prev[$branch] = $key
    }

    $prs = @()
    $listedPrs = gh pr list --repo $Repo --state open --json number,headRefName,isDraft 2>$null
    if ($LASTEXITCODE -eq 0 -and $listedPrs) { $prs = @($listedPrs | Out-String | ConvertFrom-Json) }
    foreach ($p in $prs) {
        $view = gh pr view $p.number --repo $Repo --json statusCheckRollup,autoMergeRequest,reviewDecision 2>$null | Out-String | ConvertFrom-Json
        $s = Get-CheckSummary $view.statusCheckRollup
        $sum = "fail=$($s.Fail) pending=$($s.Pending)"
        $k = "pr$($p.number)"
        if ($prev.ContainsKey($k) -and $prev[$k] -ne $sum -and $s.Pending -eq 0) { $events += "PR #$($p.number) checks done: $sum" }
        if ($prev.ContainsKey($k) -and $prev[$k] -notmatch 'fail=[1-9]' -and $s.Fail -gt 0) { $events += "PR #$($p.number) new failure: $sum" }
        $prev[$k] = $sum

        if (-not $p.isDraft -and -not $view.autoMergeRequest -and $view.reviewDecision -ne 'CHANGES_REQUESTED' -and
            $s.Fail -eq 0 -and $s.Pending -eq 0 -and $s.Total -gt 0) {
            $open = Get-OpenThreadCount $p.number
            if ($open -eq 0) {
                if (-not $seen.ContainsKey("auto$($p.number)")) {
                    $branch = $p.headRefName
                    $active = @($agents | Where-Object { $_.name -ceq "w-$branch" -and $_.agent_status -notin 'idle', 'done' })
                    if (-not $agentsKnown -or -not $branch) {
                        if (Test-NewEvent "autostate$($p.number)") {
                            $events += "PR #$($p.number) green but worker state unavailable: auto-merge NOT enabled"
                        }
                    } elseif ($active.Count) {
                        $status = $active[0].agent_status
                        if (Test-NewEvent "autoworker$($p.number)-$branch-$status") {
                            if ($status -eq 'working') {
                                $events += "PR #$($p.number) green but worker $branch still working: auto-merge NOT enabled"
                            } else {
                                $events += "PR #$($p.number) green but worker $branch is not idle or done ($status): auto-merge NOT enabled"
                            }
                        }
                    } elseif ($NoAutoMerge) {
                        [void](Test-NewEvent "auto$($p.number)")
                        $events += "PR #$($p.number) green, 0 open threads: auto-merge would be enabled (-NoAutoMerge)"
                    } else {
                        $mergeOut = gh pr merge $p.number --repo $Repo --auto --merge 2>&1
                        if ($LASTEXITCODE -eq 0) {
                            # Record only after a successful call, so a failed attempt is retried next poll.
                            [void](Test-NewEvent "auto$($p.number)")
                            $events += "PR #$($p.number) green, 0 open threads: auto-merge enabled"
                        } elseif (Test-NewEvent "autofail$($p.number)-$($s.Total)") {
                            $events += "PR #$($p.number) auto-merge FAILED (will retry): $((($mergeOut | Out-String).Trim() -split "`n")[0])"
                        }
                    }
                }
            } elseif ($open -gt 0 -and (Test-NewEvent "thr$($p.number)-$($s.Total)-$open")) {
                $events += "PR #$($p.number) green but $open open review thread(s): auto-merge NOT enabled"
            }
        }
    }

    $line = "$(Get-Date -Format 'HH:mm:ss') " + (($prev.GetEnumerator() | Sort-Object Name | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join '  ')
    Add-Content -Path $log -Value $line
    if ($events) { $events | ForEach-Object { Write-Output $_ }; exit 0 }
    if ($Once) { Write-Output 'no events'; exit 0 }
    if ((Get-Date) -ge $end) { Write-Output "loop ended after $MaxHours h"; exit 0 }
    Start-Sleep -Seconds $Seconds
}
