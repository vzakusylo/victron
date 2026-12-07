function scanRootFiles(fs, root, { maxEntries = 10000, maxMs = 8000 } = {}) {
    return (async () => {
        const deadline = Date.now() + maxMs;
        const files = [];
        let entries = 0, blocks = 0;
        async function walk(directory) {
            const dir = await fs.opendir(directory);
            for await (const entry of dir) {
                if (++entries > maxEntries || Date.now() > deadline) throw new Error('Storage scan limit reached');
                const name = directory + '/' + entry.name;
                if (entry.isDirectory()) {
                    await walk(name);
                    continue;
                }
                if (!entry.isFile() || /[\r\n\t]/.test(entry.name)) continue;
                let stat;
                try { stat = await fs.lstat(name); }
                catch (error) {
                    if (error.code === 'ENOENT') continue;
                    throw error;
                }
                if (!stat.isFile()) continue;
                files.push([name, stat.size]);
                blocks += stat.blocks ?? Math.ceil(stat.size / 512);
            }
        }
        await walk(root);
        files.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
        return ['@@DU', String(Math.ceil(blocks / 2)), '@@FILES',
            ...files.map(([name, size]) => `${size}\t${name}`)].join('\n');
    })();
}
