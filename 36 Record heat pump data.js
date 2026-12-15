// ==========================
// LOGIC SUMMARY / CHANGE NOTES
// ==========================
// Sync rule:
// - `36 Record heat pump data.js` and the embedded `func` for "Record heat pump data"
//   in `flows.json` must always stay synchronized.
// Purpose:
// - READ-ONLY recorder: every 30 s stores ALL data points of the heat pump, the boiler valve
//   relay and the bypass relay (flow.heatPump, written by "Heat pump state", 34) in a compact
//   hourly file on the GX. The previous hour's file is gzipped when the hour changes.
// Input:
// - any msg (inject "Heat pump log tick (30 s)")
// Output (2):
// - output 1 -> file node "Append heat pump data" (append, msg.filename, createDir)
// - output 2 -> exec node "Compress heat pump hours" (`sh -c <payload>`): gzip every *.csv
//   except the current hour — sent on a new hour and on the first run after a restart
// Files:
// - /data/home/nodered/grid-control-logs/heatpump/YYYY-MM-DD/HH.csv     (current hour, plain)
// - /data/home/nodered/grid-control-logs/heatpump/YYYY-MM-DD/HH.csv.gz  (finished hours)
//   Local date / hour of the GX.
// Format "hp1" (delta CSV, one file = one hour):
//   #hp1 2026-11-08 00 cols=t,st,1,2,5,15,101,...,v1,b1
//   0,CEC,1,mute,heat,0,29,33,-3,32,...        <- keyframe: every column
//   30,,,,,,,34                                <- delta: only changed columns, rest empty
//   60
//   - A line starting with `#hp1` starts a section: it names the date, hour and the column
//     list. A new section (header + keyframe) is written at the start of every file, after a
//     Node-RED restart / deploy and whenever a new DP appears.
//   - t   = seconds since the start of the hour (0…3599)
//   - st  = connection state of heat pump / valve / bypass / power meter / accumulator sensor /
//           exchange plate sensor, one letter each:
//           C connected, N connecting, D disconnected, E error, U unknown, S stale (> 180 s
//           without data while "connected"). Files written before d#121 have 3 letters.
//   - columns `1`, `2`, … = heat pump DP ids; `v<dp>` = valve relay DPs; `b<dp>` = bypass DPs;
//     `m<dp>` = SA1 power meter DPs; `pw` = decoded heat pump power in W (from the meter);
//     `a<key>` / `x<key>` = accumulator / exchange plate cloud sensors (temp, hum, bat)
//   - empty field = same value as the previous row of the section (or not received yet in
//     the keyframe); trailing empty fields are dropped, so an unchanged row is just `t`
//   - values: numbers as sent by the device, booleans 1 / 0, text as is (`,` → `;`)
//   Decode: `node tools/heatpump-decode.js HH.csv[.gz]` → one full CSV row per sample.
// Size (measured on test data, 40 DPs): ~5–10 KB per hour plain, ~1–2 KB per hour gzipped
//   → about 30–50 KB per day, 15–20 MB per year.
// Change notes:
// 1. Initial version (d#114): one text line every 30 s to heatpump-YYYY-MM-DD.log.
// 2. Replaced by the compact hourly "hp1" delta CSV with all DPs + gzip of finished hours (d#120).
// 3. SA1 power meter (d#121): meter DPs as `m<dp>`, decoded power as `pw`, 4th state letter.
//    Read back by "Heat pump command" (37) + "Build heat pump history" (38) for the history page.
// 5. d#134: battery sensors (acc, plate) count as stale only after 24 h (they report on change).
// 6. H11 / H13: column `idl` = idle cause code (0 = none; the codes of IDLE_CAUSES in lib/heat-pump/idle.js,
//    never renumbered) while the compressor is idle, from flow.dhwView.idle when fresh (≤ 2 min);
//    column `mk` = marker text on the first row after a node start / deploy ('node start d#N'), '-' otherwise.
//    38 reads both: idle segments with their cause, and the reason of a gap in the records.
//    Older files have neither column.
// 4. Cloud sensors (d#132): Accumulator tank temp as `atemp` / `ahum` / `abat`, Exchange plate as
//    `xtemp` / `xhum` / `xbat` (from 44 via 34); state letters 5 and 6. Files before d#132
//    have 4 letters.
// ==========================

const BASE_DIR = '/data/home/nodered/grid-control-logs/heatpump';
// #include lib/feature-flags.js
const STALE_MS = 180 * 1000;
// battery sensors report only on a change or every 40 min (d#134): stale after 24 h
const SLEEPY_STALE_MS = 24 * 3600 * 1000;
const SLEEPY = ['acc', 'plate'];
const ROLES = [['hp', ''], ['valve', 'v'], ['bypass', 'b'], ['meter', 'm'], ['acc', 'a'], ['plate', 'x']];
const STATE_LETTER = { CONNECTED: 'C', CONNECTING: 'N', DISCONNECTED: 'D', ERROR: 'E', UNKNOWN: 'U' };
const H9_COLS = ['dhw_blocked_at', 'dhw_blocked_why', 'dhw_restore_valve', 'dhw_restore_curve', 'dhw_restore_dp2'];

function pad(n) { return String(n).padStart(2, '0'); }

function cell(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
    if (typeof value === 'object') return JSON.stringify(value).replace(/[,\r\n]/g, ';');
    return String(value).replace(/[,\r\n]/g, ';');
}

function dpSort(a, b) {
    const na = Number(a), nb = Number(b);
    if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
    return String(a).localeCompare(String(b));
}

const st = flow.get('heatPump');
if (!st || !st.hp) {
    node.status({ fill: 'grey', shape: 'ring', text: 'no heat pump data yet' });
    return null;
}

const now = new Date();
const nowMs = now.getTime();
const dayKey = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
const hourKey = dayKey + ' ' + pad(now.getHours());
const t = now.getMinutes() * 60 + now.getSeconds();
const filename = BASE_DIR + '/' + dayKey + '/' + pad(now.getHours()) + '.csv';

// Current values of every DP of every device, as cells
const values = {};
ROLES.forEach(([role, prefix]) => {
    const dev = st[role];
    if (!dev || !dev.dps) return;
    Object.keys(dev.dps).sort(dpSort).forEach((dp) => { values[prefix + dp] = cell(dev.dps[dp]); });
});
// Decoded heat pump power from the SA1 meter (W), only while the meter data is fresh
const meter = st.meter;
if (meter && meter.reading && meter.reading.powerW !== null && meter.reading.powerW !== undefined
    && meter.lastData && nowMs - meter.lastData <= STALE_MS) {
    values.pw = cell(meter.reading.powerW);
}
const motion = flow.get('bathroomMotion') || {};
values.motion_state = cell(motion.value || 'unknown');
values.motion_report_ms = cell(motion.t || 0);
values.motion_at_ms = cell(motion.lastMotionAt || 0);
values.motion_source = cell(motion.source || '');
const dhwView = flow.get('dhwView') || {};
const shower = dhwView.shower;
// Empty delta cells mean unchanged, so a cleared measurement needs a real token.
values.shower_drop_c = shower && Number.isFinite(shower.dropC) ? cell(shower.dropC) : 'unknown';
if (shower) {
    values.shower_control_ms = cell(dhwView.at || 0);
    values.shower_state = cell(shower.state);
    values.shower_force = cell(shower.enabled);
    values.shower_demand = cell(shower.requested);
    values.shower_expected_ms = cell(shower.expectedAt || 0);
}

// idle cause code for the history event lane (always a number: an empty delta cell means "unchanged")
values.idl = dhwView.at && nowMs - dhwView.at <= 2 * 60 * 1000 && dhwView.idle && dhwView.idle.active ? cell(Number(dhwView.idle.code) || 0) : '0';
// marker: the recorder context is empty only after a node start / deploy; '-' clears the delta cell
const dLabel = String(env.get('NR_FLOW_NAME') || '').match(/d#\d+/);
values.mk = context.get('rec') ? '-' : 'node start' + (dLabel ? ' ' + dLabel[0] : '');

const stateLetters = ROLES.map(([role]) => {
    const dev = st[role];
    if (!dev) return 'U';
    const letter = STATE_LETTER[dev.state] || 'U';
    if (letter === 'C' && (!dev.lastData || nowMs - dev.lastData > (SLEEPY.includes(role) ? SLEEPY_STALE_MS : STALE_MS))) return 'S';
    return letter;
}).join('');

const rec = context.get('rec') || {};
const sameSection = rec.file === filename && Array.isArray(rec.cols) && rec.cols.length > 0;
const naturalSection = !sameSection || Object.keys(values).some(k => !rec.cols.includes(k));
const previousGaps = rec.recordGaps === true;
let recordGaps = featureEnabled('h9-history-gaps');
// Master context tracks observed values, not the values retained by sparse deltas.
if (recordGaps && !previousGaps && !naturalSection && !rec.carried) {
    recordGaps = false;
}
if (recordGaps) {
    const fresh = dhwView.at && nowMs - dhwView.at <= 2 * 60 * 1000;
    const blocked = fresh && dhwView.blocked;
    const restore = fresh && dhwView.restore;
    values.dhw_blocked_at = cell(blocked?.at ?? '-');
    values.dhw_blocked_why = cell(blocked?.why || '-');
    values.dhw_restore_valve = cell(restore?.valve || '-');
    values.dhw_restore_curve = cell(restore?.curve || '-');
    values.dhw_restore_dp2 = cell(restore?.dp2 || '-');
}
const outputs = [null, null];
const lines = [];

// New hour (or first run after a restart / deploy) -> gzip every finished hour file.
// Catches hours left plain by a restart too. Paths contain only digits, '-' and '/',
// so the single-quoted sh -c script is safe.
if (rec.file !== filename) {
    const script = 'find ' + BASE_DIR + ' -name "*.csv" ! -path "' + filename + '" -exec gzip -f {} + 2>/dev/null; echo done';
    outputs[1] = { payload: "'" + script + "'", topic: 'gzip' };
}

// Column list: keep the order of the running section, append new DPs at the end
let cols = rec.file === filename && Array.isArray(rec.cols) ? rec.cols.slice() : [];
let newSection = rec.file !== filename || cols.length === 0;
if (!recordGaps && rec.recordGaps === true && cols.length) {
    cols = cols.filter(k => !H9_COLS.includes(k));
    newSection = true;
}
Object.keys(values).forEach((k) => {
    if (!cols.includes(k)) { cols.push(k); newSection = true; }
});

let row;
if (newSection) {
    lines.push('#hp1 ' + hourKey + ' cols=t,st,' + cols.join(','));
    const carry = !naturalSection && recordGaps !== previousGaps ? rec.carried : null;
    row = [String(t), stateLetters].concat(cols.map(k => values[k] || carry?.[k] || ''));
} else {
    const prev = rec.last || {};
    row = [String(t), stateLetters === rec.lastSt ? '' : stateLetters]
        .concat(cols.map((k) => (values[k] !== undefined && values[k] !== prev[k] ? values[k] : '')));
}
while (row.length > 1 && row[row.length - 1] === '') row.pop();
lines.push(row.join(','));

const carried = newSection ? {} : rec.carried;
if (carried) for (let i = 0; i < row.length - 2; i++) {
    if (row[i + 2]) carried[cols[i]] = row[i + 2];
}
context.set('rec', { file: filename, cols, last: values, lastSt: stateLetters,
    ...(carried && { carried }), ...(recordGaps && { recordGaps }) });

outputs[0] = { filename, payload: lines.join('\n') + '\n' };
node.status({ fill: 'green', shape: 'dot', text: `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${stateLetters} ${cols.length} cols → ${dayKey}/${pad(now.getHours())}.csv` });
return outputs;
