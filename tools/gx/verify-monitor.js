'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { captureGX, quickReport, nodeLogPatterns, filesOf, featureRegistry } = require('./verify-24h');
const { makeLedger, missingQuickIntervals } = require('./verify-ledger');
const { latestApply } = require('./verify-deploy-run');
const { buildDigest, readInputs } = require('./monitor-24h');
const { advanceLogCheckpoint, breakLogCheckpoint } = require('./log-checkpoint');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const checkout = path.resolve(__dirname, '..', '..');
function privatePath(filename) {
    if (typeof filename !== 'string' || !path.isAbsolute(filename)) throw new Error('Expected an absolute private path');
    const relative = path.relative(checkout, path.resolve(filename));
    if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
        throw new Error('Private configuration and evidence must be outside the checkout');
    }
    return filename;
}

function read(filename, optional = false) {
    try { return JSON.parse(fs.readFileSync(filename, 'utf8')); }
    catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
}

function write(filename, data) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const tmp = `${filename}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    try { fs.renameSync(tmp, filename); }
    finally { fs.rmSync(tmp, { force: true }); }
}

function quickHistory(dir, start, end) {
    return fs.readdirSync(dir).filter(name => /^\d{13}\.json$/.test(name))
        .map(name => ({ name, time: Number(name.slice(0, -5)) }))
        .filter(row => row.time >= start && row.time <= end)
        .sort((a, b) => a.time - b.time).map(({ name, time }) => {
            try {
                const row = read(path.join(dir, name));
                if (row?.at === time && Array.isArray(row.checks)) {
                    const transport = row.error?.phase === 'read-only GX capture';
                    row.checks = row.checks.map(check => check?.level === 'FAIL' &&
                        transport && check.id === 'monitor' && check.detail === 'read-only GX capture failed' ?
                        { ...check, level: 'WARN' } : check);
                    if (transport) row.status = row.checks.some(check => check?.level === 'FAIL') ? 'FAIL' : 'INCONCLUSIVE';
                    if (row.checks.every(check =>
                        typeof check?.id === 'string' && ['PASS', 'WARN', 'FAIL', 'INFO'].includes(check.level))) return row;
                    return { at: time, checks: [{ id: 'revision', level: 'WARN', detail: 'Malformed quick report' },
                        ...row.checks.filter(check => typeof check?.id === 'string' && check.level === 'FAIL')] };
                }
            } catch { /* Treat the unreadable report as missing revision evidence. */ }
            return { at: time, checks: [{ id: 'revision', level: 'WARN', detail: 'Unreadable quick report' }] };
        });
}

function archivedWarnings(quick) {
    const counts = new Map();
    for (const row of quick) for (const check of row.checks) {
        if (check.level !== 'WARN') continue;
        const reason = /^[a-z-]{1,32}$/.test(check.reason || '') ? check.reason : 'warning';
        const key = `${check.id}:${reason}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts].sort(([a], [b]) => a.localeCompare(b));
}

function baselineWindows(config) {
    const windows = Object.create(null);
    const unavailable = Object.create(null);
    for (const [id, name] of Object.entries(config.baselineReports || {})) {
        try {
            const ledger = read(privatePath(name));
            const row = id === 'PERF-GRIDLIVE-ENCODE' ? ledger?.gridLiveEncode : ledger?.flagRows?.find(row => row.id === id);
            if (!row?.window || typeof row.window !== 'object') {
                unavailable[id] = 'Baseline report has no observation window';
                continue;
            }
            windows[id] = { ...row.window, applied: ledger.applied, deployment: ledger.deploy, evidence: { report: name } };
        } catch (error) {
            unavailable[id] = `Baseline unavailable (${error.code || error.name})`;
        }
    }
    return { windows, unavailable };
}

function summary(report, ledger) {
    return [
        `GX verification: ${report.status} (exit ${report.exitCode})`,
        `Health: ${report.health.status}`,
        ...(report.acceptance ? [`Acceptance: ${report.acceptance.status}`] : []),
        ...(report.error && report.health.status !== 'FAIL' ? [`WARN verifier: ${report.error.phase} failed`] : []),
        ...(report.deploy?.url ? [report.deploy.url] : []),
        ...report.checks.map(({ level, id, detail, reason }) =>
            `${level} ${id}${reason ? ` [${reason}]` : ''}: ${detail}`),
        ...(ledger ? ['', `Setpoint warnings: ${Object.entries(ledger.setpointWarningsByReason)
            .map(([reason, count]) => `${reason}=${count}`).join(', ') || 'none'}`,
        ...[...ledger.flagRows, ledger.gridLiveEncode].map(row =>
            `${row.id}: ${row.checks.status}${row.cohort ? ` (${row.cohort})` : ''}${row.reason ? ` — ${row.reason}` : ''}`),
        `Setpoint superseded: ${ledger.supersededFeedbackCount}`] : [])
    ].join('\n') + '\n';
}

function sendMail(filename, message, run) {
    const result = run(process.execPath, [path.join(checkout, 'tools', 'send-mail.js')], {
        input: JSON.stringify(message), encoding: 'utf8', timeout: 30000,
        stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, MAIL_CFG: privatePath(filename) }
    });
    if (JSON.parse(result).ok !== true) throw new Error('Digest SMTP helper reported failure');
}

function monitor(mode, config, run = execFileSync, now) {
    if (!['quick', 'daily'].includes(mode)) throw new Error('Expected quick or daily mode');
    if (config.enabled !== true) return { text: 'GX verification disabled\n', code: 0 };
    nodeLogPatterns(config.nodeLogIgnore);
    const dir = privatePath(config.stateDir);
    const reportFile = path.join(dir, `${mode}.json`);
    const lastApply = path.join(dir, 'applied-run.json');
    const logCheckpointFile = path.join(dir, 'node-red-log-checkpoint.json');
    const quickDir = path.join(dir, 'quick');
    let report;
    let ledger;
    let digest = '';
    let deploy;
    let phase = 'GitHub apply poll';
    try {
        let pollError;
        try {
            deploy = latestApply(config.repo, read(lastApply, true), run);
            if (deploy) write(lastApply, deploy);
        } catch (error) {
            deploy = null;
            pollError = { phase, type: error.code || error.name };
        }
        phase = 'read-only GX capture';
        const capture = captureGX(config.sshHost, mode === 'daily', run);
        if (!Number.isSafeInteger(capture.at) || Math.abs(capture.at - (now ?? Date.now())) > 180000) throw new Error('GX clock diverges');
        phase = 'log continuity checkpoint';
        let priorCheckpoint = null;
        let checkpointPresent = false;
        let invalidCheckpoint;
        try {
            priorCheckpoint = read(logCheckpointFile);
            checkpointPresent = true;
        }
        catch (error) {
            if (error.code !== 'ENOENT') invalidCheckpoint = 'checkpoint-corrupt';
            else if (fs.existsSync(quickDir) && fs.readdirSync(quickDir).some(name => /^\d{13}\.json$/.test(name))) {
                invalidCheckpoint = 'checkpoint-missing';
            }
        }
        if (fs.existsSync(quickDir)) {
            const previousQuick = fs.readdirSync(quickDir).filter(name => /^\d{13}\.json$/.test(name) &&
                Number(name.slice(0, -5)) < capture.at).sort().at(-1);
            if (previousQuick) {
                try {
                    if (read(path.join(quickDir, previousQuick)).error?.phase === 'read-only GX capture') {
                        invalidCheckpoint = invalidCheckpoint ?? 'capture-failed';
                    }
                } catch (quickError) {
                    if (quickError.code !== 'ENOENT' && !(quickError instanceof SyntaxError)) {
                        invalidCheckpoint = invalidCheckpoint ?? 'checkpoint-corrupt';
                    }
                }
            }
        }
        const label = capture.runtime?.identity?.label || '';
        const applied = { sha: capture.runtime?.identity?.sha ?? null,
            d: /^d#\d+/.exec(label)?.[0] ?? null, i: /\[(i#\d+)\]/.exec(label)?.[1] ?? null };
        const logResult = deploy ? advanceLogCheckpoint(capture, deploy, applied, priorCheckpoint,
            { invalidCheckpoint, checkpointPresent, ignorePatterns: nodeLogPatterns(config.nodeLogIgnore) }) :
            { checkpoint: breakLogCheckpoint(priorCheckpoint, 'revision-change', undefined, checkpointPresent), complete: false,
                reasons: ['revision-change'], records: [], counts: { errors: 0, warnings: 0, ignored: 0, known: 0 } };
        if (logResult.checkpoint) write(logCheckpointFile, logResult.checkpoint);
        const logProof = { complete: logResult.complete, reasons: logResult.reasons,
            records: logResult.records, counts: logResult.checkpoint?.counts ?? logResult.counts };
        phase = 'quick verification';
        report = quickReport(capture, deploy, { nodeLogIgnore: config.nodeLogIgnore, logProof });
        if (capture.transportRetry === 'GX_DISCONNECTED') report.transportRetry = capture.transportRetry;
        if (pollError) report.error = pollError;
        write(path.join(quickDir, `${capture.at}.json`), report);
        if (mode === 'daily') {
            phase = 'daily archive';
            const files = filesOf(capture);
            const archive = path.join(dir, 'evidence', String(deploy?.id ?? 'apply-unknown'), String(capture.at));
            for (const [name, data] of Object.entries(files)) {
                const filename = path.join(archive, name);
                fs.mkdirSync(path.dirname(filename), { mode: 0o700, recursive: true });
                fs.writeFileSync(filename, data, { mode: 0o600, flag: 'wx' });
            }
            phase = 'daily ledger';
            const end = Math.floor(capture.at / HOUR) * HOUR;
            const baselines = baselineWindows(config);
            const evidence = { apply: deploy?.url ?? null, archive: path.relative(dir, archive), files: Object.keys(files).sort(),
                quick: path.relative(dir, quickDir), missing: capture.unavailable,
                baselinesUnavailable: baselines.unavailable };
            const ledgerFile = path.join(archive, 'ledger.json');
            const quick = quickHistory(quickDir, end - DAY, end);
            const failed = [...new Set(quick.flatMap(row => row.checks.filter(check => check.level === 'FAIL').map(check => check.id)))];
            if (failed.length) report = { ...report, status: 'FAIL', checks: [...report.checks,
                { id: 'archived-health', level: 'FAIL', detail: `Failed checks in the daily window: ${failed.join(', ')}` }] };
            const warnings = archivedWarnings(quick);
            if (warnings.length) report = { ...report, status: report.status === 'FAIL' ? 'FAIL' : 'WARN',
                checks: [...report.checks, { id: 'archived-evidence', level: 'WARN',
                    detail: `Archived diagnostic warnings: ${warnings.map(([reason, count]) => `${reason}=${count}`).join(', ')}` }] };
            const missed = quick.filter(row => row.error?.phase === 'read-only GX capture').length;
            const missingIntervals = missingQuickIntervals(quick, end - DAY, end);
            if (missed || missingIntervals) report = { ...report, status: failed.length || report.status === 'FAIL' ? 'FAIL' : 'WARN',
                checks: [...report.checks,
                    ...(missed ? [{ id: 'archived-capture', level: 'WARN', detail: `${missed} quick captures unavailable` }] : []),
                    ...(missingIntervals ? [{ id: 'archived-intervals', level: 'WARN',
                        detail: `${missingIntervals} quick capture intervals missing` }] : [])] };
            ledger = makeLedger({ files, report, quick, registry: featureRegistry(),
                baselines: baselines.windows, evidence, end });
            write(ledgerFile, ledger);
            write(path.join(dir, 'ledger.json'), ledger);
            phase = 'daily digest';
            if (files['node-red/current'] && files['post-deploy-health.json']) {
                digest = buildDigest(readInputs(archive), end).text;
            } else {
                digest = 'Daily GX digest unavailable: required staged logs are missing.\n';
            }
        }
    } catch (error) {
        // CLI diagnostics stay local. Child stderr can include private connection settings.
        const failure = { phase, type: error.code || error.name };
        const transport = phase === 'read-only GX capture';
        if (transport) {
            let previous;
            let checkpointPresent = fs.existsSync(logCheckpointFile);
            let reason = 'capture-failed';
            try {
                previous = read(logCheckpointFile, true);
            } catch (checkpointError) {
                checkpointPresent = true;
                if (checkpointError.code !== 'ENOENT') reason = 'checkpoint-corrupt';
            }
            const broken = breakLogCheckpoint(previous, reason, deploy, checkpointPresent);
            if (broken) {
                try { write(logCheckpointFile, broken); }
                catch (checkpointError) { failure.checkpoint = checkpointError.code || checkpointError.name; }
            }
        }
        report = report ? { ...report, error: failure } : { at: now ?? Date.now(), deploy, error: failure,
            status: transport ? 'WARN' : 'FAIL',
            checks: [{ id: 'monitor', level: transport ? 'WARN' : 'FAIL', detail: `${phase} failed` }] };
        if (mode === 'quick') {
            write(path.join(quickDir, `${report.at}.json`),
                transport ? { ...report, status: 'INCONCLUSIVE' } : report);
        }
    }
    const results = ledger ? [...ledger.flagRows, ledger.gridLiveEncode] : [];
    const acceptanceStatus = ledger?.feedbackFailures || results.some(row => row.checks.status === 'FAIL') ? 'FAIL' :
        results.length && results.every(row => row.checks.status === 'PASS') ? 'PASS' : 'INCONCLUSIVE';
    const acceptance = mode === 'daily' ? { status: acceptanceStatus,
        checks: results.map(row => ({ id: row.id, status: row.checks.status })) } : null;
    const health = { status: report.status, checks: report.checks };
    const status = health.status === 'FAIL' || acceptance?.status === 'FAIL' ? 'FAIL' :
        health.status === 'WARN' || acceptance?.status === 'INCONCLUSIVE' || report.error ? 'INCONCLUSIVE' : 'PASS';
    const code = { PASS: 0, FAIL: 1, INCONCLUSIVE: 2 }[status];
    report = { ...report, health, acceptance, status, exitCode: code };
    write(reportFile, report);
    const message = summary(report, ledger);
    const signature = JSON.stringify({ status, error: report.error?.phase, sha: report.applied?.sha, expected: report.deploy?.sha,
        flags: Object.entries(report.flags ?? {}).map(([id, state]) => [id, state.enabled]),
        checks: report.checks.map(({ id, level }) => [id, level]), ledger: ledger &&
            [...ledger.flagRows, ledger.gridLiveEncode].map(row => [row.id, row.cohort, row.checks.status]) });
    const alertFile = path.join(dir, `${mode}-alert.json`);
    const sent = read(alertFile, true);
    if (config.mailConfig && sent?.signature !== signature) {
        try {
            sendMail(config.mailConfig, { subject: `GX ${mode} verification — ${status}`,
                text: message + (mode === 'daily' ? '\n' + digest : '') }, run);
            write(alertFile, { signature });
        } catch (error) {
            report.notification = { status: 'FAIL', type: error.code || error.name };
            write(reportFile, report);
            return { text: `${message}WARN notification: delivery or recording failed; will retry\n`, report, ledger, code };
        }
    }
    return { text: message, report, ledger, code };
}

if (require.main === module) {
    try {
        const [mode, filename, ...extra] = process.argv.slice(2);
        if (extra.length) throw new Error('Usage: verify-monitor.js quick|daily PRIVATE_CONFIG.json');
        const config = read(privatePath(filename), true);
        const result = monitor(mode, config ?? {});
        process.stdout.write(result.text);
        process.exitCode = result.code;
    } catch (error) {
        console.error(`FAIL verifier: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { monitor, quickHistory, archivedWarnings };
