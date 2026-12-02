function oldestOffloadMonth(months, currentMonth) {
    const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
    if (!monthPattern.test(currentMonth)) {
        throw new Error('Invalid current month');
    }
    return months.filter(month => monthPattern.test(month) && month < currentMonth).sort()[0] || null;
}

function offloadConfirmationError(receipt, confirmation, now) {
    if (!receipt || receipt.consumed || receipt.mailOk !== true || receipt.rsyncOk !== true) {
        return 'No unused confirmation with both delivery receipts.';
    }
    if (!Number.isFinite(receipt.expiresAt) || now >= receipt.expiresAt) {
        return 'The confirmation has expired.';
    }
    if (!confirmation || !/^[a-f0-9]{64}$/.test(receipt.token) || !/^[a-f0-9]{64}$/.test(receipt.sha256)
        || confirmation.token !== receipt.token || confirmation.month !== receipt.month
        || confirmation.sha256 !== receipt.sha256) {
        return 'The confirmation does not match the delivered archive.';
    }
    return null;
}

function offloadRsyncCommand(host, archive) {
    if (typeof host !== 'string' || !/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) {
        throw new Error('Invalid offload host; use a DNS name or IPv4 address');
    }
    const ssh = 'ssh -i /data/home/root/.ssh/id_ed25519_gxbackup -o IdentitiesOnly=yes'
        + ' -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes';
    return ['rsync', '-a', '-e', shellQuote(ssh), '--', shellQuote(archive), shellQuote('user1@' + host + ':./')].join(' ');
}

function offloadFileMonth(relativePath) {
    const monthly = /^energy-(\d{4}-(?:0[1-9]|1[0-2]))\.csv$/.exec(relativePath);
    if (monthly) return monthly[1];
    const date = '(\\d{4}-(?:0[1-9]|1[0-2]))-(0[1-9]|[12]\\d|3[01])';
    const daily = new RegExp(
        '^(?:(?:energy|grid-control|heatpump)-' + date + '\\.log'
        + '|(?:automations|temperatures|sensor-events)/' + date + '\\.jsonl'
        + '|air/' + date + '\\.csv'
        + '|heatpump/' + date + '/(?:[01]\\d|2[0-3])\\.csv(?:\\.gz)?)$'
    ).exec(relativePath);
    return daily ? daily[1] || daily[3] || daily[5] || daily[7] : null;
}

function offloadManifestMatches(delivered, current) {
    return delivered.length > 0 && delivered.length === current.length
        && delivered.every((entry, index) => {
            const candidate = current[index];
            return entry.path === candidate.path && entry.bytes === candidate.bytes
                && entry.sha256 === candidate.sha256;
        });
}

function runMonthOffload(config, execFileSync = require('node:child_process').execFileSync) {
    const fs = require('node:fs');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const spool = path.join(config.backupDir, '.month-offload');
    const receiptPath = path.join(spool, 'pending.json');
    const output = (key, value) => console.log('@@' + key + ' ' + value);
    const audit = (step, month, bytes, sha256) => {
        const line = [new Date().toISOString(), step, month, bytes, sha256].join(' ');
        fs.appendFileSync(path.join(spool, 'audit.log'), line + '\n', { mode: 0o600 });
        output('LOG', line);
    };
    const deadline = Date.now() + 530000;
    const remaining = () => {
        const seconds = Math.floor((deadline - Date.now()) / 1000);
        if (seconds < 1) throw new Error('Offload timed out after 530 s');
        return seconds;
    };
    const run = (command, args) => {
        const seconds = Math.min(180, remaining());
        try {
            return execFileSync('sh', ['-c',
                'LEFT=$1; shift\n' + backupTimeoutLines().join('\n'),
                'offload', String(seconds), command, ...args
            ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (error) {
            if (error.status === 124) throw new Error(`${command} timed out after ${seconds} s`);
            throw error;
        }
    };
    const hash = file => {
        const digest = crypto.createHash('sha256');
        const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        try {
            const buffer = Buffer.allocUnsafe(64 * 1024);
            let count;
            while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
                remaining();
                digest.update(buffer.subarray(0, count));
            }
            return digest.digest('hex');
        } finally {
            fs.closeSync(descriptor);
        }
    };
    const inventory = () => {
        const names = [];
        function visit(relative, depth) {
            for (const entry of fs.readdirSync(path.join(config.logs, relative), { withFileTypes: true })) {
                const name = relative ? relative + '/' + entry.name : entry.name;
                if (entry.isFile() && offloadFileMonth(name)) names.push(name);
                if (entry.isDirectory() && depth > 0 && (
                    (!relative && /^(heatpump|automations|temperatures|sensor-events|air)$/.test(name))
                    || (relative === 'heatpump' && /^heatpump\/\d{4}-\d{2}-\d{2}$/.test(name))
                )) visit(name, depth - 1);
            }
        }
        visit('', 2);
        return names.sort();
    };
    const manifest = (names, month) => names.filter(name => offloadFileMonth(name) === month).map(name => {
        const file = path.join(config.logs, name);
        const stat = fs.lstatSync(file);
        if (!stat.isFile()) throw new Error('Month contents changed');
        return { path: name, bytes: stat.size, sha256: hash(file) };
    });
    const mail = (subject, text, archive, scratch) => {
        const file = path.join(scratch, 'mail.json');
        fs.writeFileSync(file, JSON.stringify({ subject, text }), { mode: 0o600 });
        const args = [config.mailTool, '--file', file];
        if (archive) args.push('--attach', archive);
        if (JSON.parse(run(process.execPath, args)).ok !== true) throw new Error('Mail service did not accept the message');
    };
    let scratch;
    let lock;
    let step = 'setup';
    try {
        fs.mkdirSync(spool, { recursive: true, mode: 0o700 });
        lock = fs.openSync(path.join(spool, 'active'), 'wx', 0o600);
        if (config.confirmation) {
            step = 'confirm';
            const receipt = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, 'utf8')) : null;
            const error = offloadConfirmationError(receipt, config.confirmation, Date.now());
            if (error) throw new Error(error);
            const current = manifest(inventory(), receipt.month);
            if (!offloadManifestMatches(receipt.files, current)) throw new Error('Month contents changed; repack before deleting');
            fs.unlinkSync(receiptPath);
            audit('confirm', receipt.month, receipt.bytes, receipt.sha256);
            step = 'delete';
            for (const entry of current) fs.unlinkSync(path.join(config.logs, entry.path));
            const recorderDirs = new Set(current.filter(entry => entry.path.startsWith('heatpump/'))
                .map(entry => path.dirname(entry.path)));
            for (const directory of recorderDirs) {
                try {
                    fs.rmdirSync(path.join(config.logs, directory));
                } catch (error) {
                    if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
                }
            }
            audit('delete', receipt.month, receipt.bytes, receipt.sha256);
            output('OFFLOAD', 'Deleted delivered month ' + receipt.month + '.');
            return;
        }
        step = 'pack';
        const paths = inventory();
        const month = oldestOffloadMonth(paths.map(offloadFileMonth), config.currentMonth);
        if (!month) throw new Error('No closed month with matching data');
        offloadRsyncCommand(config.host, 'placeholder');
        const confirmationUrl = new URL(config.confirmUrl);
        if (!['http:', 'https:'].includes(confirmationUrl.protocol) || confirmationUrl.username || confirmationUrl.password) {
            throw new Error('Invalid confirmation page URL');
        }
        const files = manifest(paths, month);
        scratch = fs.mkdtempSync(path.join(spool, 'pack-'));
        const snapshot = path.join(scratch, 'snapshot');
        for (const entry of files) {
            const copy = path.join(snapshot, entry.path);
            fs.mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 });
            fs.copyFileSync(path.join(config.logs, entry.path), copy);
            if (hash(copy) !== entry.sha256) throw new Error('Month contents changed during snapshot');
        }
        const packed = path.join(scratch, 'archive.tar.gz');
        const list = path.join(scratch, 'files.txt');
        fs.writeFileSync(list, files.map(entry => entry.path).join('\n') + '\n', { mode: 0o600 });
        run('tar', ['-czf', packed, '-C', snapshot, '-T', list]);
        run('tar', ['-tzf', packed]);
        if (!offloadManifestMatches(files, manifest(inventory(), month))) throw new Error('Month contents changed during packing');
        const bytes = fs.statSync(packed).size;
        const sha256 = hash(packed);
        const archive = path.join(scratch, 'gx-month-' + month + '-' + sha256 + '.tar.gz');
        fs.renameSync(packed, archive);
        audit('pack', month, bytes, sha256);
        if (bytes > config.mailMaxBytes) throw new Error('Complete archive exceeds the mail attachment limit; no files were removed');
        step = 'mail';
        mail('GX data archive ' + month, 'SHA-256: ' + sha256, archive, scratch);
        audit('mail', month, bytes, sha256);
        step = 'rsync';
        run('sh', ['-c', offloadRsyncCommand(config.host, archive)]);
        audit('rsync', month, bytes, sha256);
        step = 'confirmation mail';
        const token = crypto.randomBytes(32).toString('hex');
        const receipt = { month, sha256, bytes, token, files, mailOk: true, rsyncOk: true, expiresAt: Date.now() + 7 * 86400000 };
        confirmationUrl.hash += (confirmationUrl.hash.includes('?') ? '&' : '?') + 'offload=' + [month, sha256, token].join('.');
        const staged = path.join(scratch, 'pending.json');
        fs.writeFileSync(staged, JSON.stringify(receipt), { mode: 0o600 });
        mail('Confirm GX month removal: ' + month, 'Open the backup page and explicitly confirm deletion within seven days:\n' + confirmationUrl, null, scratch);
        fs.renameSync(staged, receiptPath);
        audit('confirmation mail', month, bytes, sha256);
        output('OFFLOAD', 'Delivered ' + month + '; confirmation mailed.');
    } catch (error) {
        const message = error.status !== undefined ? 'command exited ' + error.status : error.message;
        if (lock !== undefined) audit(step + ' failed: ' + message.replace(/[\r\n]/g, ' '), '-', 0, '-');
        output('ERROR', step + ': ' + message.replace(/[\r\n]/g, ' '));
    } finally {
        if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
        if (lock !== undefined) {
            fs.closeSync(lock);
            fs.unlinkSync(path.join(spool, 'active'));
        }
    }
}

function buildOffloadScript(config) {
    const helpers = [shellQuote, backupTimeoutFallback, backupTimeoutLines, oldestOffloadMonth, offloadConfirmationError, offloadRsyncCommand,
        offloadFileMonth, offloadManifestMatches].map(fn => fn.toString()).join('\n');
    return 'exec node -e ' + shellQuote(helpers + '\n(' + runMonthOffload.toString() + ')(JSON.parse(process.argv[1]));')
        + ' ' + shellQuote(JSON.stringify(config));
}
