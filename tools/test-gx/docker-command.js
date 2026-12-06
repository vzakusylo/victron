'use strict';

const { spawnSync } = require('node:child_process');

class DockerUnavailableError extends Error {}

function isDockerUnavailable(error) {
    return error instanceof DockerUnavailableError ||
        (error instanceof AggregateError && error.errors.some(isDockerUnavailable));
}

function spawnDocker(args, { timeout = 20_000, ...options } = {}) {
    return spawnSync('docker', args, {
        encoding: 'utf8', ...options, windowsHide: true, timeout, killSignal: 'SIGKILL'
    });
}

function runDocker(args, options = {}) {
    const result = spawnDocker(args, options);
    if (result.error?.code === 'ETIMEDOUT' || result.error?.code === 'ENOENT' ||
        (args[0] === 'info' && result.status !== 0)) {
        const detail = result.error?.code === 'ETIMEDOUT' ? `timed out after ${(options.timeout ?? 20_000) / 1000}s` :
            (result.error?.message || result.stderr?.trim() || `exit ${result.status}`);
        throw new DockerUnavailableError(`Docker is not running / not responding (docker ${args.slice(0, 2).join(' ')}: ${detail}).`);
    }
    if (result.error || result.status !== 0) {
        throw new Error(`Docker ${args.slice(0, 2).join(' ')} failed: ${
            result.error?.message || result.stderr?.trim() || result.stdout?.trim() || `exit ${result.status ?? result.signal}`}`);
    }
    return result.stdout;
}

if (require.main === module) {
    const [seconds, ...args] = process.argv.slice(2);
    try {
        if (!/^[1-9]\d*$/.test(seconds) || !args.length) throw new Error('Usage: docker-command.js <timeout-seconds> <docker arguments>');
        const capture = args[0] === 'image' || args[0] === 'info';
        const output = runDocker(args, { timeout: Number(seconds) * 1000, stdio: capture ? 'pipe' : 'inherit' });
        if (capture) process.stdout.write(output);
    } catch (error) {
        console.error(error.message);
        process.exitCode = error instanceof DockerUnavailableError ? 2 : 1;
    }
}

module.exports = { isDockerUnavailable, runDocker, spawnDocker };
