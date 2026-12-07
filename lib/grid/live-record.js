const GRID_LIVE_STEP = 30000;
const GRID_LIVE_HOUR = 3600000;
const GRID_LIVE_DIR = "/data/home/nodered/grid-control-logs/grid-live";
const GRID_LIVE_CAP = 2 * 1024 * 1024;
const GRID_LIVE_KEYS = ["gridPowerW", "acLoadPowerW"];

function gridLiveCutoff(at) {
    const keep = Number(env.get("GRID_LIVE_RETENTION_DAYS"));
    const retention = Number.isInteger(keep) && keep >= 2 && keep <= 90 ? keep : 14;
    const oldest = new Date(`${gridOsloDay(new Date(at))}T00:00:00Z`);
    oldest.setUTCDate(oldest.getUTCDate() - retention + 1);
    return oldest.toISOString().slice(0, 10);
}

function gridLiveMaximum(key, value, at) {
    const bucket = Math.floor(at / GRID_LIVE_STEP);
    const maxima = context.get("gridLiveMaxima") || {};
    const window = maxima[bucket];
    if (window && !maxima[bucket + 1]) {
        if (Object.is(Math.max(window[key] ?? -Infinity, value), window[key])) return;
    } else {
        for (const id of Object.keys(maxima)) {
            if (Number(id) < bucket - 1 || Number(id) > bucket) delete maxima[id];
        }
    }
    const current = maxima[bucket] ??= {};
    current[key] = Math.max(current[key] ?? -Infinity, value);
    context.set("gridLiveMaxima", maxima);
}

function gridLiveModel(records, at) {
    const hour = Math.floor(at / GRID_LIVE_HOUR) * GRID_LIVE_HOUR;
    const start = hour - GRID_LIVE_HOUR;
    const hours = [start, hour].map(at => ({ at, gridKWh: 0, shavedKWh: 0, samples: 0 }));
    const points = [];
    const bands = [];
    for (const row of records) {
        if (row.at < start || row.at > at) continue;
        const { gridW, loadW, batteryW, setpointW, tierW, maxGridW, maxLoadW } = row;
        points.push({ at: row.at, gridW, loadW, batteryW, setpointW, tierW, maxGridW, maxLoadW });
        if (row.peakShaving) bands.push(row.at);
        const total = hours[Number(row.at >= hour)];
        if (row.gridW == null) continue;
        total.samples++;
        total.gridKWh += Math.max(0, row.gridW) / 120000;
        total.shavedKWh += row.shavedW / 120000;
    }
    return { start, end: hour + GRID_LIVE_HOUR, points, hours, bands };
}

async function gridLiveRestore(state, at) {
    if (typeof gridLiveFs === "undefined") return;
    const start = Math.floor(at / GRID_LIVE_HOUR) * GRID_LIVE_HOUR - GRID_LIVE_HOUR;
    const days = new Set([gridOsloDay(new Date(start)), gridOsloDay(new Date(at))]);
    const restored = new Map();
    for (const day of days) {
        const file = `${GRID_LIVE_DIR}/${day}.jsonl`;
        try {
            for (const line of (await gridLiveReadFile(file, GRID_LIVE_CAP)).toString("utf8").trim().split("\n")) {
                if (!line) continue;
                try {
                    const row = JSON.parse(line);
                    if (Number.isFinite(row?.at) && row.at >= start && row.at < at) restored.set(row.at, row);
                } catch (error) {
                    node.warn(`Grid live invalid JSONL record in ${day}: ${error.message}`);
                }
            }
        } catch (error) {
            if (error.code !== "ENOENT") node.warn(`Grid live restore failed for ${day}: ${error.message}`);
        }
    }
    for (const row of state.records) restored.set(row.at, row);
    state.records = [...restored.values()].sort((a, b) => a.at - b.at).slice(-240);
}

async function gridLivePersist(state, at) {
    if (typeof gridLiveFs === "undefined" || at < state.nextFlush || state.flushing) return;
    state.nextFlush = at + 300000;
    state.flushing = true;
    const fs = gridLiveFs.promises;
    try {
        await fs.mkdir(GRID_LIVE_DIR, { recursive: true });
        const days = new Map();
        for (const row of state.pending) {
            const day = gridOsloDay(new Date(row.at));
            if (!days.has(day)) days.set(day, []);
            days.get(day).push(row);
        }
        for (const [day, rows] of days) {
            const text = rows.map(row => JSON.stringify(row) + "\n").join("");
            const file = `${GRID_LIVE_DIR}/${day}.jsonl`;
            const size = await fs.stat(file).then(stat => stat.size, error => {
                if (error.code !== "ENOENT") throw error;
                return 0;
            });
            let archived;
            if (!size && typeof gridLiveZlib !== "undefined") {
                archived = await gridLiveReadGzip(file, GRID_LIVE_CAP).catch(error => {
                    if (error.code !== "ENOENT") throw error;
                });
            }
            if ((archived?.length ?? size) + Buffer.byteLength(text) <= GRID_LIVE_CAP) {
                if (archived) {
                    await fs.writeFile(file + ".tmp", Buffer.concat([archived, Buffer.from(text)]));
                    await fs.rename(file + ".tmp", file);
                } else await fs.appendFile(file, text);
            }
            else node.warn(`Grid live daily size limit reached: ${day}`);
            const written = new Set(rows);
            state.pending = state.pending.filter(row => !written.has(row));
        }
        const today = gridOsloDay(new Date(at));
        await gridLiveRotate(GRID_LIVE_DIR, gridLiveCutoff(at),
            name => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name),
            name => name.slice(0, 10) < today, GRID_LIVE_CAP);
    } catch (error) {
        node.warn(`Grid live write failed: ${error.message}`);
    } finally {
        state.flushing = false;
    }
}

function gridLiveRead(at, setpointW) {
    const arrivals = context.get("gridInputArrivals") || {};
    const fresh = time => Number.isFinite(time) && at - time >= 0 && at - time <= 60000;
    const read = key => fresh(gridInputArrival(key, arrivals)) ? gridInputValue(key) : null;
    const [gridW, loadW] = GRID_LIVE_KEYS.map(read);
    const voltage = read("batteryVoltage");
    const sharedCurrent = flow.get("gridLiveCurrent");
    const current = sharedCurrent === undefined ? context.get("gridLiveCurrent") : sharedCurrent;
    const batteryA = fresh(current?.at) ? current.value : null;
    const batteryW = batteryA == null || voltage == null ? null : batteryA * voltage;
    const peakShaving = batteryW > 50 && loadW != null && setpointW != null && gridW != null
        && loadW > setpointW && gridW <= setpointW;
    return { gridW, loadW, batteryA, batteryW, voltage, setpointW, peakShaving,
        shavedW: peakShaving ? Math.min(batteryW, loadW - setpointW) : 0
    };
}

function gridLiveTick(decision, at) {
    const bucket = Math.floor(at / GRID_LIVE_STEP);
    let state = context.get("gridLiveState");
    if (!state) {
        state = { bucket, records: [], pending: [], nextFlush: at + 300000 };
        context.set("gridLiveState", state);
        gridLiveRestore(state, at);
    }
    if (bucket < state.bucket) {
        state.bucket = bucket;
        state.sample = null;
        state.records = state.records.filter(row => row.at < bucket * GRID_LIVE_STEP);
        state.nextFlush = at + 300000;
    }
    const sample = {
        at: bucket * GRID_LIVE_STEP, ...gridLiveRead(at, decision?.finalGridSetpoint ?? null),
        tierW: decision?.seasonProfile?.tierLimitW ?? null, window: decision?.windowName ?? null,
        flags: decision?.limitFlags ?? []
    };
    const previous = state.sample;
    state.sample = sample;
    if (bucket <= state.bucket) return;
    const consecutive = bucket === state.bucket + 1;
    state.bucket = bucket;
    if (!consecutive || !previous) return;
    const max = context.get("gridLiveMaxima")?.[bucket - 1] || {};
    const row = { ...previous, maxGridW: max.gridPowerW ?? null, maxLoadW: max.acLoadPowerW ?? null };
    state.records = [...state.records, row].filter(record => at - record.at <= 2 * GRID_LIVE_HOUR);
    state.pending.push(row);
    if (state.pending.length > 240) {
        state.pending.shift();
        if (!state.warnedOverflow) node.warn("Grid live buffer full; dropping oldest unwritten samples");
        state.warnedOverflow = true;
    }
    gridLivePersist(state, at);
    const model = gridLiveModel(state.records, at);
    context.set("gridLiveModel", model);
    const seconds = context.get("gridLiveSeconds")?.current;
    context.set("gridLiveView", {
        latestPeakShaving: row.peakShaving, bandCount: model.bands.length,
        gridW: row.gridW, loadW: row.loadW, batteryW: row.batteryW, tierW: row.tierW,
        forceChargeTierHold: row.flags.includes("FC-TIER-HOLD"),
        longestGridOverSeconds: seconds?.longestGridOver ?? null,
        secondsHour: seconds?.hour ?? null,
        saveError: context.get("gridLiveSaveError") ?? null,
        savedHour: context.get("gridLiveSavedHour") ?? null
    });
}
