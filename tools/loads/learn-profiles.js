const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');

const median = values => {
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return (sorted[mid] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
};

function readGrid(text, hour) {
    const match = /^(\d{4}-\d\d-\d\d)-(\d\d)([+-]\d{1,2})$/.exec(hour);
    if (!match) throw new Error(`Invalid Oslo hour: ${hour}`);
    const start = Date.parse(`${match[1]}T${match[2]}:00:00Z`) / 1000 - 3600 * Number(match[3]);
    const [header, ...rows] = text.trim().split(/\r?\n/);
    const columns = header.split(',');
    const load = columns.indexOf('loadW');
    if (columns[0] !== 'second' || load < 0) throw new Error(`Invalid grid header: ${hour}`);
    const samples = new Map();
    for (const row of rows) {
        const fields = row.split(',');
        const offset = Number(fields[0]);
        const watts = Number(fields[load]);
        if (fields[0] && fields[load]?.trim() && Number.isInteger(offset) && offset >= 0 && offset < 3600 &&
            Number.isFinite(watts)) samples.set(offset, { second: start + offset, watts, hour });
    }
    return [...samples.values()];
}

function readHeatPump(text, localHours) {
    let start, index, rawIndex, watts;
    const samples = [];
    for (const row of text.trim().split(/\r?\n/)) {
        const match = /^#hp1 (\d{4}-\d\d-\d\d) (\d\d) cols=(.*)$/.exec(row);
        if (match) {
            start = localHours.get(`${match[1]}-${match[2]}`);
            const columns = match[3].split(',');
            index = columns.indexOf('pw');
            rawIndex = columns.indexOf('m6');
            watts = undefined;
            continue;
        }
        if (start == null || !row || row.startsWith('#')) continue;
        const fields = row.split(',');
        if (fields[index]?.trim()) watts = Number(fields[index]);
        if (index < 0 && fields[rawIndex]?.trim()) {
            // Older hp1 logs store the SA1 phase reading: 2 bytes V, 3 bytes A, then 3 bytes W.
            const phase = Buffer.from(fields[rawIndex], 'base64');
            watts = phase.length >= 8 ? phase.readUIntBE(5, 3) : undefined;
        }
        const offset = Number(fields[0]);
        if (fields[0] && Number.isInteger(offset) && offset >= 0 && offset < 3600) {
            samples.push({ second: start + offset, watts: Number.isFinite(watts) && watts >= 0 ? watts : null });
        }
    }
    return samples;
}

function subtractHeatPump(grid, heat) {
    const changes = heat.filter((sample, i) => i > 0 && sample.watts !== null && heat[i - 1].watts !== null &&
        sample.second - heat[i - 1].second <= 90 && Math.abs(sample.watts - heat[i - 1].watts) > 200);
    let index = 0, change = 0;
    return grid.map(sample => {
        while (change < changes.length && changes[change].second < sample.second - 3) change++;
        while (index + 1 < heat.length && heat[index + 1].second <= sample.second) index++;
        const last = heat[index];
        const age = last ? sample.second - last.second : Infinity;
        return { ...sample, watts: age >= 0 && age <= 90 && last.watts !== null ? sample.watts - last.watts : null,
            heatTransition: changes[change]?.second <= sample.second + 30 };
    });
}

function fillShortGaps(samples) {
    const result = [];
    let previous;
    for (const sample of samples) {
        const span = sample.second - previous?.second;
        if (span >= 2 && span <= 3 && sample.watts !== null && previous.watts !== null &&
            Math.abs(sample.watts - previous.watts) <= 150) {
            for (let i = 1; i < span; i++) {
                result.push({ second: previous.second + i, hour: previous.hour,
                    watts: previous.watts + (sample.watts - previous.watts) * i / span,
                    heatTransition: previous.heatTransition || sample.heatTransition });
            }
        }
        result.push(sample);
        previous = sample;
    }
    return result;
}

function removeBase(samples, window = 600) {
    const sorted = [];
    const queue = [];
    const lowerBound = value => {
        let low = 0, high = sorted.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            if (sorted[mid] < value) low = mid + 1;
            else high = mid;
        }
        return low;
    };
    let previous;
    return samples.map(sample => {
        if (sample.second !== previous + 1 || sample.watts === null) {
            sorted.length = queue.length = 0;
        }
        previous = sample.second;
        if (sample.watts === null) return { ...sample, base: null };
        if (queue.length === window) sorted.splice(lowerBound(queue.shift()), 1);
        sorted.splice(lowerBound(sample.watts), 0, sample.watts);
        queue.push(sample.watts);
        return { ...sample, base: sorted[Math.floor((sorted.length - 1) * 0.1)] };
    });
}

function detectEvents(samples) {
    const pulses = [];
    let open = [];
    for (let i = 3; i + 2 < samples.length; i++) {
        const before = samples[i - 3], after = samples[i + 2];
        if (after.second - before.second !== 5 || samples.slice(i - 3, i + 3).some(s => s.watts === null)) {
            open = [];
            continue;
        }
        const step = samples[i].watts - before.watts;
        if (Math.abs(step) <= 600) continue;
        const level = median(samples.slice(i, i + 3).map(s => s.watts));
        const delta = level - before.watts;
        if (Math.sign(step) * delta <= 600) continue;
        const edge = i - 2 + samples.slice(i - 2, i + 3).findIndex(s =>
            Math.sign(delta) * (s.watts - before.watts) >= Math.abs(delta) * 0.5);
        if (samples[edge].heatTransition) {
            i = edge + 2;
            continue;
        }
        open = open.filter(p => samples[edge].second - samples[p.edge].second <= 21600);
        if (delta > 600) {
            open.push({ edge, watts: delta, floor: before.watts, base: before.base });
        } else {
            const matches = open.filter(p => edge - p.edge >= 5 && Math.abs(p.watts + delta) <= p.watts * 0.22 &&
                Math.abs(level - p.floor) <= Math.max(200, p.watts * 0.18));
            if (matches.length === 1) {
                const p = matches[0];
                const region = samples.slice(p.edge, edge);
                // Hold the pre-rise baseline so a long steady load cannot become its own base load.
                const otherLoad = Math.max(0, p.floor - p.base);
                const trace = region.map(s => Math.round(Math.max(0, s.watts - p.base - otherLoad)));
                const watts = median(trace);
                if (Math.abs(watts - p.watts) <= p.watts * 0.3) {
                    pulses.push({ start: region[0].second, end: samples[edge].second, watts,
                        firstIndex: p.edge, endIndex: edge, floor: p.floor,
                        trace, hours: [...new Set(region.map(s => s.hour))] });
                }
                open = open.filter(candidate => candidate !== p);
            }
        }
        i = edge + 2;
    }
    const events = [];
    for (const pulse of pulses.sort((a, b) => a.start - b.start)) {
        const previous = events.findLast(e => pulse.start >= e.end && pulse.start - e.end <= 180 &&
            pulse.start - e.end >= 3 && pulse.start - e.end === pulse.firstIndex - e.endIndex &&
            Math.abs(e.floor - pulse.floor) <= 200 &&
            samples.slice(e.endIndex, pulse.firstIndex).every(s => s.watts !== null) &&
            Math.abs(e.watts - pulse.watts) <= e.watts * 0.15);
        if (previous) {
            previous.trace = previous.trace.concat(Array(pulse.start - previous.end).fill(0), pulse.trace);
            previous.hours = [...new Set([...previous.hours, ...pulse.hours,
                ...samples.slice(previous.endIndex, pulse.firstIndex).map(s => s.hour)])];
            previous.end = pulse.end;
            previous.endIndex = pulse.endIndex;
            previous.shape = 'cycling';
            previous.pulses++;
        } else {
            const third = Math.min(30, Math.floor(pulse.trace.length / 3));
            const ramp = median(pulse.trace.slice(0, third)) < pulse.watts * 0.8 &&
                median(pulse.trace.slice(-third)) > pulse.watts * 0.9;
            const steady = pulse.trace.filter(w => Math.abs(w - pulse.watts) <= pulse.watts * 0.25).length >=
                pulse.trace.length * 0.8;
            events.push({ ...pulse, shape: ramp ? 'ramp' : steady ? 'steady' : 'irregular', pulses: 1 });
        }
    }
    return events;
}

function label({ watts, duration, shape, pulses }) {
    const range = (value, min, max) => value >= min && value <= max;
    if (shape === 'cycling') {
        if (range(watts, 2500, 3100) && duration >= 840 && pulses >= 3) return 'oven';
        if (range(watts, 2000, 2500) && range(duration, 3600, 5400) && pulses >= 3) return 'dryer';
        if (range(watts, 1200, 2300) && range(duration, 90, 1800) && pulses >= 3) return 'hob';
        return null;
    }
    if (shape === 'ramp') {
        if (range(watts, 800, 1500) && duration >= 300) return 'ac';
        if (!(range(watts, 2150, 2450) && range(duration, 10800, 21600))) return null;
    }
    if (shape !== 'steady' && shape !== 'ramp') return null;
    if (range(watts, 2150, 2450) && range(duration, 10800, 21600)) return 'ev';
    if (range(watts, 1850, 2150) && range(duration, 1200, 3600)) return 'boiler';
    if (range(watts, 1900, 2200) && range(duration, 120, 240)) return 'kettle';
    if (range(watts, 800, 1500) && range(duration, 60, 300)) return 'microwave';
    // Washer and dishwasher heater pulses overlap; power and duration alone cannot distinguish them.
    if (range(watts, 1750, 2000) && range(duration, 301, 540)) return 'hair';
    return null;
}

function cluster(events) {
    const groups = [];
    for (const event of events) {
        const duration = event.trace.length;
        const group = groups.find(g => g.shape === event.shape && Math.abs(event.watts - g.watts) <= 0.15 * g.watts &&
            duration >= g.duration / 1.5 && duration <= g.duration * 1.5);
        if (group) group.events.push(event);
        else groups.push({ watts: event.watts, duration, shape: event.shape, events: [event] });
    }
    let unknown = 0;
    return groups.map(group => {
        const { events, shape } = group;
        const watts = Math.round(median(events.map(e => e.watts)));
        const durations = events.map(e => e.trace.length);
        const duration = Math.round(median(durations));
        const trace = Array.from({ length: duration }, (_, i) => Math.round(median(events.map(e =>
            e.trace[Math.floor(i * e.trace.length / duration)]))));
        const names = new Set(events.map(e => label({ ...e, duration: e.trace.length })));
        const name = (names.size === 1 && [...names][0]) || `unknown-${++unknown}`;
        return { name, profile: { source: 'measured', watts, measuredWatts: watts, duration, shape, trace,
            minWatts: events.reduce((min, e) => e.trace.reduce((m, w) => Math.min(m, w), min), Infinity),
            maxWatts: events.reduce((max, e) => e.trace.reduce((m, w) => Math.max(m, w), max), 0),
            minDuration: Math.min(...durations), maxDuration: Math.max(...durations),
            count: events.length, sourceHours: [...new Set(events.flatMap(e => e.hours))].sort() } };
    });
}

function readGridDirectory(gridDir, localHours) {
    const names = new Set(fs.readdirSync(gridDir, { withFileTypes: true })
        .filter(entry => entry.isFile()).map(entry => entry.name));
    const hours = new Set([...names].map(file => file.replace(/\.gz$/, ''))
        .filter(file => /^\d{4}-\d\d-\d\d-\d\d[+-]\d+\.csv$/.test(file)));
    return [...hours]
        .flatMap(file => {
            const plain = names.has(file);
            const bytes = fs.readFileSync(path.join(gridDir, plain ? file : file + '.gz'));
            const samples = readGrid((plain ? bytes : gunzipSync(bytes, { maxOutputLength: 1024 * 1024 }))
                .toString('utf8'), file.slice(0, -4));
            const hour = file.slice(0, 13);
            // A repeated Oslo hour has two grid files but only one heat-pump filename.
            localHours.set(hour, localHours.has(hour) ? null : Math.floor(samples[0]?.second / 3600) * 3600);
            return samples;
        })
        .sort((a, b) => a.second - b.second);
}

function main(gridDir, heatDir, outDir) {
    if (!gridDir || !heatDir || !outDir) throw new Error('Usage: node learn-profiles.js <grid-dir> <heatpump-dir> <output-dir>');
    const localHours = new Map();
    const grid = readGridDirectory(gridDir, localHours);
    const heat = fs.readdirSync(heatDir, { recursive: true }).filter(file => /\.csv(?:\.gz)?$/.test(file))
        .flatMap(file => {
            const bytes = fs.readFileSync(path.join(heatDir, file));
            return readHeatPump((file.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8'), localHours);
        }).sort((a, b) => a.second - b.second);
    if (!grid.length || !heat.length) throw new Error('Both grid and heat-pump samples are required');
    const corrected = subtractHeatPump(grid, heat);
    const covered = corrected.filter(sample => sample.watts !== null).length;
    if (!covered) throw new Error('No overlapping grid and heat-pump samples');
    const groups = cluster(detectEvents(removeBase(fillShortGaps(corrected))));
    fs.mkdirSync(outDir, { recursive: true });
    const selected = new Map();
    for (const { name, profile } of groups) {
        if (!selected.has(name) || selected.get(name).count < profile.count) selected.set(name, profile);
    }
    for (const [name, profile] of selected) {
        const { trace, ...stats } = profile;
        const lines = [];
        for (let i = 0; i < trace.length; i += 20) lines.push(`    ${trace.slice(i, i + 20).join(', ')}`);
        const json = `${JSON.stringify(stats, null, 2).slice(0, -2)},\n  "trace": [\n${lines.join(',\n')}\n  ]\n}\n`;
        fs.writeFileSync(path.join(outDir, `${name}.json`), json);
    }
    console.log(`Heat-pump coverage: ${covered}/${grid.length} grid samples`);
    console.table([...selected].map(([name, p]) => ({
        name, shape: p.shape, watts: p.watts, seconds: p.duration, count: p.count
    })));
}

if (require.main === module) main(...process.argv.slice(2));
module.exports = { readGrid, readGridDirectory, readHeatPump, subtractHeatPump, fillShortGaps, removeBase, detectEvents, cluster, label };
