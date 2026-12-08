const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { isIPv4 } = require('node:net');

const patterns = {
    'tailscale-host': /\b(?:[\w-]+\.)+ts\.net\b/i,
    email: /[\w.%+-]+@(?:[\w-]+\.)+[a-z]{2,}\b/i,
    mac: /\b(?:[\da-f]{2}[:-]){5}[\da-f]{2}\b/i,
    'device-serial': /\b(?:HQ|VE|BT)[0-9]{4}[A-Z0-9]{4,}\b/i,
    'tuya-id': /\b(?:bf|eb)[a-z0-9]{18,24}\b/i,
    'tuya-key': /\b(?:local[_ -]?key|tuya[_ -]?key)["']?\s*[:=]\s*["'][^"'\r\n]{16}["']/i,
};

function privateIp(value) {
    if (!isIPv4(value)) return false;
    const [a, b] = value.split('.').map(Number);
    return a === 10 || (a === 192 && b === 168) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 100 && b >= 64 && b <= 127);
}

function scan(text) {
    return text.split(/\r?\n/).flatMap((line, index) => {
        const kinds = Object.entries(patterns).filter(([, regex]) => regex.test(line)).map(([kind]) => kind);
        if ([...line.matchAll(/(?<![\w.])\d{1,3}(?:\.\d{1,3}){3}(?![\w.])/g)].some(([value]) => privateIp(value))) {
            kinds.unshift('private-ip');
        }
        return kinds.map(kind => ({ line: index + 1, kind }));
    });
}

function isAllowed(file, hit, allow) {
    return allow.some(entry => entry.path === file && entry.line === hit.line &&
        entry.kind === hit.kind && typeof entry.reason === 'string' && entry.reason.trim());
}

function main() {
    const root = path.resolve(__dirname, '..');
    const allow = JSON.parse(fs.readFileSync(path.join(root, 'config', 'private-scan-allow.json'), 'utf8'));
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
    for (const file of new Set(files)) {
        const fullPath = path.join(root, file);
        if (!fs.existsSync(fullPath)) continue;
        const stat = fs.lstatSync(fullPath);
        const data = stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(fullPath)) :
            stat.isFile() ? fs.readFileSync(fullPath) : null;
        if (!data || data.includes(0)) continue;
        for (const hit of scan(data.toString('utf8'))) {
            if (isAllowed(file, hit, allow)) continue;
            console.log(`${file}:${hit.line}:${hit.kind}`);
            process.exitCode = 1;
        }
    }
}

if (require.main === module) main();
module.exports = { scan, isAllowed };
