const GRID_LIVE_SECONDS_DIR = `${GRID_LIVE_DIR}-1s`;
const GRID_LIVE_SECONDS_CAP = 1024 * 1024;
function gridLiveSecondsFile(hour) {
    const date = new Date(hour);
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Oslo", hour: "2-digit", hourCycle: "h23"
    }).formatToParts(date);
    const localHour = parts.find(part => part.type === "hour").value;
    // Oslo's modern UTC offsets are positive whole hours, including at the DST fold.
    const offset = `+${(Number(localHour) - date.getUTCHours() + 24) % 24}`;
    return `${gridOsloDay(date)}-${localHour}${offset}.csv`;
}

async function gridLiveSecondsRestore(state, hour) {
    if (typeof gridLiveFs === "undefined") return;
    const fs = gridLiveFs.promises;
    const start = hour - GRID_LIVE_HOUR;
    const path = `${GRID_LIVE_SECONDS_DIR}/${gridLiveSecondsFile(start)}`;
    try {
        if ((await fs.stat(path)).size > GRID_LIVE_SECONDS_CAP) throw new Error("hourly size limit exceeded");
        const rows = (await fs.readFile(path, "utf8")).trim().split("\n").slice(1).map(line =>
            line.split(",").map(value => value === "" ? null : Number(value)));
        if (rows.length > 3600 || rows.some(row => row.length !== 9 || !Number.isInteger(row[0]) ||
            row[0] < 0 || row[0] >= 3600 || row.some(value => value !== null && !Number.isFinite(value)))) {
            throw new Error("invalid hourly CSV");
        }
        if (state.current.hour === hour) state.previous = { hour: start, rows, over: true };
    } catch (error) {
        if (error.code !== "ENOENT") node.warn(`Grid live 1 s restore failed: ${error.message}`);
    }
}

async function gridLiveSecondsPersist(state, completed, at) {
    if (typeof gridLiveFs === "undefined") return;
    if (state.writing) {
        node.warn("Grid live 1 s rollover skipped: previous write still pending");
        return;
    }
    state.writing = true;
    const fs = gridLiveFs.promises;
    try {
        await fs.mkdir(GRID_LIVE_SECONDS_DIR, { recursive: true });
        if (completed.over) {
            const text = "second,gridW,loadW,batteryA,batteryW,setpointW,tierW,peakShaving,overTier\n" +
                completed.rows.map(row => row.join(",")).join("\n") + "\n";
            if (Buffer.byteLength(text) > GRID_LIVE_SECONDS_CAP) node.warn("Grid live 1 s hourly size limit reached");
            else {
                await fs.writeFile(`${GRID_LIVE_SECONDS_DIR}/${gridLiveSecondsFile(completed.hour)}`, text, { flag: "wx" });
                context.set("gridLiveSavedHour", {
                    hour: completed.hour, peakShaving: completed.rows.some(row => row[7] === 1)
                });
            }
        }
    } catch (error) {
        context.set("gridLiveSaveError", error.message);
        node.warn(`Grid live 1 s write failed: ${error.message}`);
    }
    try {
        const cutoff = gridLiveCutoff(at);
        for (const file of await fs.readdir(GRID_LIVE_SECONDS_DIR)) {
            if (/^\d{4}-\d{2}-\d{2}-\d{2}\+\d{1,2}\.csv$/.test(file) && file.slice(0, 10) < cutoff) {
                await fs.unlink(`${GRID_LIVE_SECONDS_DIR}/${file}`);
            }
        }
    } catch (error) {
        if (error.code !== "ENOENT") node.warn(`Grid live 1 s retention failed: ${error.message}`);
    } finally {
        state.writing = false;
    }
}

function gridLiveSecondsTick(now, at) {
    const hour = Math.floor(at / GRID_LIVE_HOUR) * GRID_LIVE_HOUR;
    let state = context.get("gridLiveSeconds");
    if (!state) {
        state = { current: { hour, rows: [], over: false } };
        context.set("gridLiveSeconds", state);
        gridLiveSecondsRestore(state, hour);
    }
    if (hour !== state.current.hour) {
        const completed = state.current;
        state.previous = hour - completed.hour === GRID_LIVE_HOUR && completed.over ? completed : null;
        state.current = { hour, rows: [], over: false };
        if (hour > completed.hour) gridLiveSecondsPersist(state, completed, at);
    }
    const current = state.current;
    const second = Math.floor((at - hour) / 1000);
    const lastSecond = current.rows.at(-1)?.[0] ?? -1;
    if (second <= lastSecond) return;
    const overrides = flow.get("controllerConstantsOverrides");
    if (!current.tierW || current.overrides !== overrides) {
        const constants = getConstants(overrides);
        current.tierW = buildSeasonProfile(getTariffSeason(now, constants).winter, constants).tierLimitW;
        current.overrides = overrides;
    }
    const tierW = current.tierW;
    const setpoint = context.get("gridLiveSetpoint");
    const setpointW = at - setpoint?.at >= 0 && at - setpoint.at <= 10000 ? setpoint.value : null;
    const { gridW, loadW, batteryA, batteryW, peakShaving } = gridLiveRead(at, setpointW);
    const over = (gridW != null && gridW > tierW) || (loadW != null && loadW > tierW);
    current.gridOverSeconds = gridW != null && gridW > tierW
        ? 1 + (second === lastSecond + 1 ? current.gridOverSeconds || 0 : 0)
        : 0;
    current.longestGridOver = Math.max(current.longestGridOver || 0, current.gridOverSeconds);
    current.over ||= over;
    current.rows.push([second, gridW, loadW, batteryA, batteryW, setpointW, tierW, Number(peakShaving), Number(over)]);
}

function gridLiveHighResolution(model) {
    const state = context.get("gridLiveSeconds");
    return [state?.previous, state?.current].filter(segment => segment?.over &&
        segment.hour >= model.start && segment.hour < model.end)
        .map(({ hour, rows }) => ({ hour, plot: rows.map(
            ([second, gridW, loadW, , batteryW, setpointW, tierW, peakShaving, overTier]) =>
                [second, gridW, loadW, batteryW == null ? null : Math.round(batteryW),
                    setpointW, tierW, peakShaving, overTier].join(",")).join("\n") }));
}
