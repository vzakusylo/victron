//! Included by 50 Devices model.js.
function parseDeviceRead(text) {
    let dbusOut = null, mode = '';
    const txt = { LAST: '', META: '', POLL: '', CLOUD: '', VISIBILITY: '', ROOM_EXCLUSIONS: '' };
    for (const line of String(text || '').split(/\r?\n/)) {
        if (line.startsWith('@@DBUSJSON ')) {
            try { dbusOut = JSON.parse(line.slice(11)); } catch (e) { dbusOut = { error: 'bad D-Bus output' }; }
            mode = '';
            continue;
        }
        if (/^@@(LAST|META|POLL|CLOUD|VISIBILITY|ROOM_EXCLUSIONS)$/.test(line)) { mode = line.slice(2); continue; }
        if (mode) txt[mode] += line;
    }
    let invalidMeta = false;
    const json = (s, isMeta) => {
        if (!s.trim()) return {};
        try { return JSON.parse(s); } catch (e) {
            if (isMeta) invalidMeta = true;
            return {};
        }
    };
    const meta = json(txt.META, true) || {};
    return { last: json(txt.LAST), meta, invalidMeta, poll: json(txt.POLL), cloud: json(txt.CLOUD).devices || {},
        visibility: json(txt.VISIBILITY)?.hidden, roomExclusions: json(txt.ROOM_EXCLUSIONS),
        dbus: dbusOut || { error: 'no D-Bus output' } };
}
