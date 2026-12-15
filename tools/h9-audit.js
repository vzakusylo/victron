// Read-only: node tools/h9-audit.js prints the candidate audit to stdout.
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const heatHistory = '36 / heatpump/YYYY-MM-DD/HH.csv[.gz]';
const additions = {
    'blocked.at': 'dhw_blocked_at',
    'blocked.why': 'dhw_blocked_why',
    'restore.valve': 'dhw_restore_valve',
    'restore.curve': 'dhw_restore_curve',
    'restore.dp2': 'dhw_restore_dp2'
};

function classify(file, property) {
    if (file.startsWith('35 ')) {
        const dhw = property.match(/^payload\.dhwChart\.(.+)$/)?.[1];
        if (Object.hasOwn(additions, dhw)) return [`${heatHistory}: ${additions[dhw]}`, 'Flag ON only'];
    }
    if (file.startsWith('39 ')) return ['38 builds the page from node 36 history', 'Trace derived values separately'];
    if (file.startsWith('59 ') && property === 'payload.series') {
        return ['57 reads 58 / temperatures/YYYY-MM-DD.jsonl: key, t, value', 'Derived series; other streams use their original archives'];
    }
    if (property === 'flow.heatPump') return [`${heatHistory}: role-prefixed DPs, st, pw`, 'Partial: not the entire context object'];
    if (property === 'flow.dhwView') return [`${heatHistory}: idl, shower_*, dhw_* (flag ON)`, 'Partial: not the entire context object'];
    if (property === 'flow.bathroomMotion') return [`${heatHistory}: motion_*`, 'Sampled every 30 s'];
    return ['Not verified', 'Trace producer and archive; do not assume missing'];
}

function render(readExceptions = JSON.parse(read('tools/h9-audit-exceptions.json')), source = read) {
    const files = fs.readdirSync(root).filter(name => /^\d\d .*\.html$/.test(name)
        || /^(01 |40 |48 ).*\.js$/.test(name) && !/\.(init|stop)\.js$/.test(name));
    for (const dir of ['lib/grid', 'lib/heat-pump']) {
        files.push(...fs.readdirSync(path.join(root, dir)).filter(name => name.endsWith('.js')).map(name => `${dir}/${name}`));
    }
    const rows = [];
    for (const file of files.sort()) {
        const text = source(file);
        const reads = new Set();
        if (file.endsWith('.html')) {
            for (const match of text.matchAll(/\bmsg((?:\s*\??\.\s*[A-Za-z_$][\w$]*)+)/g)) {
                reads.add(match[1].replace(/[\s?]/g, '').slice(1));
            }
        } else {
            for (const [, store, , key] of text.matchAll(/\b(flow|global|context)\s*\??\.\s*get\s*\(\s*(['"])([\w:.-]+)\2/g)) reads.add(`${store}.${key}`);
            for (const [member] of text.matchAll(/\bmsg(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+/g)) {
                reads.add(member.replace(/[\s?]/g, ''));
            }
        }
        for (const property of [...reads].sort()) {
            const mapping = classify(file, property);
            if (!readExceptions[file]?.includes(property)) {
                throw new Error(`Unclassified read: ${file}: ${property}`);
            }
            rows.push([file, property, ...mapping]);
        }
    }
    return [
        '# H9 history audit',
        '',
        'Regenerate with `node tools/h9-audit.js` (stdout only).',
        '',
        'This is a candidate inventory of direct dashboard `msg` paths and literal controller context reads, not a complete provenance map.',
        'Aliases, computed keys, repeated-item fields, device inputs and controller object properties need manual tracing.',
        '“Not verified” is distinct from “not recorded.” The numbered file identifies the consumer, not necessarily the producer.',
        '',
        'Node 36 writes heat-pump samples every 30 seconds; node 58 appends deduplicated fresh temperature readings and writes the sensor catalog.',
        'Node 57 reads history and requests pruning; it does not append samples.',
        'The new DHW columns come from node 40 via `flow.dhwView`; node 34 exposes them to page 35.',
        'Turning the flag OFF after it was ON writes one new header and keyframe to remove the five DHW columns. Continuously OFF files do not pay this rollback cost.',
        'During a mid-hour upgrade from master, enabling waits for the next natural section: the old state does not track the values retained by sparse deltas.',
        '',
        '| Consumer | Property | History | Gap / qualification |',
        '| --- | --- | --- | --- |',
        ...rows.map(row => `| ${row.join(' | ')} |`),
        ''
    ].join('\n');
}

if (require.main === module) process.stdout.write(render());
module.exports = { render };
