function gridLineVoltageSample(payload, at) {
    const voltage = typeof payload === "number" || (typeof payload === "string" && payload.trim())
        ? Number(payload) : NaN;
    if (!Number.isFinite(voltage) || voltage < 180 || voltage > 260) return;
    const bucket = Math.floor(at / 10000);
    const previous = context.get("gridLineVoltage") || [];
    const samples = previous.filter(sample => sample.bucket < bucket && at - sample.at < 300000);
    samples.push({ bucket, at, voltage });
    context.set("gridLineVoltage", samples);
}

function gridLineVoltage(at, nominal, night) {
    const window = (context.get("gridLineVoltage") || []).filter(sample => at >= sample.at && at - sample.at < 300000);
    if (!window.length || at - window.at(-1).at > 60000) return { volts: nominal, measured: false };
    const values = window.map(sample => night ? clamp(sample.voltage, 200, 250) : sample.voltage).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    return { volts: values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2, measured: true };
}
