// #libs [{"var":"flagFs","module":"fs"},{"var":"flagProcess","module":"process"}]
// #include lib/feature-flags.js
// #include lib/feature-flag-storage.js
if (msg.topic !== 'feature-flags-refresh' && msg.topic !== 'feature-flags-toggle') return null;
const now = Date.now();
function respond(error) {
    msg.payload = featureFlagReport(now);
    if (!error) return msg;
    msg.payload.error = error.message;
    return msg;
}
return msg.topic === 'feature-flags-toggle'
    ? setFeatureFlag(msg.payload, 'owner', now, msg.overrideEarly).then(() => respond(), respond)
    : respond();
