'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { collect, command, compareLive, liveOptions } = require('./compare-live');

const HOME = '/restore/data/home/nodered';
const IMAGE = 'test-gx-nodered:fixture-synthetic';
const unpack = fs.readFileSync(path.join(__dirname, 'restore-archive.py'), 'utf8');

function backupPath(input, repo = path.resolve(__dirname, '..', '..'), run = command) {
    const file = fs.realpathSync(input);
    const roots = [fs.realpathSync(repo)];
    const commonGit = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repo }).trim();
    roots.push(fs.realpathSync(path.dirname(commonGit)));
    const worktrees = run('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repo }).split('\0');
    for (const entry of worktrees) {
        if (entry.startsWith('worktree ') && fs.existsSync(entry.slice(9))) roots.push(fs.realpathSync(entry.slice(9)));
    }
    if (roots.some(root => {
        const relative = path.relative(root, file);
        return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
    })) throw new Error('Backup must be outside the repository');
    if (!fs.statSync(file).isFile()) throw new Error('Backup must be a regular file');
    return file;
}

const probe = `
require('node:http').get('http://127.0.0.1:1880/flows', { headers: { 'Node-RED-API-Version': 'v2' } }, response => {
    let body = '';
    response.setEncoding('utf8');
    response.on('data', chunk => { body += chunk; });
    response.on('end', () => {
        try {
            const { flows } = JSON.parse(body);
            if (response.statusCode !== 200 || !Array.isArray(flows) || flows.length !== Number(process.argv[1])) process.exitCode = 1;
        } catch { process.exitCode = 1; }
    });
}).on('error', () => { process.exitCode = 1; });
`;

async function restore(file, { run = command, report, wait = () => new Promise(resolve => setTimeout(resolve, 1000)) }) {
    const name = `test-gx-restore-${randomBytes(8).toString('hex')}`;
    const key = randomBytes(32).toString('hex');
    const docker = (args, options) => run('docker', args, options);
    const fd = fs.openSync(file, 'r');
    let started = false;
    try {
        docker(['run', '--detach', '--pull=never', '--name', name, '--network=none', '--log-driver=none',
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=1000:1000',
            '--tmpfs', '/restore:uid=1000,gid=1000,mode=0700', '--tmpfs', '/data:uid=1000,gid=1000,mode=0700',
            '--tmpfs', '/tmp:mode=1777', '--entrypoint', '/bin/sh', IMAGE, '-c', 'exec sleep infinity']);
        started = true;
        docker(['exec', '-i', name, 'python3', '-c', unpack, '/restore'], {
            stdio: [fd, 'pipe', 'pipe'], timeout: 15 * 60 * 1000
        });
        const restored = collect(script => docker(['exec', '-i', name, 'node', '-'], { input: script }), HOME, key);
        // Isolate Node-RED from archived settings, palette metadata and credentials.
        // Load only the restored flow file, with execution stopped.
        docker(['exec', '-d', name, '/bin/sh', '-ec', `
mkdir /restore/runtime
printf '%s\\n' 'module.exports = { uiHost: "127.0.0.1", editorTheme: { palette: { editable: false } } };' > /restore/runtime/settings.js
cp "$1" /restore/runtime/flows.json
cd /restore/runtime
exec node /usr/src/node-red/node_modules/node-red/red.js --safe --settings /restore/runtime/settings.js --userDir /restore/runtime /restore/runtime/flows.json >/dev/null 2>&1
`, 'restore', `${HOME}/.node-red/${restored.flowFile}`]);
        for (let attempt = 0; attempt < 60; attempt++) {
            try {
                docker(['exec', name, 'node', '-e', probe, String(restored.rows['flows/count'])], { timeout: 5000 });
            } catch (error) {
                if (attempt === 59) throw new Error('Restored Node-RED did not serve the expected flows in safe mode', { cause: error });
                await wait();
                continue;
            }
            return await report(restored, key);
        }
    } finally {
        fs.closeSync(fd);
        if (started) docker(['rm', '-f', name]);
    }
}

async function main(args) {
    if (args.length !== 2 || args[0] !== '--backup') {
        throw new Error('Usage: node tools\\test-gx\\restore-backup.js --backup <external archive.tar.gz>');
    }
    const file = backupPath(args[1]);
    const ssh = liveOptions(process.env);
    const interrupt = () => { throw new Error('Restore interrupted'); };
    // Let the readiness loop unwind through cleanup on Ctrl+C.
    let interrupted = false;
    const onSignal = () => { interrupted = true; };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    try {
        const table = await restore(file, {
            wait: async () => {
                await new Promise(resolve => setTimeout(resolve, 1000));
                if (interrupted) interrupt();
            },
            report: (restored, key) => {
                if (interrupted) interrupt();
                return compareLive(restored, key, ssh);
            }
        });
        console.log(table);
    } finally {
        process.off('SIGINT', onSignal);
        process.off('SIGTERM', onSignal);
    }
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

module.exports = { backupPath, restore };
