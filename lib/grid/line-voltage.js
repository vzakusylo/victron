//! @shared
function gridLineVoltageSample(payload, at, store = context) {
    const voltage = typeof payload === "number" || (typeof payload === "string" && payload.trim())
        ? Number(payload) : NaN;
    if (!Number.isFinite(voltage) || voltage < 180 || voltage > 260) return;
    const bucket = Math.floor(at / 10000);
    const previous = store.get("gridLineVoltage") || [];
    const samples = previous.filter(sample => sample.bucket < bucket && at - sample.at < 300000);
    samples.push({ bucket, at, voltage: Math.max(200, Math.min(250, voltage)) });
    store.set("gridLineVoltage", samples);
}

function gridLineVoltage(at, nominal) {
    const window = (flow.get("gridLineVoltage") || context.get("gridLineVoltage") || [])
        .filter(sample => at >= sample.at && at - sample.at < 300000);
    if (!window.length || at - window.at(-1).at > 60000) return { volts: nominal, measured: false };
    const values = window.map(sample => sample.voltage).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return { volts: values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2, measured: true };
}
