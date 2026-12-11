<#
.SYNOPSIS
  Nightly PC archive -> Omarchy (docs/device-backups.md): knowledge that is not in any Git remote.
.DESCRIPTION
  Collects Claude's memory notes, the user's global Claude instructions and skills, the home-network notes,
  all of ~/.ssh (private keys included), and every uncommitted (modified or untracked, not ignored) file of every
  Git checkout and worktree under -Roots. Packs them into one tar.gz and copies it with scp to
  ~/gx-backups/devices/pc on Omarchy, where the nightly restic job encrypts it and uploads it to Google Drive.
  The archive is chmod 600 on Omarchy. The host and key come from -BackupHost / -Key or the private file
  ~/.config/device-backup.json { "host": "...", "user": "user1", "key": "C:/Users/.../.ssh/<key>" }.
.EXAMPLE
  pwsh -NoProfile -File tools\backup\pc-backup.ps1 -DryRun
#>
param(
    [string[]]$Roots = @('C:\learn'),
    [string]$BackupHost,
    [string]$User,
    [string]$Key,
    [string]$RemoteDir = 'gx-backups/devices/pc',
    [switch]$DryRun
)
$ErrorActionPreference = 'Stop'

$cfgFile = Join-Path $HOME '.config/device-backup.json'
if (Test-Path $cfgFile) {
    $cfg = Get-Content $cfgFile -Raw | ConvertFrom-Json
    if (-not $BackupHost) { $BackupHost = $cfg.host }
    if (-not $User) { $User = $cfg.user }
    if (-not $Key) { $Key = $cfg.key }
}
if (-not $User) { $User = 'user1' }

$stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd'T'HHmm'Z'")
$stage = Join-Path ([IO.Path]::GetTempPath()) "pc-backup-$stamp"
$files = Join-Path $stage 'files'
New-Item -ItemType Directory -Force $files | Out-Null

function Add-Item([string]$Source, [string]$Target) {
    if (-not (Test-Path -LiteralPath $Source)) { return }
    $dest = Join-Path $files $Target
    New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
    Copy-Item -LiteralPath $Source -Destination $dest -Recurse -Force
}

try {
    $claude = Join-Path $HOME '.claude'
    Add-Item (Join-Path $claude 'CLAUDE.md') 'claude/CLAUDE.md'
    Add-Item (Join-Path $claude 'skills') 'claude/skills'
    Get-ChildItem (Join-Path $claude 'projects') -Directory -ErrorAction SilentlyContinue | ForEach-Object {
        Add-Item (Join-Path $_.FullName 'memory') "claude/projects/$($_.Name)/memory"
    }
    # The whole ~/.ssh, private keys included (owner's decision, 2026-12-12): the archive lands in a 0700 folder
    # on Omarchy and leaves it only inside the encrypted restic repository.
    Get-ChildItem (Join-Path $HOME '.ssh') -File -ErrorAction SilentlyContinue | ForEach-Object {
        Add-Item $_.FullName "ssh/$($_.Name)"
    }
    Add-Item 'C:\learn\home-network' 'learn/home-network'

    # Uncommitted work: every checkout and worktree under the roots.
    $repos = @{}
    foreach ($root in $Roots) {
        Get-ChildItem $root -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            if (Test-Path (Join-Path $_.FullName '.git')) {
                git -C $_.FullName worktree list --porcelain 2>$null |
                    Where-Object { $_ -like 'worktree *' } |
                    ForEach-Object { $repos[$_.Substring(9)] = $true }
            }
        }
    }
    $summary = @()
    foreach ($repo in $repos.Keys) {
        if (-not (Test-Path $repo)) { continue }
        $changed = @(git -C $repo ls-files -m -o --exclude-standard 2>$null)
        if ($changed.Count -eq 0) { continue }
        $tag = ($repo -replace '^[A-Za-z]:', '' -replace '[\\/]+', '_').Trim('_')
        foreach ($rel in $changed) {
            $src = Join-Path $repo $rel
            if (Test-Path -LiteralPath $src -PathType Leaf) { Add-Item $src "uncommitted/$tag/$rel" }
        }
        $summary += "$repo`t$($changed.Count) files`t$(git -C $repo rev-parse --abbrev-ref HEAD 2>$null)"
    }
    $summary | Set-Content (Join-Path $files 'uncommitted/INDEX.tsv') -ErrorAction SilentlyContinue

    $name = "pc-$stamp.tar.gz"
    $archive = Join-Path $stage $name
    tar -czf $archive -C $files .
    if ($LASTEXITCODE -ne 0) { throw "tar failed ($LASTEXITCODE)" }
    $hash = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLower()
    [IO.File]::WriteAllText("$archive.sha256", "$hash  $name`n")
    $size = (Get-Item $archive).Length
    Write-Output "pc-backup: $name $size bytes, $($repos.Count) checkouts scanned, $($summary.Count) with uncommitted files"

    if ($DryRun) { Write-Output 'pc-backup: dry run, not uploaded'; return }
    if (-not $BackupHost -or -not $Key) { throw "no host/key: set $cfgFile" }
    $sshOpts = @('-i', $Key, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10')
    ssh @sshOpts "$User@$BackupHost" "mkdir -p $RemoteDir && chmod 700 $RemoteDir"
    if ($LASTEXITCODE -ne 0) { throw 'ssh mkdir failed' }
    scp @sshOpts $archive "$User@${BackupHost}:$RemoteDir/"
    if ($LASTEXITCODE -ne 0) { throw 'scp archive failed' }
    scp @sshOpts "$archive.sha256" "$User@${BackupHost}:$RemoteDir/"
    if ($LASTEXITCODE -ne 0) { throw 'scp checksum failed' }
    # It carries private SSH keys: owner-only on Omarchy.
    ssh @sshOpts "$User@$BackupHost" "chmod 600 $RemoteDir/pc-*.tar.gz"
    if ($LASTEXITCODE -ne 0) { throw 'ssh chmod failed' }
    Write-Output "pc-backup: uploaded to $RemoteDir"
}
finally {
    Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
}
