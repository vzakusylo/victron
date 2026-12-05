//! @shared
const disk = fs.promises;
const dayKey = time => {
    const date = new Date(time);
    return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('-');
};
const zip = data => new Promise((resolve, reject) => zlib.gzip(data, (error, bytes) => error ? reject(error) : resolve(bytes)));
async function optional(file) {
    try { return await disk.readFile(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function remove(file) {
    try { await disk.unlink(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function daysAgo(days) {
    const date = new Date();
    date.setDate(date.getDate() - days);
    return dayKey(date.getTime());
}
async function rotate(dir, ext, openDays) {
    let entries;
    try { entries = await disk.readdir(dir, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    const closed = daysAgo(openDays);
    const expired = daysAgo(400);
    for (const entry of entries) {
        const m = /^(\d{4}-\d{2}-\d{2})\.(csv|jsonl)(\.gz)?$/.exec(entry.name);
        if (!entry.isFile() || !m || m[2] !== ext) continue;
        const file = dir + '/' + entry.name;
        if (m[1] < expired) {
            await remove(file);
        } else if (!m[3] && m[1] < closed) {
            const raw = await optional(file);
            if (!raw) continue;
            const tmp = file + '.gz.tmp';
            await disk.writeFile(tmp, await zip(raw));
            await disk.rename(tmp, file + '.gz');
            await remove(file);
        }
    }
}
async function append(path, pending) {
    const text = pending.join('');
    const gz = path + '.gz';
    try { await disk.access(gz); }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await disk.appendFile(path, text);
        return;
    }
    // A crash between publication and unlink leaves an authoritative plain file.
    if (await optional(path)) {
        await disk.appendFile(path, text);
        return;
    }
    // Late data is another gzip member; publish the combined file atomically.
    const tmp = gz + '.tmp';
    await disk.copyFile(gz, tmp);
    await disk.appendFile(tmp, await zip(text));
    await disk.rename(tmp, gz);
}
const state = { queue: {} };
context.set('dayWriter', state);
let hour = -1;
let active;
async function flush(maintenance) {
    const batch = Object.entries(state.queue);
    state.queue = {};
    try {
        if (batch.length) await disk.mkdir(DIR, { recursive: true });
        for (const [path, pending] of batch) {
            try { await append(path, pending); }
            catch (error) { node.error('Day log append ' + path + ': ' + error.message); }
        }
        const current = Math.floor(Date.now() / 3600000);
        if (maintenance && current !== hour) {
            for (const args of FOLDERS) await rotate(...args);
            hour = current;
        }
    } catch (error) {
        node.error('Day log: ' + error.message);
    }
}
const timer = setInterval(() => {
    if (!active) active = flush(true).finally(() => { active = null; });
    return active;
}, 20000);
node.on('close', async done => {
    clearInterval(timer);
    try {
        await active;
        await flush(false);
    } finally {
        done();
    }
});
