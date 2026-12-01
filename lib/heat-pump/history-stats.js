//! Included by 38 Build heat pump history.js.
function r1(v) { return v === null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10; }
function r2(v) { return v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100; }

// ---- statistics ---------------------------------------------------------
function acc() { return { min: null, max: null, sum: 0, n: 0 }; }
function add(a, v) {
    if (v === null || v === undefined) return;
    a.min = a.min === null ? v : Math.min(a.min, v);
    a.max = a.max === null ? v : Math.max(a.max, v);
    a.sum += v; a.n++;
}
function out(a) { return { min: r1(a.min), avg: a.n ? r1(a.sum / a.n) : null, max: r1(a.max) }; }

function stats(rows) {
    const T = { outdoor: acc(), supply: acc(), ret: acc(), tank: acc() };
    let coverS = 0, runS = 0, hzRunSum = 0, starts = 0, defrost = 0, dhwS = 0, bypassS = 0;
    let wh = 0, meterS = 0, maxW = null, compWh = 0;
    let wasRun = null, wasDefrost = false, lastDefrostS = null;
    const hourly = [];
    for (let h = 0; h < 24; h++) hourly.push({ hour: h, outdoor: acc(), supply: acc(), runS: 0, wh: 0, meterS: 0, compWh: 0 });

    for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (!r.ok) { wasRun = null; continue; }
        const next = rows[i + 1];
        const dt = next ? Math.max(0, Math.min(MAX_DT, next.s - r.s)) : 30;
        const a = r.a;
        const hz = a[K['115']], amp = a[K['112']], bus = a[K['114']], fan = a[K['116']], pw = a[K.pw];
        const H = hourly[Math.min(23, Math.floor(r.s / 3600))];
        coverS += dt;
        // H2 / H7: DP 103 is not the air temperature in a defrost and DEFROST_QUIET_MIN after it
        const defrNow = fan === 0 && hz !== null && hz > 30;
        if (defrNow) lastDefrostS = r.s;
        const outOk = !defrNow && (lastDefrostS === null || r.s - lastDefrostS >= DEFROST_QUIET_MIN * 60);
        if (outOk) { add(T.outdoor, a[K['103']]); add(H.outdoor, a[K['103']]); }
        add(T.supply, a[K['102']]); add(T.ret, a[K['101']]); add(T.tank, a[K['108']]);
        add(H.supply, a[K['102']]);
        const run = hz !== null && hz > 0;
        if (run) { runS += dt; hzRunSum += hz * dt; H.runS += dt; }
        if (run && wasRun === false) starts++;
        wasRun = hz === null ? null : run;
        const defr = fan === 0 && hz !== null && hz > 30;
        if (defr && !wasDefrost) defrost++;
        wasDefrost = defr;
        if (a[K.v1] === 1) dhwS += dt;
        if (a[K.b1] === 1) bypassS += dt;
        if (pw !== null) {
            wh += pw * dt / 3600; H.wh += pw * dt / 3600; meterS += dt; H.meterS += dt;
            maxW = maxW === null ? pw : Math.max(maxW, pw);
        }
        if (amp !== null) {
            const c = compW(amp, bus) * dt / 3600;
            compWh += c; H.compWh += c;
        }
    }
    return {
        stats: {
            samples: rows.length,
            coverageH: r1(coverS / 3600),
            outdoor: out(T.outdoor), supply: out(T.supply), ret: out(T.ret), tank: out(T.tank),
            runH: r1(runS / 3600),
            runPct: coverS ? Math.round(runS / coverS * 100) : null,
            starts,
            avgHz: runS ? Math.round(hzRunSum / runS) : null,
            defrost,
            dhwH: r1(dhwS / 3600),
            bypassH: r1(bypassS / 3600),
            kwh: meterS ? r2(wh / 1000) : null,
            avgW: meterS ? Math.round(wh * 3600 / meterS) : null,
            maxW,
            meterH: r1(meterS / 3600),
            compKwh: r2(compWh / 1000)
        },
        hourly: hourly.map((h) => ({
            hour: pad(h.hour),
            outdoor: out(h.outdoor).avg,
            supply: out(h.supply).avg,
            runMin: Math.round(h.runS / 60),
            kwh: h.meterS ? r2(h.wh / 1000) : null,
            compKwh: r2(h.compWh / 1000)
        }))
    };
}
