const fs = require('node:fs');
const path = require('node:path');
const { detectEvents, removeBase } = require('./learn-profiles');

function readCapture(csv) {
    const [header, ...lines] = csv.trim().split(/\r?\n/);
    if (header !== 'utc,gridW,loadW') throw new Error('Expected utc,gridW,loadW capture');
    return lines.map(line => {
        const [utc, , load] = line.split(',');
        if (!/^\d\d:\d\d:\d\d$/.test(utc) || !load?.trim() || !Number.isFinite(Number(load))) {
            throw new Error('Malformed kitchen capture row');
        }
        return { second: utc.split(':').reduce((s, n) => s * 60 + Number(n), 0), watts: Number(load) };
    });
}

function sampleEdges(samples) {
    return samples.slice(1).flatMap((sample, i) => {
        const span = sample.second - samples[i].second;
        const watts = sample.watts - samples[i].watts;
        return span > 0 && span <= 8 && Math.abs(watts) > 600 ? [{ second: sample.second, watts }] : [];
    });
}

function auditEdges(edges, labels, tolerance = 4) {
    const remaining = [...edges];
    return labels.map(({ name, second, sign }) => {
        let index = -1;
        let distance = tolerance + 1;
        for (let i = 0; i < remaining.length; i++) {
            const delta = Math.abs(remaining[i].second - second);
            if (delta <= tolerance && delta < distance && Math.sign(remaining[i].watts) === sign) {
                index = i;
                distance = delta;
            }
        }
        const hit = index < 0 ? null : remaining.splice(index, 1)[0];
        return { name, hit: hit !== null, watts: hit?.watts ?? null };
    });
}

function profile(samples, from, to, baseline, watts, count = 1, extra = {}) {
    const selected = samples.filter(s => s.second >= from && s.second < to);
    if (selected[0]?.second !== from || !samples.some(s => s.second === to) ||
        selected.some((s, i) => i > 0 && (s.second <= selected[i - 1].second ||
            s.second - selected[i - 1].second > 8)) || to - selected.at(-1).second > 8) {
        throw new Error(`Missing or discontinuous labelled window: ${from}–${to}`);
    }
    const trace = selected.flatMap((s, i) => Array((selected[i + 1]?.second ?? to) - s.second)
        .fill(Math.max(0, s.watts - (typeof baseline === 'function' ? baseline(s.second) : baseline))));
    return { source: 'measured-labelled', watts, measuredWatts: watts, duration: trace.length,
        minWatts: Math.min(...trace), maxWatts: Math.max(...trace), count, ...extra, trace };
}

const clock = value => 21 * 3600 + Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

function main(input, output) {
    if (!input || !output) throw new Error('Usage: node learn-kitchen.js <kitchen-capture.csv> <output-dir>');
    const samples = readCapture(fs.readFileSync(input, 'utf8'));
    const window = (from, to, base, watts, count, extra) =>
        profile(samples, clock(from), clock(to), base, watts, count, extra);
    const fixtures = {
        oven: window('22:43', '23:25', 2553, 2000),
        hob: window('32:02', '32:48', second => second < clock('32:18') ? 3731 : 2553, 1200, 2),
        microwave: window('29:32', '30:10', 2494, 1500, 2, {
            alternate: { max: window('27:40', '27:49', 2553, 2300) }
        }),
        kettle: window('31:07', '32:18', second => second < clock('31:34') ? 4023 :
            second >= clock('32:02') && second < clock('32:10') ? 3753 : 2553, 1200),
        coffee: window('30:10', '31:07', 2494, 1500)
    };
    const cycles = {
        oven: { watts: 2700, duration: 3600, heat: 720, on: 40, off: 80 },
        hob: { watts: 1800, duration: 1800, on: 30, off: 30 },
        kettle: { watts: 2150, duration: 180 },
        microwave: { watts: 1350, duration: 180, on: 10, off: 10 },
        coffee: { watts: 1500, duration: 300 }
    };
    fs.mkdirSync(output, { recursive: true });
    for (const [name, measured] of Object.entries(fixtures)) {
        // The replay envelope controls duty; repeat only the observed energized shape inside it.
        const trace = measured.trace.filter(w => w >= 0.75 * measured.watts);
        if (!trace.length) throw new Error(`No energized samples for ${name}`);
        const measuredWatts = trace.reduce((sum, w) => sum + w, 0) / trace.length;
        const fixture = { source: measured.source, ...cycles[name], measuredWatts, trace, measured };
        fs.writeFileSync(path.join(output, `${name}.json`), `${JSON.stringify(fixture, null, 2)}\n`);
    }
    const labels = [
        ['Oven on', '22:43', 1], ['Three burners on', '23:55', 1], ['Microwave max on', '26:38', 1],
        ['Burners off', '27:40', -1], ['Microwave max off', '27:49', -1], ['Unknown load on', '28:46', 1],
        ['Microwave run on', '29:32', 1], ['Microwave run off', '30:10', -1], ['Coffee on', '30:10', 1],
        ['Kettle on', '31:07', 1], ['One burner on', '32:02', 1], ['Kettle off', '32:18', -1],
        ['Approximate microwave on', '33:00', 1], ['Approximate hob off', '34:00', -1]
    ].map(([name, time, sign]) => ({ name, second: clock(time), sign }));
    console.log(`Strict 1 s detector: ${detectEvents(removeBase(samples)).length} complete events on native samples`);
    console.table(auditEdges(sampleEdges(samples), labels));
}

if (require.main === module) main(...process.argv.slice(2));
module.exports = { readCapture, sampleEdges, auditEdges, profile };
