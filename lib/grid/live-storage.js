async function gridLiveBoundedRead(path, cap) {
    const file = await gridLiveFs.promises.open(path, "r");
    try {
        const buffer = Buffer.alloc(cap + 1);
        let length = 0;
        while (length < buffer.length) {
            const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
            if (!bytesRead) break;
            length += bytesRead;
        }
        if (length > cap) throw new Error("recording size limit exceeded");
        return buffer.subarray(0, length);
    } finally {
        await file.close();
    }
}

function gridLiveCodec(method, bytes, options) {
    return new Promise((resolve, reject) =>
        gridLiveZlib[method](bytes, options, (error, data) => error ? reject(error) : resolve(data)));
}

async function gridLiveReadGzip(path, cap) {
    const bytes = await gridLiveBoundedRead(path + ".gz", cap + 4096);
    return gridLiveCodec("gunzip", bytes, { maxOutputLength: cap });
}

async function gridLiveReadFile(path, cap) {
    try {
        return await gridLiveBoundedRead(path, cap);
    } catch (error) {
        if (error.code !== "ENOENT" || typeof gridLiveZlib === "undefined") throw error;
        return gridLiveReadGzip(path, cap);
    }
}

async function gridLiveRotate(dir, cutoff, matches, closed, cap) {
    const fs = gridLiveFs.promises;
    const names = (await fs.readdir(dir)).sort();
    const candidates = [];
    for (const name of names) {
        const base = name.replace(/(?:\.gz(?:\.tmp)?|\.tmp)$/, "");
        if (!matches(base)) continue;
        if (base.slice(0, 10) < cutoff) await fs.unlink(`${dir}/${name}`);
        else if (name === base && closed(base)) candidates.push(base);
    }
    if (typeof gridLiveZlib === "undefined") return;
    const key = `gridLiveArchiveWarnings:${dir}`;
    const previous = new Set(context.get(key));
    const warned = new Set(candidates.filter(name => previous.has(name)));
    for (const candidate of candidates) {
        const file = `${dir}/${candidate}`;
        try {
            if ((await fs.stat(file)).size > cap) throw new Error("recording size limit exceeded");
            // Plain stays authoritative until unlink, including after an interrupted publication.
            const data = await gridLiveBoundedRead(file, cap);
            const tmp = file + ".gz.tmp";
            await fs.writeFile(tmp, await gridLiveCodec("gzip", data, { level: 1 }));
            await fs.rename(tmp, file + ".gz");
            await fs.unlink(file);
            warned.delete(candidate);
            break;
        } catch (error) {
            if (!warned.has(candidate)) {
                node.warn(`Grid Live archive failed for ${file}: ${error.message}`);
                warned.add(candidate);
            }
        }
    }
    if (warned.size || previous.size) context.set(key, [...warned]);
}
