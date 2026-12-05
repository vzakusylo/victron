<#
.SYNOPSIS
  Install an SSH key for root on a Venus OS device, where it survives firmware updates.
.DESCRIPTION
  Creates the key pair if it does not exist (ed25519, no passphrase), appends the public key to
  /data/home/root/.ssh/authorized_keys (the /data partition is kept on firmware updates; the root
  password lives on the rootfs and resets) and tests a key-only login.
  Needs SSH on LAN enabled and a root password set (docs/rpi-venus-pi4.md). You type the root
  password once, in this terminal; the script never sees it.
.EXAMPLE
  .\install-ssh-key.ps1 -VenusHost 192.168.0.180
#>
param(
  [Parameter(Mandatory)][string]$VenusHost,
  [string]$KeyPath = (Join-Path $HOME '.ssh\id_ed25519_rpi_venus')
)
$ErrorActionPreference = 'Stop'

# Start-Process with a quoted "" passes a real empty passphrase on PowerShell 5.1 and 7 alike.
# (`-N '""'` in PowerShell 7 gives the key the literal passphrase "", and PS 5.1 drops `-N ''`.)
function Invoke-KeyGen([string[]]$KeyGenArgs) {
  $out = [IO.Path]::GetTempFileName()
  try {
    $p = Start-Process ssh-keygen -ArgumentList $KeyGenArgs -NoNewWindow -Wait -PassThru -RedirectStandardOutput $out
    return $p.ExitCode
  } finally { Remove-Item $out -ErrorAction SilentlyContinue }
}
if (-not (Test-Path $KeyPath)) {
  $rc = Invoke-KeyGen @('-t', 'ed25519', '-N', '""', '-C', "venus-$VenusHost", '-f', "`"$KeyPath`"")
  if ($rc -ne 0) { throw "ssh-keygen failed ($rc)" }
}
# A key with a passphrase would make BatchMode logins fail later: check it opens with an empty one.
if ((Invoke-KeyGen @('-y', '-P', '""', '-f', "`"$KeyPath`"")) -ne 0) {
  throw "$KeyPath has a passphrase (or is unreadable). Delete it and run again."
}

$pub = "$KeyPath.pub"
Write-Host "Installing $pub on root@$VenusHost - type the root password when asked." -ForegroundColor Cyan
Get-Content $pub | ssh -o StrictHostKeyChecking=accept-new "root@$VenusHost" `
  'mkdir -p /data/home/root/.ssh && cat >> /data/home/root/.ssh/authorized_keys && chmod 700 /data/home/root/.ssh && chmod 600 /data/home/root/.ssh/authorized_keys && echo KEY-INSTALLED'

Write-Host 'Testing key login...' -ForegroundColor Cyan
ssh -i $KeyPath -o BatchMode=yes -o IdentitiesOnly=yes "root@$VenusHost" 'echo KEY-LOGIN-OK'
if ($LASTEXITCODE -ne 0) { throw 'Key login failed.' }
Write-Host "Use: ssh -i $KeyPath root@$VenusHost"
