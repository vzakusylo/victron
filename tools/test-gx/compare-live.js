'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');

// Runs on both GXs. Only comparison metadata and keyed digests leave either GX.
function snapshot(root, key) {
    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');
    const digest = value => crypto.createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
    const result = Object.create(null);
    const user = path.join(root, '.node-red');
    const read = file => fs.readFileSync(file, 'utf8');
    const optional = file => {
        try { return read(file); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
    const settings = read(path.join(user, 'settings.js'));
    const configured = settings.match(/^\s*flowFile:\s*['"]([^'"]+)['"]/m)?.[1];
    const candidates = fs.readdirSync(user).filter(name => /^flows(?:_[\w.-]+)?\.json$/.test(name) && !name.endsWith('_cred.json'));
    const flowFile = configured || (candidates.includes('flows.json') ? 'flows.json' : candidates.length === 1 && candidates[0]);
    if (!flowFile || !/^[\w.-]+\.json$/.test(flowFile)) throw new Error('Cannot identify the GX flow file');
    const flows = JSON.parse(read(path.join(user, flowFile)));
    if (!Array.isArray(flows)) throw new Error('Invalid GX flows');
    result['flows/count'] = flows.length;
    for (const node of flows) {
        result[`node/${node.id}/code`] = digest([node.type, node.func, node.initialize, node.finalize,
            node.format, node.template, node.command]);
        result[`node/${node.id}/configuration`] = digest(node);
        if (node.type === 'tab') result[`flows/${node.id}/version`] = node.label?.match(/d#\d+/)?.[0] ?? 'unversioned';
        if (['ui_tab', 'ui-page'].includes(node.type)) result[`dashboard/${node.id}`] = node.name || '';
    }

    // Never load executable settings from the archive or evaluate them on the live GX.
    for (const [file, text] of [['settings.js', settings], ['settings-user.js', optional(path.join(user, 'settings-user.js'))]]) {
        if (text === undefined) continue;
        result[`settings/${file}/full source (masked)`] = digest(text);
        for (const match of text.matchAll(/^[ \t]*([A-Za-z_$][\w$]*)[ \t]*:[ \t]*([^\r\n]*)/gm)) {
            const label = `settings/${file}/key/${match[1]} (masked)`;
            result[label] = digest([result[label], match[2]]);
        }
    }

    function context(dir, scope = '', ancestors = new Set()) {
        let files;
        try { files = fs.readdirSync(dir, { withFileTypes: true }); }
        catch (error) { if (!scope && error.code === 'ENOENT') return 0; throw error; }
        const canonical = fs.realpathSync(dir);
        if (ancestors.has(canonical)) throw new Error('Cyclic context directory');
        const next = new Set([...ancestors, canonical]);
        let bytes = 0;
        for (const file of files) {
            const full = path.join(dir, file.name);
            const relative = `${scope}/${file.name}`;
            if (file.isDirectory()) bytes += context(full, relative, next);
            else if (file.isFile()) {
                bytes += fs.statSync(full).size;
                if (!file.name.endsWith('.json')) continue;
                const values = JSON.parse(read(full));
                for (const name of Object.keys(values)) result[`context${relative}/${name}`] = true;
                if (typeof values.gridSetpoint === 'number') result[`grid/setpoint${relative}`] = values.gridSetpoint;
                const tariff = values.dashboardControllerTrace?.tariff;
                for (const name of ['season', 'tier', 'tierLimitW', 'monthTier']) {
                    if (tariff?.[name] !== undefined) result[`grid/${name}${relative}`] = digest(tariff[name]);
                }
                for (const season of ['summer', 'winter']) {
                    for (const [name, value] of Object.entries(tariff?.[season] ?? {})) {
                        result[`grid/season plan/${season}/${name}${relative}`] = digest(value);
                    }
                }
            }
        }
        if (scope) result[`context${scope}/bytes`] = bytes;
        return bytes;
    }
    result['context/default file store bytes'] = context(path.join(user, 'context'));

    const config = file => JSON.parse(optional(path.join(root, 'grid-control-config', file)) ?? '{}');
    const grid = config('controller-constants.json');
    for (const name of ['WINTER_TARIFF_TIER', 'SUMMER_TARIFF_TIER', 'WINTER_START_MMDD', 'SUMMER_START_MMDD',
        'WINTER_NIGHT_BONUS_PCT', 'SUMMER_NIGHT_BONUS_PCT', 'TARIFF_TIER_MARGIN_W', 'GRID_INPUT_CAP_MARGIN_W', 'TARIFF_SEASON_FORCE',
        'TARIFF_NIGHT_BILLING_PCT']) {
        if (typeof grid[name] === 'number') result[`grid/season plan override/${name}`] = grid[name];
    }
    const heat = config('heat-pump-automations.json').heatCurve;
    for (const name of ['p23', 'p24']) {
        if (typeof heat?.[name] === 'number') result[`heat pump/curve/${name}`] = heat[name];
    }
    return { rows: result, flowFile };
}

function command(executable, args, options = {}) {
    const result = spawnSync(executable, args, {
        encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 32 * 1024 * 1024,
        ...options
    });
    if (result.status !== 0 || result.error) {
        throw new Error(`${executable} ${args[0]} failed (${result.error?.code || result.signal || result.status}); output withheld`);
    }
    return result.stdout;
}

function collect(run, root, key) {
    return JSON.parse(run(`const snapshot = ${snapshot.toString()};\n` +
        `try { process.stdout.write(JSON.stringify(snapshot(${JSON.stringify(root)}, ${JSON.stringify(key)}))); }` +
        ` catch { process.exitCode = 1; }\n`));
}

function liveOptions(env) {
    const host = env.GX_SSH_HOST;
    const key = env.GX_SSH_KEY_PATH;
    if (!host || !/^[\w.-]+@[\w.:-]+$/.test(host) || !key || !fs.statSync(key, { throwIfNoEntry: false })?.isFile()) {
        throw new Error('Set GX_SSH_HOST to user@host and GX_SSH_KEY_PATH to a private key file');
    }
    return ['-T', '-i', path.resolve(key), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', host, 'node -'];
}

function compare(restored, live) {
    const escape = value => String(value).replace(/[&<>|`\\\x00-\x1f\x7f]/g, c => `&#${c.charCodeAt(0)};`);
    return ['| Item | Status |', '| --- | --- |', ...[...new Set([...Object.keys(restored), ...Object.keys(live)])]
        .sort().map(key => {
            const status = !Object.hasOwn(restored, key) ? 'missing in restore'
                : !Object.hasOwn(live, key) ? 'missing on live GX'
                : restored[key] === live[key] ? 'same' : 'different';
            return `| ${escape(key)} | ${status} |`;
        })].join('\n');
}

function compareLive(restored, key, ssh = liveOptions(process.env), run = command) {
    const live = collect(script => run('ssh', ssh, { input: script }), '/data/home/nodered', key);
    return compare(restored.rows, live.rows);
}

if (require.main === module) {
    try {
        const container = process.argv[2];
        if (!/^test-gx-restore-[a-f0-9]{16}$/.test(container || '')) throw new Error('Supply a Test GX restore container name');
        const key = randomBytes(32).toString('hex');
        const restored = collect(script => command('docker', ['exec', '-i', container, 'node', '-'], { input: script }),
            '/restore/data/home/nodered', key);
        console.log(compareLive(restored, key));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { collect, command, compare, compareLive, liveOptions, snapshot };
