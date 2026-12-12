function storageHealth(fs, root, warn) {
    const limit = 256;
    const snapshots = [
        'post-deploy-health.json', 'grid-control-logs/temperatures/catalog.json',
        ...['high-voltage-settings.json', 'files-dashboard-state.json', 'controller-constants.json',
            'bms-watchdog-good.txt', 'heat-pump-automations.json', 'compressor-resource.json',
            'payback.json', 'anenji-pv-gate.json', 'solax-control.json'].map(name => 'grid-control-config/' + name)
    ];
    function measure(label, scan) {
        const result = { label, count: 0, bytes: 0, partial: false };
        function attempt(work) {
            try { return work(); }
            catch (error) {
                if (error.code !== 'ENOENT') {
                    result.partial = true;
                    warn('Storage sample failed for ' + label + ': ' + (error.code || error.name));
                }
            }
        }
        function file(relative) {
            const stat = attempt(() => fs.lstatSync(root + '/' + relative));
            if (stat?.isFile()) {
                result.count++;
                result.bytes += stat.size;
            }
        }
        let budget = limit;
        function directory(relative, visit) {
            if (budget === 0) { result.partial = true; return; }
            if (!attempt(() => fs.lstatSync(root + '/' + relative))?.isDirectory()) return;
            const dir = attempt(() => fs.opendirSync(root + '/' + relative));
            if (!dir) return;
            try {
                while (budget > 0) {
                    const entry = attempt(() => dir.readSync());
                    if (!entry) return;
                    budget--;
                    visit(entry, relative + '/' + entry.name);
                }
                result.partial = true;
            } finally {
                attempt(() => dir.closeSync());
            }
        }
        scan(file, directory);
        return result;
    }
    return [
        measure('File-backed context', (file, directory) => {
            directory('.node-red/context', (scope, relative) => {
                if (!scope.isDirectory() || !/^[A-Za-z0-9_-]+(?:\.[a-f0-9]+)?$/.test(scope.name)) return;
                directory(relative, (entry, name) => {
                    if (entry.isFile() && /^(?:global|flow|[a-zA-Z0-9_-]+(?:\.[a-f0-9]+)?)\.json$/.test(entry.name)) file(name);
                });
            });
        }),
        measure('Snapshots', file => snapshots.forEach(file)),
        measure('SolaX history', (file, directory) => {
            directory('grid-control-config/solax-history', (entry, name) => {
                if (entry.isFile() && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(entry.name)) file(name);
            });
        }),
        measure('Backup archives', (file, directory) => {
            directory('grid-control-backups', (entry, name) => {
                if (entry.isFile() && /^[A-Za-z0-9._-]+\.tar\.gz$/.test(entry.name)) file(name);
            });
        })
    ];
}
