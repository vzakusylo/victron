//! Telemetry, measured import integration and hour-end reporting for node 01.
const GRID_BUDGET_DIR = "/data/home/nodered/grid-control-logs/grid-hour-budget";
const GRID_BUDGET_HEADER = "hour,usedWh,allowanceWh,maxW,missSeconds,satSeconds,staleSeconds,status,reason";
const GRID_BUDGET_CHECKPOINT = `${GRID_BUDGET_DIR}/progress.json`;

function gridBudgetPoll(nowTs) {
    if (typeof dbus === "undefined") return;
    const poll = context.get("gridBudgetPoll") || {};
    if (poll.pending || nowTs - (poll.at ?? -Infinity) < 2000) return;
    const request = (poll.request ?? 0) + 1;
    context.set("gridBudgetPoll", { ...poll, request, pending: true });
    const ownedPoll = () => {
        const current = context.get("gridBudgetPoll");
        return current?.pending && current.request === request ? current : null;
    };
    const release = () => {
        const current = ownedPoll();
        if (current) context.set("gridBudgetPoll", { ...current, pending: false });
    };
    const bms = "com.victronenergy.battery.ttyACM0";
    const multi = "com.victronenergy.vebus.ttyS4";
    const system = "com.victronenergy.system";
    const fields = {
        dcl: [bms, "/Info/MaxDischargeCurrent"], allowed: [bms, "/Io/AllowToDischarge"],
        soc: [system, "/Dc/Battery/Soc"], batteryW: [system, "/Dc/Battery/Power"],
        temperature: [multi, "/Alarms/HighTemperature"], overload: [multi, "/Alarms/Overload"],
        output: [multi, "/Ac/Out/L1/P"], input: [multi, "/Ac/ActiveIn/L1/P"],
        multiA: [multi, "/Dc/0/Current"],
        minSoc: ["com.victronenergy.settings", "/Settings/CGwacs/BatteryLife/MinimumSocLimit"]
    };
    const finish = (values, failed, alreadyLogged = false) => {
        if (victronBusClosed()) return release();
        if (!ownedPoll()) return;
        if (failed && !poll.failed && !alreadyLogged) node.warn(`Grid hour budget telemetry unavailable: ${failed}`);
        context.set("gridBudgetPoll", { request, at: nowTs, pending: false, values, failed });
    };
    withGridBus(async (_, read) => Object.fromEntries(await Promise.all(
        Object.entries(fields).map(async ([key, args]) => {
            try { return [key, await read(...args)]; }
            catch (error) { return [key, error]; }
        })
    )), release).then(values => {
        const missing = Object.keys(values).filter(key => !Number.isFinite(values[key]));
        finish(values, missing.length ? missing.join(", ") : null);
    }, error => finish(null, error.message, error instanceof VictronTransportError));
}

function gridBudgetCapability(nowTs, batteryVoltage, C) {
    const poll = context.get("gridBudgetPoll");
    const age = nowTs - poll?.at;
    const values = age >= 0 && age <= C.HOUR_BUDGET_STALE_S * 1000 ? poll.values : null;
    if (!values || !Object.values(values).every(Number.isFinite) || !Number.isFinite(batteryVoltage)) {
        return { inverterMaxW: 0, saturated: false };
    }

    const { allowed, dcl, soc, minSoc, batteryW, temperature, overload, output, input, multiA } = values;
    const multiMaxW = temperature > 0 ? C.HOUR_BUDGET_WARM_W : C.HOUR_BUDGET_COLD_W;
    const inverterMaxW = allowed === 1 && soc > minSoc ? Math.max(0, Math.min(multiMaxW, dcl * batteryVoltage)) : 0;
    const saturated = overload > 0 || (inverterMaxW > 0 && (
        -batteryW >= dcl * batteryVoltage || -multiA >= dcl || output - input >= multiMaxW));
    return { inverterMaxW, saturated };
}

function gridBudgetSampleFromInputs(now, nowTs, C) {
    const arrivals = context.get("gridInputArrivals") || {};
    const read = key => {
        const age = nowTs - gridInputArrival(key, arrivals);
        return age >= 0 && age <= C.HOUR_BUDGET_STALE_S * 1000 ? gridInputValue(key) : null;
    };
    return gridBudgetSample(now, nowTs, C, {
        measuredW: read("gridPowerW"), loadW: read("acLoadPowerW"),
        writtenW: context.get("gridWriteFeedback")?.[1]?.value,
        volts: gridLineVoltage(nowTs, C.GRID_NOMINAL_VOLTAGE).volts,
        ...gridBudgetCapability(nowTs, read("batteryVoltage"), C)
    });
}

function gridBudgetFinish(hour) {
    const recording = context.get("gridLiveSeconds")?.current;
    const traceWh = recording?.hour === hour.hour
        ? recording.rows.reduce((sum, row) => sum + Math.max(0, row[12]) / 3600, 0) : null;
    const coarse = (context.get("gridLiveState")?.records || [])
        .filter(row => row.at >= hour.hour && row.at < hour.hour + 3600000 && Number.isFinite(row.gridW));
    const coarseWh = coarse.reduce((sum, row) => sum + Math.max(0, row.gridW) / 120, 0);
    const matches = value => Math.abs(hour.usedWh - value) <= Math.max(1, hour.usedWh) * 0.05;
    const verified = traceWh != null && hour.samples >= 3420 && coarse.length >= 114 &&
        matches(traceWh) && matches(coarseWh);
    const { status, reason } = checkGridHour(hour, verified);
    context.set("gridBudgetLastHour", { usedWh: hour.usedWh, allowanceWh: hour.allowanceWh, status, reason });
    const file = gridLiveSecondsFile(hour.hour);
    const month = file.slice(0, 7);
    const daily = context.get("gridBudgetMonthly") || {};
    const previous = daily[file.slice(0, 10)];
    const billedWh = hour.usedWh * hour.factor;
    if (!previous || billedWh > previous.billedWh) {
        daily[file.slice(0, 10)] = { hour: hour.hour, usedWh: hour.usedWh, allowanceWh: hour.allowanceWh,
            status, billedWh };
    }
    for (const day of Object.keys(daily)) if (!day.startsWith(month)) delete daily[day];
    context.set("gridBudgetMonthly", daily);
    if (typeof gridLiveFs !== "undefined") {
        const csv = [file.slice(0, -4), hour.usedWh.toFixed(3), hour.allowanceWh.toFixed(3), hour.maxW,
            hour.missSeconds, hour.satSeconds, hour.staleSeconds, status, reason].join(",");
        const fs = gridLiveFs.promises;
        fs.mkdir(GRID_BUDGET_DIR, { recursive: true }).then(async () => {
            const path = `${GRID_BUDGET_DIR}/${file.slice(0, 10)}.csv`;
            try { await fs.writeFile(path, `${GRID_BUDGET_HEADER}\n`, { flag: "wx" }); }
            catch (error) { if (error.code !== "EEXIST") throw error; }
            await fs.appendFile(path, `${csv}\n`);
        }).catch(error => node.warn(`Grid hour budget log failed: ${error.message}`));
    }
    if (status === "FAIL") {
        const loads = hour.topLoads.map(watts => `${Math.round(watts)} W`).join(", ");
        context.set("gridBudgetNotice", `Hour over budget: ${reason}; ${Math.round(hour.usedWh)} / ${Math.round(hour.allowanceWh)} Wh; top loads: ${loads || "unavailable"}`);
    }
}

function gridBudgetSample(now, nowTs, C, input) {
    const hour = getHourStartTs(now);
    const second = Math.floor((nowTs - hour) / 1000);
    const factor = getBillingFactor(now.getHours(), C);
    const season = buildSeasonProfile(getTariffSeason(now, C).winter, C);
    const allowanceWh = (season.tierLimitW - C.TARIFF_TIER_MARGIN_W) / factor;
    let accounting = context.get("gridBudgetAccounting");
    if (!accounting && typeof gridLiveFs !== "undefined") {
        try {
            const { progress, monthly } = JSON.parse(gridLiveFs.readFileSync(GRID_BUDGET_CHECKPOINT, "utf8"));
            if (progress?.hour === hour && Number.isInteger(progress.second) && progress.second >= 0 &&
                progress.second < second && Number.isFinite(progress.usedWh) &&
                Number.isInteger(progress.samples) && Array.isArray(progress.topLoads)) {
                accounting = progress;
                // Both endpoint samples are billed separately; only fill the missing seconds.
                const gapSeconds = second - progress.second - 1;
                if (gapSeconds > 0) {
                    const savedWatts = [progress.lastPlannedW, progress.lastWrittenW, progress.lastMeasuredW]
                        .filter(Number.isFinite);
                    const estimatedW = savedWatts.length ? Math.max(0, ...savedWatts) : input.volts * C.GRID_CURRENT_MAX_A;
                    const gapWh = gapSeconds * estimatedW / 3600;
                    accounting.usedWh += gapWh;
                    accounting.restartGapWh = (progress.restartGapWh || 0) + gapWh;
                    accounting.restartGapSeconds = (progress.restartGapSeconds || 0) + gapSeconds;
                }
            }
            if (monthly && typeof monthly === "object") context.set("gridBudgetMonthly", monthly);
        } catch (error) {
            if (error.code !== "ENOENT") node.warn(`Grid hour budget restore failed: ${error.message}`);
        }
    }
    const oldPlan = context.get("gridBudgetPlan");
    const previous = accounting?.hour === hour ? oldPlan
        : oldPlan && accounting?.hour === hour - 3600000 ? {
            ...oldPlan, second: -2, projectedAt: -Infinity, overSince: null,
            load: oldPlan.load.map(([at, watts]) => [at - 3600, watts]),
            grid: oldPlan.grid.map(([at, watts]) => [at - 3600, watts])
        } : null;
    if (accounting && accounting.hour < hour) gridBudgetFinish(accounting);
    if (accounting?.hour !== hour) accounting = { hour, allowanceWh, factor, second: -1, usedWh: 0, samples: 0,
        maxW: 0, missSeconds: 0, satSeconds: 0, staleSeconds: 0, topLoads: [] };
    if (accounting.second >= second) return previous;
    const plannerInput = { ...input, second, allowanceWh: accounting.allowanceWh,
        usedWh: accounting.usedWh + (Number.isFinite(input.measuredW) ? Math.max(0, input.measuredW) / 3600 : 0) };
    const planStart = gridBlockStart();
    const plan = planGridHour(previous, plannerInput, C, featureEnabled('perf-grid-hour-window'));
    gridBlockEnd('planGridHour', planStart);
    accounting.second = second;
    accounting.usedWh = plan.usedWh;
    accounting.lastPlannedW = plan.plannedW;
    if (Number.isFinite(input.measuredW)) accounting.lastMeasuredW = input.measuredW;
    if (Number.isFinite(input.writtenW)) accounting.lastWrittenW = input.writtenW;
    if (Number.isFinite(input.measuredW)) accounting.samples++;
    accounting.maxW = Math.max(accounting.maxW, input.measuredW || 0);
    if (Number.isFinite(input.loadW)) accounting.topLoads = [...accounting.topLoads, input.loadW]
        .sort((a, b) => b - a).slice(0, 3);
    for (const flag of ["MISS", "SAT", "STALE"]) {
        if (plan.flags.includes(flag)) accounting[`${flag.toLowerCase()}Seconds`]++;
    }
    context.set("gridBudgetAccounting", accounting);
    context.set("gridBudgetPlan", plan);
    if (typeof gridLiveFs !== "undefined" && !context.get("gridBudgetSaving") &&
        (second % 30 === 0 || second === 3599)) {
        context.set("gridBudgetSaving", true);
        const fs = gridLiveFs.promises;
        const temp = `${GRID_BUDGET_CHECKPOINT}.${nowTs}.tmp`;
        fs.mkdir(GRID_BUDGET_DIR, { recursive: true })
            .then(() => fs.writeFile(temp, JSON.stringify({
                progress: { ...accounting, lastWrittenW: context.get("gridWriteFeedback")?.[1]?.value ??
                    accounting.lastWrittenW }, monthly: context.get("gridBudgetMonthly")
            }), { flag: "wx" }))
            .then(() => fs.rename(temp, GRID_BUDGET_CHECKPOINT))
            .catch(async error => {
                node.warn(`Grid hour budget checkpoint failed: ${error.message}`);
                await fs.unlink(temp).catch(cleanup => {
                    if (cleanup.code !== "ENOENT") node.warn(`Grid hour budget checkpoint cleanup failed: ${cleanup.message}`);
                });
            }).finally(() => context.set("gridBudgetSaving", false));
    }
    return plan;
}
