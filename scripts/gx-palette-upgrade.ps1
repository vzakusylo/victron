# Owner-run, read-only diagnostic for the Venus OS Large bundled Victron palette.
[CmdletBinding(DefaultParameterSetName = 'DryRun')]
param(
    [string]$GxHost = $env:GX_SSH_HOST,
    [string]$TailscaleHost = $env:GX_TAILSCALE_SSH_HOST,
    [string]$SshKey = (Join-Path $HOME '.ssh\id_ed25519_cerbo'),
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version = '1.6.65',
    [Parameter(ParameterSetName = 'DryRun')][switch]$DryRun,
    [Parameter(ParameterSetName = 'Apply', Mandatory)][switch]$Apply,
    [Parameter(ParameterSetName = 'Rollback', Mandatory)][switch]$Rollback,
    [Parameter(ParameterSetName = 'Apply')][Parameter(ParameterSetName = 'Rollback')][switch]$Force
)

$ErrorActionPreference = 'Stop'
$hosts = @($GxHost, $TailscaleHost) | Where-Object { $_ } | ForEach-Object {
    if ($_ -like '*@*') { $_ } else { "root@$_" }
} | Select-Object -Unique
if (-not $hosts) { throw 'Set -GxHost or GX_SSH_HOST, or provide -TailscaleHost.' }
foreach ($target in $hosts) {
    if ($target -notmatch '^(?:[a-zA-Z0-9_][a-zA-Z0-9_-]*@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$') {
        throw 'GX SSH targets must be hostnames or IPv4 addresses, optionally prefixed by user@.'
    }
}
if ([version]$Version -lt [version]'1.6.65') { throw 'Target version must be at least 1.6.65.' }

$probe = @'
set -eu
version_file() {
    if [ -e "$2" ]; then
        node -e 'const v = require(process.argv[1]).version;
            if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(v)) process.exit(1);
            console.log(process.argv[2] + ": " + v);' "$2" "$1"
    else
        printf '%s: not installed\n' "$1"
    fi
}
printf 'Venus OS: '
head -n 1 /opt/victronenergy/version
printf 'Node.js: '
node --version
printf 'npm: '
npm --version
version_file 'Node-RED' /usr/lib/node_modules/node-red/package.json
module=@victronenergy/node-red-contrib-victron/package.json
version_file 'Image palette' "/usr/lib/node_modules/$module"
version_file 'UserDir palette' "/data/home/nodered/.node-red/node_modules/$module"
'@

foreach ($target in $hosts) {
    $probe | & ssh -i $SshKey -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 $target "tr -d '\r' | sh -s"
    $code = $LASTEXITCODE
    if ($code -ne 255) { break }
}
if ($code -ne 0) { throw "GX palette inventory failed (SSH exit $code)." }

Write-Output "Requested palette: $Version"
Write-Output 'Use a Venus OS Large firmware release with the required bundled palette. The Venus launcher removes the userDir Victron scope on startup.'
if ($Apply -or $Rollback) {
    throw 'Refusing palette changes or restart: Venus OS Large does not support this userDir override. -Force does not bypass this restriction.'
}
Write-Output 'Dry run: no package install, backup, rollback, log write or restart performed.'
