const SOLAX_WRITE_ADDRESS = 0x7c;
const SOLAX_WRITE_COUNT = 13;
const SOLAX_WIRE_LIMITS = Object.freeze({ maxW: 500, leaseS: 30 });

function solaxS16(word) { return (word << 16) >> 16; }
function solaxS32(lo, hi) { return (hi << 16) | lo; }

// The remote-control read-back is not a reliable measurement of delivered power.
function solaxDeliveredW({ inverterW, batteryW, stale }) {
    if (stale) return null;  // an old frame is no measurement of what the inverter delivers now
    if (Number.isFinite(inverterW)) return inverterW;
    return Number.isFinite(batteryW) ? -batteryW : null;
}

function solaxDecode(input, remote, holding) {
    const state = {
        gridV: input[0] / 10, gridA: input[1] / 10,
        inverterW: Number.isInteger(input[2]) ? solaxS16(input[2]) : null,
        hz: input[7] / 100, inverterC: solaxS16(input[8]), runMode: input[9],
        batteryV: input[0x14] / 10, batteryA: solaxS16(input[0x15]) / 10,
        batteryW: Number.isInteger(input[0x16]) ? solaxS16(input[0x16]) : null, soc: input[0x1c],
        bmsChargeA: input[0x24] / 10, bmsDischargeA: input[0x25] / 10,
        remoteMode: remote[0], finish: remote[1], targetW: solaxS32(remote[2], remote[3]),
        realW: solaxS32(remote[6], remote[7]), upperW: solaxS32(remote[10], remote[11]),
        lowerW: solaxS32(remote[12], remote[13]), useMode: holding[0],
        chargeMaxA: holding[5] / 10, dischargeMaxA: holding[6] / 10
    };
    return { ...state, deliveredW: solaxDeliveredW(state) };
}

function solaxRequest(fc, address, count, targetW) {
    if (fc === 3 || fc === 4) {
        if (targetW !== undefined) throw Error('SolaX write denied');
        const pdu = Buffer.alloc(5);
        pdu[0] = fc;
        pdu.writeUInt16BE(address, 1);
        pdu.writeUInt16BE(count, 3);
        return pdu;
    }
    if (fc === 6) {
        const allowed = (address === 0x00 && targetW === 2014) ||
            (address === 0x1c && (targetW === 0 || targetW === 1));
        if (count !== 1 || !allowed) throw Error('SolaX write denied');
        const pdu = Buffer.alloc(5);
        pdu[0] = fc;
        pdu.writeUInt16BE(address, 1);
        pdu.writeUInt16BE(targetW, 3);
        return pdu;
    }
    if (fc !== 16 || address !== SOLAX_WRITE_ADDRESS || count !== SOLAX_WRITE_COUNT ||
        (targetW !== null && (!Number.isInteger(targetW) || targetW < -SOLAX_WIRE_LIMITS.maxW || targetW > 0))) {
        throw Error('SolaX write denied');
    }
    const pdu = Buffer.alloc(6 + count * 2);
    pdu[0] = fc;
    pdu.writeUInt16BE(address, 1);
    pdu.writeUInt16BE(count, 3);
    pdu[5] = count * 2;
    if (targetW !== null) {
        const words = [1, 1, targetW & 0xffff, (targetW >> 16) & 0xffff, 0, 0,
            SOLAX_WIRE_LIMITS.leaseS, 0, 0, 0, 0, 0, SOLAX_WIRE_LIMITS.leaseS];
        words.forEach((word, i) => pdu.writeUInt16BE(word, 6 + i * 2));
    }
    return pdu;
}

function solaxReply(frame, id, unit, request) {
    if (frame.length < 8 || frame.readUInt16BE(0) !== id || frame.readUInt16BE(2) !== 0 ||
        frame.readUInt16BE(4) !== frame.length - 6 || frame[6] !== unit) throw Error('Invalid SolaX MBAP header');
    const fc = request[0];
    if (frame[7] === (fc | 0x80) && frame.length === 9) throw Error(`SolaX Modbus exception ${frame[8]}`);
    if (frame[7] !== fc) throw Error('SolaX function mismatch');
    if (fc === 6 || fc === 16) {
        if (frame.length !== 12 || !frame.subarray(8).equals(request.subarray(1, 5))) throw Error('Invalid SolaX write acknowledgement');
        return;
    }
    const count = request.readUInt16BE(3);
    if (frame[8] !== count * 2 || frame.length !== 9 + count * 2) throw Error('Invalid SolaX read length');
    return Array.from({ length: count }, (_, i) => frame.readUInt16BE(9 + i * 2));
}

if (typeof module !== 'undefined') module.exports = { SOLAX_WIRE_LIMITS, solaxDecode, solaxDeliveredW, solaxRequest, solaxReply };
