//! @shared
const GRID_CACHE_TOPICS = {
    "Battery SmartShunt consumed Ah": "batteryConsumedAh",
    "DC System Power": "dcPowerW",
    "PV Charger Power": "pvChargerPowerW",
    "Grid live battery current": "gridLiveCurrent"
};

function storeGridTelemetry(msg, at, store) {
    const topic = typeof msg.topic === "string" ? msg.topic : "";
    if (topic === "Grid L1 voltage") {
        gridLineVoltageSample(msg.payload, at, store);
        return;
    }
    const key = topic.endsWith(" - Battery voltage (V)") ? "batteryVoltage"
        : topic.endsWith(" - Battery current (A)") ? "gridLiveCurrent"
        : Object.hasOwn(GRID_CACHE_TOPICS, topic) ? GRID_CACHE_TOPICS[topic] : "";
    if (!key) return;
    const raw = msg.payload;
    const value = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
    if (key === "gridLiveCurrent") {
        store.set("gridLiveCurrent", Number.isFinite(value) ? { value: -value, at } : null);
        return;
    }
    if (!Number.isFinite(value)) return;
    const cache = store.get("gridSensorCache") || {};
    cache[key] = { value: key === "batteryConsumedAh" ? Math.abs(value)
        : key === "pvChargerPowerW" ? Math.max(0, value) : value, at };
    store.set("gridSensorCache", cache);
}

function gridInputValue(key) {
    const cached = flow.get("gridSensorCache")?.[key];
    return cached ? cached.value : context.get(key);
}

function gridInputArrival(key, arrivals) {
    return flow.get("gridSensorCache")?.[key]?.at ?? arrivals[key];
}
