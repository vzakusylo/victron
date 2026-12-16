//! Message admission, configuration and stored input state for controller 01.
// ==========================
// TOPICS
// ==========================
const BATTERY_TOPIC = "battery-voltage";
const BATTERY_CONSUMED_AH_TOPIC = "battery-consumed-ah";
const GRID_TOPIC = "grid-power";
const AC_LOAD_TOPIC = "ac-load-power";
const MANUAL_DISCHARGE_TOPIC = "manual-discharge";
const MANUAL_DISCHARGE_STOP_VOLTAGE_TOPIC = "manual-discharge-stop-voltage";
const DC_POWER_TOPIC = "dc-power";
const PV_CHARGER_TOPIC = "pv-charger-power";
const CADENCE_TOPIC = "grid-control-tick";
const SENSOR_KEYS = {
    [BATTERY_TOPIC]: "batteryVoltage",
    [BATTERY_CONSUMED_AH_TOPIC]: "batteryConsumedAh",
    [GRID_TOPIC]: "gridPowerW",
    [AC_LOAD_TOPIC]: "acLoadPowerW",
    [DC_POWER_TOPIC]: "dcPowerW",
    [PV_CHARGER_TOPIC]: "pvChargerPowerW"
};
const VICTRON_INPUT_TOPICS = {
    "Battery SmartShunt consumed Ah": BATTERY_CONSUMED_AH_TOPIC,
    "GRID CT import power": GRID_TOPIC,
    "AC Loads power": AC_LOAD_TOPIC,
    "DC System Power": DC_POWER_TOPIC,
    "PV Charger Power": PV_CHARGER_TOPIC
};

// The unnamed voltage input prefixes its configured path label with the device's display name.
const topic = typeof msg.topic === "string" ? msg.topic : "";
const sensorTopic = topic.endsWith(" - Battery voltage (V)") ? BATTERY_TOPIC
    : Object.hasOwn(VICTRON_INPUT_TOPICS, topic) ? VICTRON_INPUT_TOPICS[topic] : topic;
const sensorKey = Object.hasOwn(SENSOR_KEYS, sensorTopic) ? SENSOR_KEYS[sensorTopic] : undefined;
if (msg.topic === "Grid live battery current" ||
        typeof msg.topic === "string" && msg.topic.endsWith(" - Battery current (A)")) {
    const raw = msg.payload;
    const current = typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : NaN;
    context.set("gridLiveCurrent", Number.isFinite(current) ? { value: -current, at: nowTs } : null);
    return gridEarlyReturn();
}
if (sensorKey) {
    const raw = msg.payload;
    if ((typeof raw !== "number" && (typeof raw !== "string" || !raw.trim())) || !Number.isFinite(Number(raw))) return gridEarlyReturn();
    msg.topic = sensorTopic;
    const value = Number(raw);
    if (sensorTopic === GRID_TOPIC || sensorTopic === AC_LOAD_TOPIC) gridLiveMaximum(sensorKey, value, nowTs);
    const stored = sensorTopic === BATTERY_CONSUMED_AH_TOPIC ? Math.abs(value)
        : sensorTopic === AC_LOAD_TOPIC || sensorTopic === PV_CHARGER_TOPIC ? Math.max(0, value) : value;
    // Coalesce repeated values, but refresh their timestamp so the next tick sees a live sensor.
    if (!Object.is(context.get(sensorKey), stored)) context.set(sensorKey, stored);
    const arrivals = context.get("gridInputArrivals") || {};
    arrivals[sensorKey] = nowTs;
    context.set("gridInputArrivals", arrivals);
    if (sensorTopic !== GRID_TOPIC) return gridEarlyReturn();
    const lastGrid = context.get("gridLastDecisionPowerW");
    if (!Number.isFinite(lastGrid) || Math.abs(value - lastGrid) <= 1000) return gridEarlyReturn();
} else if (!budgetTick && msg.topic !== CADENCE_TOPIC && msg.topic !== MANUAL_DISCHARGE_TOPIC &&
        msg.topic !== MANUAL_DISCHARGE_STOP_VOLTAGE_TOPIC) {
    return gridEarlyReturn();
}
const { constants: C, scenarioBudget } = secondConfig ?? controllerConfiguration();
const highVoltageSettings = sanitizeHighVoltageSettings(flow.get("highVoltageSettings")) || DEFAULT_HIGH_VOLTAGE_SETTINGS;

const previousWindow = context.get("activeWindow") || "none";
const batteryVoltage = Number(gridInputValue("batteryVoltage"));
const rawStoredConsumedAh = gridInputValue("batteryConsumedAh");
const consumedAhDeficit = Number.isFinite(Number(rawStoredConsumedAh)) ? Math.max(0, Number(rawStoredConsumedAh)) : Number.NaN;
// Signed CT reading (negative = export); the clamped value feeds import-Wh tracking and floors.
const storedGrid = readStoredNumber(context.get("gridPowerW"));
const hasGridPowerReading = storedGrid.has;
const storedGridPowerW = Math.max(0, storedGrid.value);
const gridPowerW = storedGridPowerW;
const gridPowerSignedW = storedGrid.value;
const storedAcLoadPowerW = Math.max(0, readStoredNumber(context.get("acLoadPowerW")).value);
const storedDc = readStoredNumber(gridInputValue("dcPowerW"));
const storedDcPowerW = storedDc.value;
const hasDcPowerReading = storedDc.has;
const storedPvChargerPowerW = Math.max(0, readStoredNumber(gridInputValue("pvChargerPowerW")).value);
// Solar generation is the PV charger power only; DC bus power stays informational.
const solarGenerationW = storedPvChargerPowerW;
const accountingPower = context.get("gridAccountingPower") || (context.get("hourBudget")
    ? { gridW: storedGridPowerW, acW: storedAcLoadPowerW, solarW: solarGenerationW }
    : { gridW: 0, acW: 0, solarW: 0 });
context.set("gridAccountingPower", { gridW: storedGridPowerW, acW: storedAcLoadPowerW, solarW: solarGenerationW });
const rawStoredManualDischargeStopVoltage = context.get("manualDischargeStopVoltage");
let manualDischargeStopVoltage = Number.isFinite(Number(rawStoredManualDischargeStopVoltage))
    ? Number(rawStoredManualDischargeStopVoltage)
    : C.MANUAL_DISCHARGE_STOP_VOLTAGE;
let manualDischarge = context.get("manualDischarge") || { active: false, startedAt: "", source: "" };
const voltageLimitActive = context.get("voltageLimitActive") || false;
const forceChargeLimiterActive = context.get("forceChargeLimiterActive") || false;
const previousGridSetpoint = Number(context.get("gridSetpoint"));
const storedExportGuard = context.get("exportGuard") || {};

// ==========================
// UPDATE STORED INPUTS
// ==========================
const incoming = Number(msg.payload);

if (msg.topic === MANUAL_DISCHARGE_TOPIC) {
    const manualCommand = parseManualDischargeCommand(msg.payload);

    if (manualCommand) {
        manualDischarge = {
            active: manualCommand.active,
            startedAt: manualCommand.active ? now.toISOString() : "",
            source: manualCommand.source || "inject"
        };
        context.set("manualDischarge", manualDischarge);
    }
}
else if (msg.topic === MANUAL_DISCHARGE_STOP_VOLTAGE_TOPIC && incoming >= 50 && incoming <= 60) {
    manualDischargeStopVoltage = incoming;
    context.set("manualDischargeStopVoltage", manualDischargeStopVoltage);
}
