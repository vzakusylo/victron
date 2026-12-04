const GRID_HOUR_DIR = "/data/home/nodered/grid-control-logs";
const GRID_HOUR_CHECKPOINT = `${GRID_HOUR_DIR}/hour-progress.json`;
const GRID_HOUR_CHECKPOINT_INTERVAL = 30000;
const GRID_HOUR_BUDGETS = ["hourBudget", "acLoadBudget", "solarBudget"];

function restoreGridHour(now) {
    if (context.get("gridHourCheckpoint") || typeof gridHourFs === "undefined") return;
    const nowTs = now.getTime();
    context.set("gridHourCheckpoint", { nextAt: nowTs + GRID_HOUR_CHECKPOINT_INTERVAL, writing: false });
    // A surviving context (as on a partial deploy) is newer than the disk snapshot.
    if (context.get("hourBudget")?.hourKey) return;
    try {
        if (gridHourFs.statSync(GRID_HOUR_CHECKPOINT).size > 4096) throw new Error("checkpoint exceeds size limit");
        const saved = JSON.parse(gridHourFs.readFileSync(GRID_HOUR_CHECKPOINT, "utf8"));
        if (saved?.version !== 1 || !saved.hourBudget) throw new Error("unsupported hourly checkpoint");
        const key = getHourKey(now);
        const start = getHourStartTs(now);
        if (saved.hourBudget.hourKey !== key || saved.hourBudget.lastTs > nowTs) return;
        const valid = GRID_HOUR_BUDGETS.every(name => {
            const b = saved[name];
            return b?.hourKey === key && Number.isFinite(b.startTs) && b.startTs >= start &&
                Number.isFinite(b.lastTs) && b.startTs <= b.lastTs && b.lastTs <= nowTs &&
                Number.isFinite(b.usedWh) && b.usedWh >= 0 &&
                (b.omittedMs == null || Number.isFinite(b.omittedMs) && b.omittedMs >= 0 && b.omittedMs <= b.lastTs - b.startTs);
        });
        if (!valid || saved.hourPeak?.hourKey !== key || !Number.isFinite(saved.hourPeak.peakW) ||
                saved.hourPeak.peakW < 0) throw new Error("invalid hourly checkpoint");
        for (const name of GRID_HOUR_BUDGETS) {
            const b = saved[name];
            const gap = nowTs - b.lastTs;
            context.set(name, { ...b, lastTs: nowTs, omittedMs: (b.omittedMs || 0) + gap,
                fullHourCoverage: Boolean(b.fullHourCoverage) && gap === 0 });
        }
        context.set("hourPeak", saved.hourPeak);
    } catch (error) {
        if (error.code !== "ENOENT") node.warn(`Grid hour restore failed: ${error.message}`);
    }
}

async function checkpointGridHour(nowTs, hourRolledOver, snapshot) {
    const state = context.get("gridHourCheckpoint");
    if (!state || state.writing || !hourRolledOver && nowTs < state.nextAt) return;
    state.nextAt = nowTs + GRID_HOUR_CHECKPOINT_INTERVAL;
    state.writing = true;
    const fs = gridHourFs.promises;
    const temp = `${GRID_HOUR_CHECKPOINT}.${nowTs}-${Math.random().toString(36).slice(2)}.tmp`;
    try {
        await fs.mkdir(GRID_HOUR_DIR, { recursive: true });
        await fs.writeFile(temp, JSON.stringify({ version: 1, ...snapshot }), { flag: "wx" });
        await fs.rename(temp, GRID_HOUR_CHECKPOINT);
    } catch (error) {
        node.warn(`Grid hour checkpoint failed: ${error.message}`);
        try {
            await fs.unlink(temp);
        } catch (cleanupError) {
            if (cleanupError.code !== "ENOENT") node.warn(`Grid hour checkpoint cleanup failed: ${cleanupError.message}`);
        }
    } finally {
        state.writing = false;
    }
}
