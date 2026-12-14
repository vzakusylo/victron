const GRID_LIVE_SECONDS_DIR = `${GRID_LIVE_DIR}-1s`;
const GRID_LIVE_SECONDS_CAP = 1024 * 1024;
const GRID_LIVE_SECONDS_HEADER = "second,gridW,loadW,batteryA,batteryW,setpointW,tierW,peakShaving,overTier";
const GRID_LIVE_SECONDS_BUDGET = ",plannedW,writtenW,measuredW,missW,usedWh,leftWh,reserveWh,projectedEndWh,flags";

function gridLiveSecondsName(name) {
    return typeof name === "string" && /^\d{4}-\d{2}-\d{2}-(?:[01]\d|2[0-3])\+[12]\.csv$/.test(name)
        && !name.includes("\n") && !name.includes("\r");
}

function gridLiveSecondsParse(text) {
    const [header, ...lines] = text.trimEnd().split(/\r?\n/);
    const base = `${GRID_LIVE_SECONDS_HEADER},forceChargeTierHold`;
    const count = header === `${base}${GRID_LIVE_SECONDS_BUDGET}` ? 19
        : header === base ? 10 : header === GRID_LIVE_SECONDS_HEADER ? 9 : 0;
    if (!count) throw new Error("invalid hourly CSV header");
    let previous = -1;
    return lines.map(line => {
        const row = line.split(",").map(value => value === "" ? null : Number(value));
        if (row.length !== count || !Number.isInteger(row[0]) ||
            row[0] <= previous || row[0] >= 3600 || row.some(value => value !== null && !Number.isFinite(value))) {
            throw new Error("invalid hourly CSV");
        }
        previous = row[0];
        return row;
    });
}

async function gridLiveSecondsRead(name) {
    if (!gridLiveSecondsName(name)) throw new Error("invalid recording name");
    return gridLiveSecondsParse((await gridLiveReadFile(
        `${GRID_LIVE_SECONDS_DIR}/${name}`, GRID_LIVE_SECONDS_CAP)).toString("utf8"));
}

async function gridLiveSecondsSelection(selection) {
    const current = context.get("gridLiveSeconds")?.current;
    const fs = gridLiveFs.promises;
    let entries;
    try {
        entries = await fs.readdir(GRID_LIVE_SECONDS_DIR, { withFileTypes: true });
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        entries = [];
    }
    const files = [...new Set(entries.filter(entry => entry.isFile())
        .map(entry => entry.name.replace(/\.gz$/, "")).filter(gridLiveSecondsName))]
        .sort((a, b) => gridLiveSecondsCompare(b, a));
    if (current?.over) files.unshift("live");
    const selected = selection ?? files[0];
    if (!selected || selected === "live" && !current?.over) return { files, selected: null, rows: [] };
    if (!files.includes(selected)) throw new Error("recording unavailable");
    const rows = selected === "live" ? current.rows : await gridLiveSecondsRead(selected);
    return { files, selected, rows: rows.slice(0, 3600).map(row => [
        row[0], row[1], row[2], row[6], row[9] ?? null, ...row.slice(10, 13)
    ]) };
}
function gridLiveSecondsCompare(a, b) {
    // The +2 occurrence comes first in the repeated Oslo hour.
    return a.slice(0, 13).localeCompare(b.slice(0, 13)) || b.localeCompare(a);
}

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
    const start = hour - GRID_LIVE_HOUR;
    try {
        const rows = await gridLiveSecondsRead(gridLiveSecondsFile(start));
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
            const budget = completed.rows.some(row => row.length === 19);
            const text = `${GRID_LIVE_SECONDS_HEADER},forceChargeTierHold${budget ? GRID_LIVE_SECONDS_BUDGET : ""}\n` +
                completed.rows.map(row => budget && row.length === 10 ? row.join(",") + ",".repeat(9)
                    : row.join(",")).join("\n") + "\n";
            if (Buffer.byteLength(text) > GRID_LIVE_SECONDS_CAP) node.warn("Grid live 1 s hourly size limit reached");
            else {
                const file = `${GRID_LIVE_SECONDS_DIR}/${gridLiveSecondsFile(completed.hour)}`;
                if (typeof gridLiveZlib !== "undefined") {
                    const exists = await fs.stat(file + ".gz").then(() => true, error => {
                        if (error.code !== "ENOENT") throw error;
                        return false;
                    });
                    if (exists) throw new Error("hourly recording already archived");
                }
                await fs.writeFile(file, text, { flag: "wx" });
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
        const open = gridLiveSecondsFile(at);
        await gridLiveRotate(GRID_LIVE_SECONDS_DIR, gridLiveCutoff(at), gridLiveSecondsName,
            name => gridLiveSecondsCompare(name, open) < 0, GRID_LIVE_SECONDS_CAP);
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
        const closeStart = gridBlockStart();
        const completed = state.current;
        state.previous = hour - completed.hour === GRID_LIVE_HOUR && completed.over ? completed : null;
        state.current = { hour, rows: [], over: false };
        if (hour > completed.hour) gridLiveSecondsPersist(state, completed, at);
        gridBlockEnd('gridLiveHourClose', closeStart);
    }
    const current = state.current;
    const second = Math.floor((at - hour) / 1000);
    const lastSecond = current.rows.at(-1)?.[0] ?? -1;
    if (second <= lastSecond) return;
    const appendStart = gridBlockStart();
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
    const plan = context.get("gridBudgetPlan");
    const budget = plan?.second === second && context.get("gridBudgetAccounting")?.hour === hour;
    current.over ||= over || budget;
    const row = [second, gridW, loadW, batteryA, batteryW, setpointW, tierW, Number(peakShaving), Number(over),
        setpointW == null ? null : Number(Boolean(setpoint.forceChargeTierHold))];
    if (budget) {
        const flags = ["MISS", "SAT", "STALE", "RISK"].reduce((mask, flag, i) =>
            mask | (Number(plan.flags.includes(flag)) << i), 0);
        row.push(plan.plannedW, context.get("gridWriteFeedback")?.[1]?.value, plan.measuredW, plan.missW,
            ...[plan.usedWh, plan.leftWh, plan.reserveWh, plan.projectedEndWh].map(wh => Math.round(wh * 1000) / 1000),
            flags);
    }
    current.rows.push(row);
    gridBlockEnd('gridLiveAppend', appendStart);
}

function gridLiveHighResolution(model) {
    const encodeStart = gridBlockStart();
    const state = context.get("gridLiveSeconds");
    const result = [state?.previous, state?.current].filter(segment => segment?.over &&
        segment.hour >= model.start && segment.hour < model.end)
        .map(({ hour, rows }) => {
            // Function-node VM globals are instance-local and are not persisted.
            const cache = globalThis.gridLivePlotCache ??= new WeakMap();
            let cached = cache.get(rows);
            if (cached && cached.count > rows.length) cached = undefined;
            const count = cached?.count ?? 0;
            let plot = cached?.plot ?? "";
            if (!cached || count !== rows.length) {
                // The recorder appends to each array; restore and rollover use new arrays.
                const suffix = [];
                for (let i = count; i < rows.length; i++) {
                    const [second, gridW, loadW, , batteryW, setpointW, tierW, peakShaving, overTier] = rows[i];
                    suffix.push([second, gridW, loadW, batteryW == null ? null : Math.round(batteryW),
                        setpointW, tierW, peakShaving, overTier].join(","));
                }
                plot += (count ? "\n" : "") + suffix.join("\n");
                cache.set(rows, { count: rows.length, plot });
            }
            return { hour, plot };
        });
    gridBlockEnd('gridLiveHighResolution', encodeStart);
    return result;
}
