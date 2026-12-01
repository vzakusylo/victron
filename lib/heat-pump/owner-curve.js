//! lib/heat-pump/owner-curve.js: owner curve request, dispatch timing and confirmation decisions.
//! Included into "40 Heat pump automations.js" by `// #include`.
function ownerCurveRequestBlock(p, pending, loaded) {
    return !validOwnerCurve(p.p23, p.p24) ? 'use whole numbers: P23 0–40, P24 1–30'
        : pending ? 'a curve apply is already in progress'
        : loaded === false ? 'settings have not loaded yet' : null;
}

function ownerCurveGroup(request) {
    const { p23, p24, run } = request;
    return { role: 'hp', dps: 133, curveGroup: { 133: p23, 134: p24 }, rule: 'owner_curve',
        cloud: 'Owner heating curve', run, text: 'owner curve SET P23 ' + p23 + ' / P24 ' + p24 };
}

function ownerCurveWriteReady(at, lastWrite) {
    return !(at - (lastWrite || 0) < OWNER_CURVE_GAP_MS);
}

function ownerCurveConfirmed(request, hp) {
    const seen = hp.dpObservedAt || {};
    return request.sentAt && seen[133] > request.sentAt && seen[134] > request.sentAt &&
        dhwMeasurement(hp.dps['133']) === request.p23 && dhwMeasurement(hp.dps['134']) === request.p24;
}
