function offloadDestination(host) {
    if (typeof host !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) {
        throw new Error('Invalid offload host; use a DNS name or IPv4 address');
    }
    return 'user1@' + host + ':./';
}

function offloadRunner(deadline, execFileSync) {
    return (command, args, options) => {
        const seconds = Math.min(180, Math.floor((deadline - Date.now()) / 1000));
        if (seconds < 1) throw new Error('Offload deadline reached');
        try {
            return execFileSync('sh', ['-c', 'LEFT=$1; shift\n' + backupTimeoutLines().join('\n'),
                'offload', String(seconds), command, ...args
            ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
        } catch (error) {
            if (error.status === 124) throw new Error(`${command} timed out after ${seconds} s`);
            throw error;
        }
    };
}

function sendOffloadParts(config, file, run, progress = () => {}) {
    const fs = require('node:fs');
    const path = require('node:path');
    const destination = offloadDestination(config.host);
    const ssh = 'ssh -i /data/home/root/.ssh/id_ed25519_gxbackup -o IdentitiesOnly=yes'
        + ' -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o StrictHostKeyChecking=yes';
    const name = path.basename(file);
    if (!/^[A-Za-z0-9._-]+\.tar\.gz$/.test(name)) throw new Error('Invalid archive name');
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error('Backup is not a regular file');
    const hash = (target, options) => {
        const digest = run('sha256sum', ['--', target], options).slice(0, 64);
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid SHA-256 output');
        return digest;
    };
    const digest = hash(file);
    const size = 1048576;
    const count = Math.ceil(stat.size / size);
    const root = path.join(config.backupDir, '.offload-parts');
    const directory = 'parts-' + name + '.' + digest;
    const stage = path.join(root, directory);
    const sentFile = path.join(stage, '.sent');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const expired = Date.now() - 7 * 86400000;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^parts-[A-Za-z0-9._-]+\.tar\.gz\.[a-f0-9]{64}$/.test(entry.name)) continue;
        const candidate = path.join(root, entry.name);
        if (candidate !== stage && fs.statSync(candidate).mtimeMs < expired) {
            fs.rmSync(candidate, { recursive: true });
        }
    }
    fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
    let needed = 16 * size + count * 4096;
    for (let i = 0; i < count; i++) {
        const part = path.join(stage, 'part.' + String(i).padStart(3, '0'));
        if (!fs.existsSync(part)) needed += Math.min(size, stat.size - i * size);
    }
    const disk = fs.statfsSync(root);
    if (disk.bavail * disk.bsize < needed) throw new Error('Insufficient free space to stage backup parts (including 16 MiB reserve)');
    const sent = new Set(fs.existsSync(sentFile) ? fs.readFileSync(sentFile, 'utf8').trim().split('\n') : []);
    const sums = [];
    const upload = (entry, label) => {
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                run('rsync', ['-aR', '--ignore-times', '--timeout=60', '-e', ssh, '--',
                    './' + directory + '/' + entry, destination], { cwd: root });
                return;
            } catch (error) {
                if (attempt === 3) throw new Error(`${label}: ${error.status === undefined ? error.message : 'rsync exited ' + error.status}`);
                try {
                    run('sleep', ['2']);
                } catch (delayError) {
                    throw new Error(`${label}: ${delayError.message}`);
                }
            }
        }
    };
    // Prepare everything before uploading; a killed dd must never leave a reusable part.
    for (let i = 0; i < count; i++) {
        const part = 'part.' + String(i).padStart(3, '0');
        const local = path.join(stage, part);
        if (!fs.existsSync(local)) {
            run('dd', ['if=' + file, 'of=' + local + '.tmp', 'bs=' + size, 'skip=' + i, 'count=1']);
            fs.renameSync(local + '.tmp', local);
        }
        if (fs.statSync(local).size !== Math.min(size, stat.size - i * size)) {
            throw new Error('Unexpected size for ' + part);
        }
        sums.push(hash(part, { cwd: stage }) + '  ' + part);
    }
    const after = fs.lstatSync(file);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || after.ino !== stat.ino) {
        // The digest-keyed staging may contain bytes from the changed source; do not reuse it.
        fs.rmSync(stage, { recursive: true, force: true });
        throw new Error('Backup changed during staging');
    }
    fs.writeFileSync(path.join(stage, 'SHA256SUMS'), sums.length ? sums.join('\n') + '\n' : '');
    fs.writeFileSync(path.join(stage, 'MANIFEST'), [name, stat.size, digest, count, size].join('\n') + '\n');
    fs.utimesSync(stage, new Date(), new Date());
    for (let i = 0; i < count; i++) {
        const part = 'part.' + String(i).padStart(3, '0');
        const label = 'part ' + (i + 1) + ' / ' + count;
        progress(label);
        if (sent.has(part)) continue;
        upload(part, label);
        fs.appendFileSync(sentFile, part + '\n', { mode: 0o600 });
    }
    upload('SHA256SUMS', 'SHA256SUMS');
    upload('MANIFEST', 'MANIFEST');
    fs.rmSync(stage, { recursive: true, force: true });
}

function runFullOffload(config, execFileSync = require('node:child_process').execFileSync) {
    const fs = require('node:fs');
    const path = require('node:path');
    const progress = path.join(config.backupDir, '.offload-progress');
    try {
        sendOffloadParts(config, path.join(config.backupDir, config.name),
            offloadRunner(Date.now() + 530000, execFileSync),
            text => {
                fs.writeFileSync(progress + '.tmp', `@@PROGRESS ${config.id} ${text}\n`, { mode: 0o600 });
                fs.renameSync(progress + '.tmp', progress);
            });
        console.log('@@OFFLOAD Uploaded ' + config.name + '; verify the joined archive on Omarchy.');
    } catch (error) {
        console.log('@@ERROR ' + (error.status === undefined ? error.message : 'command exited ' + error.status).replace(/[\r\n]/g, ' '));
    }
}

function buildTransferScript(entry, helpers, config) {
    const source = [shellQuote, backupTimeoutFallback, backupTimeoutLines, offloadDestination, offloadRunner,
        sendOffloadParts, ...helpers].map(fn => fn.toString()).join('\n');
    return 'exec node -e ' + shellQuote(source + '\n(' + entry.toString() + ')(JSON.parse(process.argv[1]));')
        + ' ' + shellQuote(JSON.stringify(config));
}
