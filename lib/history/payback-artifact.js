const PAYBACK_ARTIFACT = '/data/home/nodered/omarchy-artifacts/omarchy-payback-history.json';
const PAYBACK_MAX_AGE_MS = 15 * 60 * 1000;
const PAYBACK_MAX_BYTES = 64 * 1024;

function validPaybackArtifact(a, now) {
    const finite = value => typeof value === 'number' && Number.isFinite(value);
    const month = value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
    const fields = (value, numbers, others) => value && typeof value === 'object' &&
        Object.keys(value).length === numbers.length + others.length &&
        numbers.every(key => Object.hasOwn(value, key) && finite(value[key])) &&
        others.every(key => Object.hasOwn(value, key));
    if (!a || a.version !== 1 || !Number.isSafeInteger(a.capturedAt) ||
        a.capturedAt > now || now - a.capturedAt > PAYBACK_MAX_AGE_MS ||
        !Number.isSafeInteger(a.hoursCount) || a.hoursCount < 0 ||
        typeof a.settingsKey !== 'string') return false;
    const c = a.calculated;
    if (!fields(c, ['daysCovered', 'costEur', 'costNok', 'saved', 'peak', 'solar', 'shift',
        'solarKWh', 'gridKWh', 'loadKWh', 'remaining', 'paidPct', 'perDay', 'perYear', 'perMonth'],
    ['firstDay', 'yearsLeft', 'payDate', 'months'])) return false;
    return typeof c.firstDay === 'string' && (c.firstDay === '' || /^\d{4}-\d{2}-\d{2}$/.test(c.firstDay)) &&
        (c.yearsLeft === null || finite(c.yearsLeft)) && (c.payDate === '' || month(c.payDate)) &&
        Array.isArray(c.months) && c.months.every((row, i) =>
            fields(row, ['days', 'daysInMonth', 'kwWith', 'kwWithout', 'tierWith', 'tierWithout',
                'peak', 'solar', 'shift', 'total', 'solarKWh', 'gridKWh', 'loadKWh'], ['month', 'current']) &&
            month(row.month) && typeof row.current === 'boolean' &&
            (i === 0 || c.months[i - 1].month > row.month));
}
