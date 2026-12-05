<#
.SYNOPSIS
  Watches Herdr workers and open PRs; exits (waking the orchestrator) when something needs attention.

.DESCRIPTION
  Every -Seconds it records each worker's state and commit count, and each open PR's check summary.
  It exits with the events when:
    - a worker has new commits, or is blocked on a question / prompt;
    - a PR's checks finish, or a new failure appears;
    - a ready PR is fully green with no unresolved review thread: auto-merge is enabled (owner rule, 5 Dec 2026);
    - a ready PR is green but has unresolved threads (reported once per check count / thread count).
  Events already reported are kept in <StateDir>/herdr-loop.seen so a restart does not repeat them.
  -Once runs a single poll (used by tests and for a quick status).
#>
param(
    [string[]]$Workers = @(),
    [int]$Seconds = 60,
    [double]$MaxHours = 12,
    [string]$Repo = 'vzakusylo/victron',
    [string]$WorktreeRoot = (Join-Path $HOME '.herdr\worktrees\victron'),
    [string]$StateDir = $PSScriptRoot,
    [switch]$Once,
    [switch]$NoAutoMerge
)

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

function Get-CheckSummary($Rollup) {
    $states = @($Rollup | ForEach-Object { if ($_.conclusion) { $_.conclusion } else { $_.status } })
    [pscustomobject]@{
        Total   = $states.Count
        Fail    = @($states | Where-Object { $_ -eq 'FAILURE' }).Count
        Pending = @($states | Where-Object { $_ -in 'QUEUED', 'IN_PROGRESS', 'PENDING', 'WAITING' }).Count
    }
}

function Get-WorkerState([string]$Branch, $Agents) {
    $agent = $Agents | Where-Object { $_.name -eq "w-$Branch" } | Select-Object -First 1
    $status = if ($agent) { $agent.agent_status } else { 'missing' }
    $path = Join-Path $script:WorktreeRoot $Branch
    $commits = 0
    if (Test-Path $path) { $commits = @(git -C $path log --oneline 'origin/master..HEAD' 2>$null).Count }
    [pscustomobject]@{ Status = $status; Commits = $commits }
}

function Get-OpenThreadCount([int]$Number) {
    $owner, $name = $script:Repo -split '/', 2
    $query = '{repository(owner:"' + $owner + '",name:"' + $name + '"){pullRequest(number:' + $Number +
        '){reviewThreads(first:100){nodes{isResolved}}}}}'
    $count = gh api graphql -f "query=$query" --jq '[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length' 2>$null
    if ($LASTEXITCODE -ne 0 -or "$count" -notmatch '^\d+$') { return -1 }
    [int]$count
}

$prev = @{}
$end = (Get-Date).AddHours($MaxHours)
while ($true) {
    $events = @()
    $agents = @()
    $listed = herdr agent list 2>$null
    if ($LASTEXITCODE -eq 0 -and $listed) { $agents = @(($listed | Out-String | ConvertFrom-Json).result.agents) }

    foreach ($branch in $Workers) {
        $w = Get-WorkerState $branch $agents
        $key = "$($w.Status)|$($w.Commits)"
        if ($prev.ContainsKey($branch) -and $prev[$branch] -ne $key) {
            $oldCommits = ($prev[$branch] -split '\|')[1]
            if ("$($w.Commits)" -ne $oldCommits) { $events += "$branch new commit(s): $($prev[$branch]) -> $key" }
        }
        if ($w.Status -eq 'blocked' -and (Test-NewEvent "blocked-$branch-$($w.Commits)")) {
            $events += "$branch BLOCKED (question or prompt)"
        }
        $prev[$branch] = $key
    }

    $prs = @()
    $listedPrs = gh pr list --repo $Repo --state open --json number,headRefName,isDraft 2>$null
    if ($LASTEXITCODE -eq 0 -and $listedPrs) { $prs = @($listedPrs | Out-String | ConvertFrom-Json) }
    foreach ($p in $prs) {
        $view = gh pr view $p.number --repo $Repo --json statusCheckRollup 2>$null | Out-String | ConvertFrom-Json
        $s = Get-CheckSummary $view.statusCheckRollup
        $sum = "fail=$($s.Fail) pending=$($s.Pending)"
        $k = "pr$($p.number)"
        if ($prev.ContainsKey($k) -and $prev[$k] -ne $sum -and $s.Pending -eq 0) { $events += "PR #$($p.number) checks done: $sum" }
        if ($prev.ContainsKey($k) -and $prev[$k] -notmatch 'fail=[1-9]' -and $s.Fail -gt 0) { $events += "PR #$($p.number) new failure: $sum" }
        $prev[$k] = $sum

        if (-not $p.isDraft -and $s.Fail -eq 0 -and $s.Pending -eq 0 -and $s.Total -gt 0) {
            $open = Get-OpenThreadCount $p.number
            if ($open -eq 0) {
                if (Test-NewEvent "auto$($p.number)") {
                    if ($NoAutoMerge) { $events += "PR #$($p.number) green, 0 open threads: auto-merge would be enabled (-NoAutoMerge)" }
                    else {
                        gh pr merge $p.number --repo $Repo --auto --merge 2>&1 | Out-Null
                        $events += "PR #$($p.number) green, 0 open threads: auto-merge enabled"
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
