//! @shared
//! Short-lived dbus-native-victron 0.4.13 operations.
class VictronTransportError extends Error {}

function victronBusClosed() {
    return globalThis.victronBusLifecycle?.closed === true;
}

async function withVictronBus(operation, timeoutMs, timeoutMessage, onClose) {
    // Function-node VM globals live for this instance, unlike retained node context.
    let lifecycle = globalThis.victronBusLifecycle;
    if (!lifecycle) {
        lifecycle = globalThis.victronBusLifecycle = { active: new Set(), closed: false };
        node.on('close', () => {
            lifecycle.closed = true;
            const active = [...lifecycle.active];
            lifecycle.active.clear();
            for (const abort of active) abort();
        });
    }
    if (lifecycle.closed) throw new Error('D-Bus operation cancelled: node closed');

    let rejectTransport;
    const transportFailure = new Promise((_, reject) => { rejectTransport = reject; });
    let stopped = false;
    const stop = error => {
        if (stopped) return;
        stopped = true;
        rejectTransport(error);
    };
    const onError = error => {
        if (stopped) return;
        const message = error.message || String(error);
        stop(new VictronTransportError(message));
        const now = Date.now();
        const last = context.get('victronBusWarnAt');
        if (last === undefined || now - last >= 60000) {
            context.set('victronBusWarnAt', now);
            node.warn(`D-Bus transport error: ${message}`);
        }
    };
    const onDisconnect = () => stop(new Error('D-Bus disconnected'));
    const address = env.get('DBUS_SYSTEM_BUS_ADDRESS');
    // Without a constructor callback, the driver throws asynchronous Hello errors.
    const onHello = error => { if (error) onError(error); };
    const bus = address?.startsWith('tcp:')
        ? dbus.createClient({ busAddress: address, authMethods: ['ANONYMOUS'] }, onHello) : dbus.systemBus(onHello);
    const { connection } = bus;
    const { stream } = connection;
    // The driver forwards socket errors here. Keep this handler through teardown.
    connection.on('error', onError);
    connection.on('end', onDisconnect);
    stream.on('close', onDisconnect);
    const timer = setTimeout(() => stop(new Error(timeoutMessage)), timeoutMs);
    // Abort pending authentication/replies rather than leaving a half-closed socket.
    const destroy = () => { if (!stream.destroyed) stream.destroy(); };
    const abort = () => {
        stop(new Error('D-Bus operation cancelled: node closed'));
        destroy();
        onClose?.();
    };
    lifecycle.active.add(abort);

    const alive = () => {
        if (stream.destroyed || stream.writableEnded || stream.writable === false) onDisconnect();
        return !stopped;
    };
    const call = (send, errorPrefix = '') => new Promise((resolve, reject) => {
        if (!alive()) return;
        send((error, result) => {
            if (error?.code) onError(error); // Driver write callback, not a D-Bus error reply.
            if (!alive()) return;
            if (error) reject(new Error(errorPrefix + String(error)));
            else resolve(result);
        });
    });
    try {
        return await Promise.race([transportFailure, operation(
            (request, errorPrefix) => call(cb => bus.invoke(request, cb), errorPrefix),
            () => call(cb => bus.listNames(cb))
        )]);
    } finally {
        stopped = true;
        lifecycle.active.delete(abort);
        clearTimeout(timer);
        destroy();
    }
}
