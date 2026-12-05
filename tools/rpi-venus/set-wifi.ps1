<#
.SYNOPSIS
  Connect a Venus OS device to a WPA/WPA2 Wi-Fi network over SSH, persistently.
.DESCRIPTION
  You type the Wi-Fi password at a hidden prompt. It goes over SSH stdin straight into a connman
  provisioning file /data/var/lib/connman/<name>.config (mode 600, on /data so it survives firmware
  updates). connman then connects by itself and reconnects after every reboot.
  Do not also run `connmanctl connect`: it races with the provisioning file and fails with
  "Method Connect ... doesn't exist" although the connection works.
  Needs key login (install-ssh-key.ps1).
.EXAMPLE
  .\set-wifi.ps1 -VenusHost 192.168.0.180 -Ssid DIR-X1530-BE98
.NOTES
  While the Ethernet cable is plugged in on the same subnet, the Wi-Fi address usually does not
  answer from the LAN (replies leave via eth0). Test the Wi-Fi address after unplugging the cable.
#>
param(
  [Parameter(Mandatory)][string]$VenusHost,
  [Parameter(Mandatory)][string]$Ssid,
  [string]$KeyPath = (Join-Path $HOME '.ssh\id_ed25519_rpi_venus')
)
$ErrorActionPreference = 'Stop'
if ($Ssid -match "['`r`n]") { throw 'SSIDs with quotes or line breaks are not supported by this script.' }

$ssh = @('-i', $KeyPath, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', "root@$VenusHost")
$name = ($Ssid.ToLowerInvariant() -replace '[^a-z0-9]+', '_').Trim('_')
$file = "/data/var/lib/connman/$name.config"

$sec = Read-Host -AsSecureString "Wi-Fi password for $Ssid"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToGlobalAllocUnicode($sec)
try {
  $cfg = "[service_$name]`nType = wifi`nName = $Ssid`nPassphrase = " +
    [Runtime.InteropServices.Marshal]::PtrToStringUni($bstr) + "`n"
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeGlobalAllocUnicode($bstr)
}
$cfg | ssh @ssh "umask 077; tr -d '\r' > $file && echo CONFIG-SAVED $file"
$cfg = $null
if ($LASTEXITCODE -ne 0) { throw 'Writing the connman config failed.' }

Write-Host 'Waiting for connman to connect (up to 40 s)...' -ForegroundColor Cyan
$remote = @"
connmanctl enable wifi >/dev/null 2>&1
connmanctl scan wifi >/dev/null 2>&1
i=0
while [ `$i -lt 20 ]; do
  line=`$(connmanctl services | grep -F ' $Ssid ' | head -n1)
  flags=`$(printf '%s' "`$line" | cut -c1-4)   # e.g. "*AR " = favorite, autoconnect, Ready
  case "`$flags" in *R*|*O*) break ;; esac
  sleep 2; i=`$((i + 1))
done
echo "service: `${line:-not found}"
ip -4 addr show wlan0 | grep inet || echo 'wlan0 has no IPv4 address yet'
"@
($remote -replace "`r", '') | ssh @ssh 'sh -s'
