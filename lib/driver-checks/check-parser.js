//! Included by 31 Driver checks dashboard.js.
function parseChecks(rawText) {
    const result = { ttys: [], services: [], processes: [], args: {}, logDirs: [], logDenied: [], config: [], configError: '', good: '', dbus: null };
    String(rawText || '').split(/\r?\n/).forEach(line => {
        const match = line.match(/^@@([A-Z]+) ?(.*)$/);
        if (!match) {
            return;
        }
        const value = match[2];
        switch (match[1]) {
            case 'NOW': result.now = value.trim(); break;
            case 'UPTIME': result.uptimeSec = Number(value.trim()) || 0; break;
            case 'USER': result.user = value.trim(); break;
            case 'TTY': result.ttys.push(value.trim()); break;
            case 'SVC': {
                const parts = value.split('|');
                result.services.push({ name: parts[0], status: parts.slice(1).join('|').replace(/^[^:]*:\s*/, '').trim() });
                break;
            }
            case 'PROC': {
                const close = value.lastIndexOf(')');
                const rest = value.substring(close + 2).split(' ');
                result.processes.push({ pid: Number(value.substring(0, value.indexOf('(')).trim()), startTicks: Number(rest[19]) || 0 });
                break;
            }
            case 'ARGS': {
                const parts = value.match(/^(\d+) (.*)$/);
                if (parts) {
                    result.args[Number(parts[1])] = parts[2].trim();
                }
                break;
            }
            case 'LOGDIR': result.logDirs.push(value.trim()); break;
            case 'LOGDENIED': {
                const parts = value.split('|');
                result.logDenied.push({ path: parts[0].trim(), detail: parts.slice(1).join('|').trim() });
                break;
            }
            case 'CFG': result.config.push(value.trim()); break;
            case 'CFGERR': result.configError = value.trim(); break;
            case 'GOOD': result.good = value.trim(); break;
            case 'DBUSJSON':
                try {
                    result.dbus = JSON.parse(value);
                }
                catch (error) {
                    result.dbus = { error: 'cannot parse D-Bus output: ' + error.message };
                }
                break;
            default:
                break;
        }
    });
    return result;
}
