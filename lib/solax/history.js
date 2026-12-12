const SOLAX_HISTORY_DAYS = 31;
let solaxHistoryClock;

function solaxHistoryDay(at) {
    solaxHistoryClock ??= new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Europe/Oslo', year: 'numeric', month: '2-digit', day: '2-digit'
    });
    return solaxHistoryClock.format(at);
}

function solaxHistoryDate(day) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
    const date = new Date(day + 'T00:00:00Z');
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? date : null;
}

function solaxHistorySample(at, status, grid, decision, previewW) {
    const sample = { at, online: status.online, stale: status.stale, mode: status.mode,
        reason: decision.reason ?? null };
    const number = value => Number.isFinite(value) ? value : null;
    const delivered = typeof solaxDeliveredW === 'undefined' ? require('./protocol').solaxDeliveredW : solaxDeliveredW;
    sample.deliveredW = number(Object.hasOwn(status, 'deliveredW') ? status.deliveredW : delivered(status));
    for (const key of ['gridV', 'gridA', 'hz', 'inverterW', 'batteryV', 'batteryA', 'batteryW',
        'soc', 'useMode', 'runMode', 'remoteMode', 'finish', 'targetW', 'realW']) sample[key] = number(status[key]);
    const support = typeof solaxSupportFields === 'undefined' ? require('./logging').solaxSupportFields : solaxSupportFields;
    return { ...sample, decisionW: number(decision.watts), previewW: number(previewW),
        ...support(grid, decision, at),
        measuredW: number(grid?.measuredW), budgetW: number(grid?.budgetW) };
}

async function solaxAppendHistory(disk, folder, sample, previousDay) {
    const day = solaxHistoryDay(sample.at);
    if (day !== previousDay) await disk.mkdir(folder, { recursive: true });
    await disk.appendFile(`${folder}/${day}.jsonl`, JSON.stringify(sample) + '\n', { mode: 0o600 });
    if (day !== previousDay) {
        const oldest = solaxHistoryDate(day);
        oldest.setUTCDate(oldest.getUTCDate() - (SOLAX_HISTORY_DAYS - 1));
        const cutoff = oldest.toISOString().slice(0, 10);
        for (const entry of await disk.readdir(folder, { withFileTypes: true })) {
            const date = entry.name.slice(0, -6);
            if (entry.isFile() && entry.name.endsWith('.jsonl') && solaxHistoryDate(date) && date < cutoff) {
                await disk.unlink(`${folder}/${entry.name}`);
            }
        }
    }
    return day;
}

async function solaxReadHistory(disk, folder, date, warn) {
    if (!solaxHistoryDate(date)) throw Error('Invalid calendar day');
    let text;
    try { text = await disk.readFile(`${folder}/${date}.jsonl`, 'utf8'); }
    catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    const points = [];
    let invalid = 0;
    const delivered = typeof solaxDeliveredW === 'undefined' ? require('./protocol').solaxDeliveredW : solaxDeliveredW;
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
            const point = JSON.parse(line);
            if (!Number.isFinite(point?.at) || solaxHistoryDay(point.at) !== date) throw Error('Invalid sample timestamp');
            // Preserve the power trace across the delivered-power history format change.
            if (!Object.hasOwn(point, 'deliveredW')) point.deliveredW = delivered(point);
            points.push(point);
        } catch { invalid++; }
    }
    if (invalid) warn(`SolaX history: skipped ${invalid} invalid sample(s) for ${date}`);
    return points;
}

if (typeof module !== 'undefined') module.exports = {
    solaxHistoryDay, solaxHistorySample, solaxAppendHistory, solaxReadHistory
};
