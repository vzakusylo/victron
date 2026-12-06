//! Observe import independently of control and tariff bookkeeping.
function createGridUsageMonitor(fs, dir, warn) {
    const dayFormat = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/Oslo", year: "numeric", month: "2-digit", day: "2-digit"
    });
    const dayKey = ts => dayFormat.format(ts);
    const hourMs = 3600000;
    const days = new Map();
    const dirty = new Set();
    let month, previous, nextWrite = 0, writing, rotatePending = false;

    function readDay(day) {
        const filename = `${dir}/${day}.json`;
        try {
            if (fs.statSync(filename).size > 16384) throw new Error("oversized daily file");
            const saved = JSON.parse(fs.readFileSync(filename, "utf8"));
            const valid = saved.day === day && Array.isArray(saved.hours) && saved.hours.length <= 25 &&
                saved.hours.every(row => Number.isSafeInteger(row.start) && row.start % hourMs === 0 &&
                    dayKey(row.start) === day &&
                    [row.wh, row.billedWh, row.overWh, row.aboveMs].every(x => Number.isFinite(x) && x >= 0) &&
                    row.aboveMs <= hourMs);
            if (!valid) throw new Error("invalid daily file");
            return new Map(saved.hours.map(row => [row.start, row]));
        } catch (error) {
            if (error.code !== "ENOENT") warn(`Grid usage restore failed: ${error.message}`);
            return new Map();
        }
    }

    function getDay(day) {
        if (!days.has(day)) days.set(day, readDay(day));
        return days.get(day);
    }

    function summary(day) {
        const month = day.slice(0, 7);
        const peaks = [];
        let overAllowanceHours = 0, maxOverWh = 0, aboveMs = 0;
        for (const [key, rows] of days) {
            if (!key.startsWith(month)) continue;
            let peak;
            for (const row of rows.values()) {
                if (!peak || row.billedWh > peak.billedWh) peak = row;
                if (row.overWh > 0) overAllowanceHours++;
                maxOverWh = Math.max(maxOverWh, row.overWh);
                aboveMs += row.aboveMs;
            }
            if (peak) peaks.push(peak);
        }
        return {
            month, importKWh: [...getDay(day).values()].reduce((sum, row) => sum + row.wh, 0) / 1000,
            topHours: peaks.sort((a, b) => b.billedWh - a.billedWh || a.start - b.start).slice(0, 3)
                .map(({ start, billedWh }) => ({ start, billedKWh: billedWh / 1000 })),
            overAllowanceHours, maxOverWh, minutesAboveSetpoint: aboveMs / 60000
        };
    }

    async function flush(day, snapshots, rotate) {
        const io = fs.promises;
        try {
            await io.mkdir(dir, { recursive: true });
            for (const [key, snapshot] of snapshots) {
                const file = `${dir}/${key}.json`;
                const temporary = `${file}.tmp`;
                try {
                    await io.writeFile(temporary, snapshot);
                    await io.rename(temporary, file);
                } catch (error) {
                    dirty.add(key);
                    await io.unlink(temporary).catch(cleanup => {
                        if (cleanup.code !== "ENOENT") warn(`Grid usage cleanup failed: ${cleanup.message}`);
                    });
                    throw error;
                }
            }
            if (rotate) {
                const cutoff = new Date(`${day}T12:00:00Z`);
                cutoff.setUTCDate(cutoff.getUTCDate() - 61);
                const oldest = dayKey(cutoff.getTime());
                for (const file of await io.readdir(dir, { withFileTypes: true })) {
                    if (file.isFile() && /^\d{4}-\d{2}-\d{2}\.json(?:\.tmp)?$/.test(file.name) &&
                            file.name.slice(0, 10) < oldest) await io.unlink(`${dir}/${file.name}`);
                }
            }
        } catch (error) {
            for (const key of snapshots.keys()) dirty.add(key);
            if (rotate) rotatePending = true;
            warn(`Grid usage write failed: ${error.message}`);
        }
    }

    function sample(ts, watts, setpoint, allowanceWh, factor) {
        const day = dayKey(ts);
        const nextMonth = day.slice(0, 7);
        const monthChanged = nextMonth !== month;
        if (monthChanged) {
            for (const key of days.keys()) if (!dirty.has(key) && !key.startsWith(month || nextMonth)) days.delete(key);
            month = nextMonth;
            for (let d = 1; d <= Number(day.slice(8)); d++) getDay(`${month}-${String(d).padStart(2, "0")}`);
        }
        const hour = Math.floor(ts / hourMs) * hourMs;
        const hourChanged = previous && previous.hour !== hour;
        const elapsed = previous ? ts - previous.ts : 0;
        // Don't manufacture import over a restart, stale meter reading, or clock jump.
        if (elapsed > 0 && elapsed <= 5000 && Number.isFinite(previous.watts)) {
            let start = previous.ts;
            while (start < ts) {
                const key = Math.floor(start / hourMs) * hourMs;
                const end = Math.min(key + hourMs, ts);
                const sameHour = key === previous.hour;
                const rowDay = sameHour ? previous.day : day;
                const rows = getDay(rowDay);
                const row = rows.get(key) || { start: key, wh: 0, billedWh: 0, overWh: 0, aboveMs: 0 };
                const span = end - start;
                const wh = Math.max(0, previous.watts) * span / hourMs;
                row.wh += wh;
                row.billedWh += wh * (sameHour ? previous.factor : factor);
                row.overWh = Math.max(0, row.wh - (sameHour ? previous.allowanceWh : allowanceWh));
                if (Number.isFinite(previous.setpoint) && previous.watts > Math.max(0, previous.setpoint)) {
                    row.aboveMs = Math.min(hourMs, row.aboveMs + span);
                }
                rows.set(key, row);
                dirty.add(rowDay);
                start = end;
            }
        }
        const dayChanged = !previous || previous.day !== day;
        rotatePending ||= dayChanged;
        previous = { ts, hour, day, watts, setpoint, allowanceWh, factor };
        if (writing || !hourChanged && !dayChanged && ts < nextWrite) return;
        nextWrite = ts + 30000;
        const view = summary(day);
        dirty.add(day);
        const snapshots = new Map([...dirty].map(key => {
            const hours = [...getDay(key).values()].sort((a, b) => a.start - b.start)
                .map(row => ({ ...row, importKWh: row.wh / 1000 }));
            return [key, JSON.stringify({ day: key, hours, summary: key === day ? view : summary(key) })];
        }));
        dirty.clear();
        const rotate = rotatePending;
        rotatePending = false;
        writing = flush(day, snapshots, rotate).finally(() => { writing = undefined; });
        return { view, written: writing };
    }

    return { sample };
}
