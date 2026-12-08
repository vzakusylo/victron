<#
.SYNOPSIS
Watches a Herdr worker and its pull request until merge, worker exit, or timeout.
.DESCRIPTION
Claude runs this as a background shell command in the same chat. The watcher
itself uses no model tokens; its exit wakes Claude in that chat.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$Branch,
    [string]$Agent = "w-$Branch",
    [ValidateRange(1, 360)]
    [int]$Minutes = 5,
    [ValidateRange(1, 168)]
    [int]$MaxHours = 6
)

$ErrorActionPreference = 'Stop'
$clock = [Diagnostics.Stopwatch]::StartNew()
$limit = [TimeSpan]::FromHours($MaxHours)
$pane = $null

while ($clock.Elapsed -lt $limit) {
    $json = gh pr list --head $Branch --state all --json number,state,autoMergeRequest,statusCheckRollup
    if ($LASTEXITCODE -ne 0) { throw "gh pr list failed for $Branch (exit $LASTEXITCODE)." }
    $prs = @($json | ConvertFrom-Json | Where-Object { $_.number -and $_.state })
    $merged = $prs | Where-Object state -eq 'MERGED' | Select-Object -First 1
    if ($merged) {
        "RESULT merged: PR $($merged.number) MERGED"
        return
    }
    $open = $prs | Where-Object state -eq 'OPEN' | Select-Object -First 1
    $closed = $prs | Where-Object state -eq 'CLOSED' | Select-Object -First 1
    if (-not $open -and $closed) {
        "RESULT closed: PR #$($closed.number)"
        return
    }

    $json = herdr agent list
    if ($LASTEXITCODE -ne 0) { throw "herdr agent list failed (exit $LASTEXITCODE)." }
    $listing = $json | ConvertFrom-Json
    if ($null -eq $listing.result.agents) { throw 'Herdr response is missing result.agents.' }
    $worker = $listing.result.agents | Where-Object name -CEQ $Agent
    if (-not $worker) {
        'RESULT worker gone'
        return
    }

    $pane = $worker.pane_id
    if (-not $pane -or -not $worker.agent_status) { throw "Incomplete Herdr state for $Agent." }
    $prSummary = ($prs | ForEach-Object { "#$($_.number) $($_.state)" }) -join ', '
    "$(Get-Date -Format 'HH:mm') PR=[$prSummary] worker=$($worker.agent_status)"

    $failedChecks = $open.statusCheckRollup | Where-Object {
        $_.conclusion -in 'FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE' -or
        $_.state -in 'FAILURE', 'ERROR'
    }
    if ($worker.agent_status -in 'idle', 'done', 'blocked' -and (-not $open.autoMergeRequest -or $failedChecks)) {
        $text = if ($open) {
            "Progress check: PR #$($open.number) is open. Fix every failing check and review comment, resolve all threads, then enable auto-merge (gh pr merge $($open.number) --auto --merge). Keep watching until merged. If blocked, say exactly why."
        } else {
            'Progress check: No open PR for this branch. Finish the brief, then open the PR once the queue allows it. After fixing all comments and resolving all threads, enable auto-merge (gh pr merge --auto --merge). If blocked, say exactly why.'
        }
        herdr pane send-text $pane $text | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "herdr pane send-text failed for $pane (exit $LASTEXITCODE)." }
        herdr pane send-keys $pane Enter | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "herdr pane send-keys failed for $pane (exit $LASTEXITCODE)." }
    }

    $remaining = ($limit - $clock.Elapsed).TotalSeconds
    if ($remaining -gt 0) {
        Start-Sleep -Seconds ([Math]::Min($Minutes * 60, $remaining))
    }
}

"RESULT timeout after $MaxHours h"
# Do not copy the pane into this output: it can show command output with secrets. Read it in Herdr instead.
if ($pane) { "Read the worker pane with: tools/herdr/herdr-task.ps1 read $Branch" }
