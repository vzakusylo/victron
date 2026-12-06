const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const script = path.join(__dirname, '..', 'scripts', 'gx-palette-upgrade.ps1');
const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major']);
const skip = pwsh.error?.code === 'ENOENT' ? 'PowerShell 7 not installed' : false;

function run(mode = '', { failLan = false, remoteExit = 0 } = {}) {
    return spawnSync('pwsh', ['-NoProfile', '-Command', `
function ssh {
    $target = $args[-2]
    "Probe: $target"
    $source = $input -join "\`n"
    if ($args[-1] -notlike '*| sh -s' -or $source -notmatch 'Image palette' -or
        $source -notmatch 'UserDir palette' -or $source -match 'npm install|svc -t|tar -') { throw 'Unexpected SSH command' }
    if (${failLan ? '$true' : '$false'} -and $target -eq 'root@lan.invalid') {
        $global:LASTEXITCODE = 255
        return
    }
    'Image palette: 1.6.31'
    'UserDir palette: not installed'
    $global:LASTEXITCODE = ${remoteExit}
}
& '${script.replaceAll("'", "''")}' -GxHost lan.invalid -TailscaleHost root@tail.invalid ${mode}
`], { encoding: 'utf8', timeout: 15_000 });
}

test('palette diagnostic defaults to dry-run and uses Tailscale only on SSH transport failure', { skip }, () => {
    const result = run('', { failLan: true });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Probe: root@lan\.invalid[\s\S]+Probe: root@tail\.invalid/);
    assert.match(result.stdout, /Image palette: 1\.6\.31/);
    assert.match(result.stdout, /Requested palette: 1\.6\.65/);
    assert.match(result.stdout, /Dry run: no package install/);

    const probeError = run('-DryRun', { remoteExit: 1 });
    assert.notEqual(probeError.status, 0);
    assert.doesNotMatch(probeError.stdout, /tail\.invalid|Dry run:/);
});

test('palette override and rollback are refused even with Force', { skip }, () => {
    for (const mode of ['-Apply -Force', '-Rollback -Force']) {
        const result = run(mode);
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Refusing palette changes or restart/);
        assert.match(result.stdout, /Use a Venus OS Large firmware release/);
    }
});
