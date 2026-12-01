//! Included by 04 Manage root files dashboard.js.
function formatBytes(bytes) {
    const value = Math.max(0, Number(bytes) || 0);
    if (value >= 1024 * 1024 * 1024) {
        return (value / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    }
    if (value >= 1024 * 1024) {
        return (value / (1024 * 1024)).toFixed(1) + ' MB';
    }
    if (value >= 1024) {
        return (value / 1024).toFixed(1) + ' KB';
    }
    return value + ' B';
}

function parseListOutput(rawText) {
    const disk = { totalKb: 0, usedKb: 0, availableKb: 0, usePct: 0, mount: '', logsKb: 0, valid: false };
    const files = [];
    let section = '';

    String(rawText || '').split(/\r?\n/).forEach(line => {
        const trimmed = line.trim();
        if (!trimmed) {
            return;
        }
        if (trimmed === '@@DF' || trimmed === '@@DU' || trimmed === '@@FILES') {
            section = trimmed;
            return;
        }
        if (section === '@@DF') {
            // Filesystem 1024-blocks Used Available Capacity Mounted-on
            const parts = trimmed.split(/\s+/);
            if (parts.length >= 6 && Number.isFinite(Number(parts[1]))) {
                disk.totalKb = Number(parts[1]) || 0;
                disk.usedKb = Number(parts[2]) || 0;
                disk.availableKb = Number(parts[3]) || 0;
                disk.usePct = parseInt(parts[4], 10) || 0;
                disk.mount = parts.slice(5).join(' ');
                disk.valid = disk.totalKb > 0;
            }
        }
        else if (section === '@@DU') {
            disk.logsKb = Number(trimmed.split(/\s+/)[0]) || 0;
        }
        else if (section === '@@FILES') {
            const tabIndex = line.indexOf('\t');
            const path = (tabIndex >= 0 ? line.substring(tabIndex + 1) : line).trim();
            if (path) {
                files.push({
                    path,
                    name: path.split('/').pop() || path,
                    size: tabIndex >= 0 ? Number(line.substring(0, tabIndex).trim()) || 0 : 0
                });
            }
        }
    });

    return { disk, files };
}

function buildDiskView(disk, files) {
    const logsBytes = disk && disk.logsKb
        ? disk.logsKb * 1024
        : files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);

    if (!disk || !disk.valid) {
        return { valid: false, logsText: formatBytes(logsBytes), fileCount: files.length };
    }

    return {
        valid: true,
        mount: disk.mount,
        usePct: disk.usePct,
        totalText: formatBytes(disk.totalKb * 1024),
        usedText: formatBytes(disk.usedKb * 1024),
        availableText: formatBytes(disk.availableKb * 1024),
        logsText: formatBytes(logsBytes),
        fileCount: files.length,
        level: disk.usePct >= 90 ? 'critical' : (disk.usePct >= 75 ? 'warning' : 'ok')
    };
}
