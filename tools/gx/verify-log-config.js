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
    return keys.length === 0 || ['EHOSTUNREACH', 'ETIMEDOUT'].includes(error.code) &&
        error.syscall === 'connect' && keys.every(key => ['code', 'syscall', 'errno', 'address', 'port'].includes(key));
}

// A truncated frame from this sensor breaks one parse; the device node logs this pair and reconnects.
// Each line is matched alone: a different error after the wrapper is still unclassified and fails.
const tuyaShortFrame = /^(?:Error from tuyaDevice\. shouldTryReconnect = true, error\s*= \{"code":"ERR_OUT_OF_RANGE"\}|RangeError \[ERR_OUT_OF_RANGE\]: The value of "offset" is out of range\. It must be >= 0 and <= 6\. Received (?:8|10))$/;

const brokerRefusal = new RegExp(String.raw`^(?:Connection refused|(?:Error: )?connect ECONNREFUSED(?: ${socketAddress})?)$`, 'i');

module.exports = [
    // Known Tuya socket failures and reconnect wrappers; sensor reliability is tracked separately.
    { source: /^tuya-smart-device:/i,
        matches: tuyaConnectivity,
        reason: 'known: tracked by SA1-METER-HEALTH / TEMP-SENSOR-HEALTH' },
    { source: /^tuya-smart-device:4-433$/, matches: message => tuyaShortFrame.test(message),
        reason: 'known: room sensor short frame, tracked by TEMP-SENSOR-HEALTH' },
    // SolarAssistant is optional; its exact broker refusal is tracked separately from grid health.
    { source: /^mqtt[- ]broker:SolarAssistant$/i, matches: message => brokerRefusal.test(message),
        reason: 'known: tracked by SOLARASSISTANT-CONFIG-EVIDENCE' }
];
