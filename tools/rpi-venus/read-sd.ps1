<#
.SYNOPSIS
  Copy the start of a microSD card (raw) to an image file so WSL can inspect it.
.DESCRIPTION
  `wsl --mount` does not support SD card readers, so read the card as \\.\PhysicalDriveN instead
  and loop-mount the copy in WSL (inspect-image.sh). Needs an elevated PowerShell.
  Refuses system, boot and non-removable disks.
.EXAMPLE
  Get-Disk | Format-Table Number, FriendlyName, BusType, Size     # find the card
  .\read-sd.ps1 -DiskNumber 1 -OutFile C:\temp\sd.img -MegaBytes 1400
.NOTES
  1400 MB covers the boot partition and the stock Large rootfs (p2). Use -MegaBytes 0 for the whole card.
#>
param(
  [Parameter(Mandatory)][int]$DiskNumber,
  [Parameter(Mandatory)][string]$OutFile,
  [int]$MegaBytes = 1400
)
$ErrorActionPreference = 'Stop'

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this in an elevated PowerShell (raw disk reads need admin).'
}

$disk = Get-Disk -Number $DiskNumber
if ($disk.IsSystem -or $disk.IsBoot) { throw "Disk $DiskNumber is a system/boot disk: refusing." }
if ($disk.BusType -notin @('SD', 'USB', 'MMC')) {
  throw "Disk $DiskNumber is on bus '$($disk.BusType)' ($($disk.FriendlyName)): expected an SD/USB card reader."
}
Write-Host "Disk $DiskNumber : $($disk.FriendlyName), $([math]::Round($disk.Size / 1GB, 2)) GB, bus $($disk.BusType)"

$total = if ($MegaBytes -gt 0) { [int64]$MegaBytes * 1MB } else { [int64]$disk.Size }
$total = [math]::Min($total, [int64]$disk.Size)
$chunk = 4MB   # a multiple of the sector size, as raw reads require

$src = [IO.File]::Open("\\.\PhysicalDrive$DiskNumber", 'Open', 'Read', 'ReadWrite')
$dst = [IO.File]::Create($OutFile)
try {
  $buf = New-Object byte[] $chunk
  $done = [int64]0
  while ($done -lt $total) {
    $want = [int][math]::Min($chunk, $total - $done)
    $n = $src.Read($buf, 0, $want)
    if ($n -le 0) { break }
    $dst.Write($buf, 0, $n)
    $done += $n
    if (($done % 256MB) -eq 0) { Write-Host ("  {0} MB" -f ($done / 1MB)) }
  }
} finally {
  $dst.Dispose(); $src.Dispose()
}
Write-Host ("Wrote {0} MB to {1}" -f [math]::Round($done / 1MB), $OutFile)
Write-Host 'In WSL (as root):  bash tools/rpi-venus/inspect-image.sh /mnt/c/<path to the copy>'
