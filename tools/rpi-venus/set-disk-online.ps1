<#
.SYNOPSIS
  Bring a microSD card back online and writable after a failed `wsl --mount`.
.DESCRIPTION
  `wsl --mount \\.\PHYSICALDRIVEn` does not support SD card readers. A failed attempt can leave the
  disk Offline in Windows; balenaEtcher then fails with "writer process ended unexpectedly".
  This undoes it: wsl --unmount (errors are harmless), then Set-Disk online and read-write.
  Needs an elevated PowerShell. Refuses system, boot and non-SD/USB disks.
.EXAMPLE
  .\set-disk-online.ps1 -DiskNumber 1
#>
param([Parameter(Mandatory)][int]$DiskNumber)
$ErrorActionPreference = 'Stop'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this in an elevated PowerShell.'
}

$disk = Get-Disk -Number $DiskNumber
if ($disk.IsSystem -or $disk.IsBoot) { throw "Disk $DiskNumber is a system/boot disk: refusing." }
if ($disk.BusType -notin @('SD', 'USB', 'MMC')) {
  throw "Disk $DiskNumber is on bus '$($disk.BusType)' ($($disk.FriendlyName)): expected an SD/USB card reader."
}

# A leftover WSL attach keeps the disk offline; "not attached" errors are expected and ignored.
$msg = (wsl.exe --unmount "\\.\PHYSICALDRIVE$DiskNumber" 2>&1 | Out-String) -replace "`0", ''
if ($msg.Trim()) { Write-Host "wsl --unmount: $($msg.Trim())" }

if ($disk.IsOffline) { Set-Disk -Number $DiskNumber -IsOffline $false }
if ($disk.IsReadOnly) { Set-Disk -Number $DiskNumber -IsReadOnly $false }
$disk = Get-Disk -Number $DiskNumber
Write-Host "Disk $DiskNumber ($($disk.FriendlyName)): $($disk.OperationalStatus), offline=$($disk.IsOffline), readonly=$($disk.IsReadOnly)"
