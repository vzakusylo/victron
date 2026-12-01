'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readSource } = require('./harness');

function helpers(file, names) {
    return new Function(`return { ${names.join(', ')} };\n${readSource(file)}`)();
}

test('driver check parser preserves service status, arguments and D-Bus values', () => {
    const { parseChecks } = helpers('31 Driver checks dashboard.js', ['parseChecks']);
    assert.deepEqual(parseChecks('noise\r\n@@UPTIME 9.5\r\n@@SVC driver|state: up|ready\r\n@@ARGS 42 python driver.py\r\n@@DBUSJSON {"value":0}'), {
        ttys: [], services: [{ name: 'driver', status: 'up|ready' }], processes: [],
        args: { 42: 'python driver.py' }, logDirs: [], logDenied: [], config: [],
        configError: '', good: '', dbus: { value: 0 }, uptimeSec: 9.5
    });
    assert.match(parseChecks('@@DBUSJSON {').dbus.error, /^cannot parse D-Bus output: /);
});

test('root file listing preserves spaced paths and warning-level disk usage', () => {
    const { parseListOutput, buildDiskView } = helpers('04 Manage root files dashboard.js', ['parseListOutput', 'buildDiskView']);
    const { disk, files } = parseListOutput('@@DF\n/dev/data 1000 750 250 75% /data disk\n@@DU\n4 /logs\n@@FILES\n12\t/logs/a b.log');
    assert.deepEqual(files, [{ path: '/logs/a b.log', name: 'a b.log', size: 12 }]);
    assert.deepEqual(buildDiskView(disk, files), {
        valid: true, mount: '/data disk', usePct: 75, totalText: '1000.0 KB',
        usedText: '750.0 KB', availableText: '250.0 KB', logsText: '4.0 KB', fileCount: 1, level: 'warning'
    });
    assert.deepEqual(buildDiskView(null, files), { valid: false, logsText: '12 B', fileCount: 1 });
});

test('analytics tariff view preserves peak labels, negative headroom and season switch', () => {
    const { buildTariffView } = helpers('02 Build analytics tab model.js', ['buildTariffView']);
    assert.equal(buildTariffView({ summer: {} }), null);
    const profile = { tier: 2, tierLimitW: 5000, daySetpointW: 4900, dayCurrentA: 20,
        nightBonusPct: 10, nightSetpointW: 5300, nightCurrentA: 23, nightBillableW: 4800 };
    const view = buildTariffView({
        summer: profile, winter: profile, season: 'WINTER', tierLimitW: 5000, summerStart: '05-01',
        todayPeakHeadroomWh: -125, todayPeakHourKey: '2026-10-25T02B',
        monthTopPeaksWh: [5000, 4200], nextSeason: 'SUMMER', nextSwitchKey: '2027-05-01'
    });
    const { isWinter, tierLimitKW, todayPeakHeadroomKW, todayPeakOk, todayPeakHour, monthTop3KW, summerText, switchText } = view;
    assert.deepEqual({ isWinter, tierLimitKW, todayPeakHeadroomKW, todayPeakOk, todayPeakHour, monthTop3KW, summerText, switchText }, {
        isWinter: true, tierLimitKW: '5', todayPeakHeadroomKW: '-0.13', todayPeakOk: false,
        todayPeakHour: '02:00 B', monthTop3KW: '5.00 / 4.20',
        summerText: 'Summer from 05-01: tier 2 (\u22645 kW) | day 4900 W / 20 A | night +10% 5300 W / 23 A (billed 4800 W)',
        switchText: 'Auto: SUMMER from 2027-05-01'
    });
});
