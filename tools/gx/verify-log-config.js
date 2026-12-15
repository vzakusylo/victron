'use strict';

const socketAddress = String.raw`(?:\[[\da-f:.%]+\]|[\w.-]+):\d+`;
const tuyaSocket = new RegExp(String.raw`^(?:Error: )?(?:Error from socket: )?connect (?:EHOSTUNREACH|ETIMEDOUT)(?: ${socketAddress})?$`, 'i');

function tuyaConnectivity(message) {
    if (/^(?:Error: )?connection timed out$/i.test(message) || tuyaSocket.test(message)) return true;
    const wrapper = /^(?:(Error from tuyaDevice\. shouldTryReconnect = true),\s*error\s*=|connectDevice\(\): An error had occurred with tuya API on connect method :)\s*(\{.*\})$/.exec(message);
    if (!wrapper) return false;
    let error;
    try { error = JSON.parse(wrapper[2]); } catch { return false; }
    const keys = Object.keys(error);
    return keys.length === 0 && Boolean(wrapper[1]) || ['EHOSTUNREACH', 'ETIMEDOUT'].includes(error.code) &&
        error.syscall === 'connect' && keys.every(key => ['code', 'syscall', 'errno', 'address', 'port'].includes(key));
}

const brokerRefusal = new RegExp(String.raw`^(?:Connection refused|(?:Error: )?connect ECONNREFUSED(?: ${socketAddress})?)$`, 'i');

module.exports = [
    // Known Tuya socket failures and reconnect wrappers; sensor reliability is tracked separately.
    { source: /^tuya-smart-device:/i,
        matches: tuyaConnectivity,
        reason: 'known: tracked by SA1-METER-HEALTH / TEMP-SENSOR-HEALTH' },
    // SolarAssistant is optional; its exact broker refusal is tracked separately from grid health.
    { source: /^mqtt[- ]broker:SolarAssistant$/i, matches: message => brokerRefusal.test(message),
        reason: 'known: tracked by SOLARASSISTANT-CONFIG-EVIDENCE' }
];
