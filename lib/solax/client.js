function solaxClient(host, unit, timeoutMs, clock) {
    let socket, pending, sequence = 0, bytes = Buffer.alloc(0);
    let connectedBefore = false;
    let count = 0, maxMs = 0, timeouts = 0, reconnects = 0;
    const latencies = [];
    function finish(error, value) {
        const operation = pending;
        pending = null;
        clearTimeout(operation.timer);
        const ms = clock() - operation.started;
        latencies[count++ % 128] = ms;
        maxMs = Math.max(maxMs, ms);
        if (error?.code === 'SOLAX_TIMEOUT') timeouts++;
        if (error) operation.reject(error);
        else operation.resolve(value);
    }
    function takeStats() {
        latencies.sort((a, b) => a - b);
        const p95Ms = latencies[Math.ceil(latencies.length * 0.95) - 1];
        const stats = { count, p95Ms, maxMs: count ? maxMs : undefined, timeouts, reconnects };
        latencies.length = 0;
        count = maxMs = timeouts = reconnects = 0;
        return stats;
    }
    function close(error = Error('SolaX connection closed')) {
        const old = socket;
        socket = null;
        bytes = Buffer.alloc(0);
        if (old) old.destroy();
        if (pending) finish(error);
    }
    function exchange(request) {
        if (pending) return Promise.reject(Error('Concurrent SolaX request'));
        const id = sequence = (sequence + 1) & 0xffff;
        const frame = Buffer.alloc(7 + request.length);
        frame.writeUInt16BE(id, 0);
        frame.writeUInt16BE(request.length + 1, 4);
        frame[6] = unit;
        request.copy(frame, 7);
        return new Promise((resolve, reject) => {
            const timeout = () => close(Object.assign(Error('SolaX request timed out'), { code: 'SOLAX_TIMEOUT' }));
            pending = { resolve, reject, started: clock(), timer: setTimeout(timeout, timeoutMs), id, request };
            const receive = chunk => {
                if (socket !== current) return;
                bytes = Buffer.concat([bytes, chunk]);
                if (bytes.length < 6) return;
                const length = bytes.readUInt16BE(4);
                if (length < 2 || length > 254 || bytes.length > length + 6) return close(Error('Invalid SolaX frame size'));
                if (bytes.length < length + 6) return;
                if (!pending) return close(Error('Unsolicited SolaX reply'));
                try {
                    const value = solaxReply(bytes, pending.id, unit, pending.request);
                    bytes = Buffer.alloc(0);
                    finish(null, value);
                } catch (error) {
                    close(error);
                }
            };
            let current = socket;
            try {
                if (!socket) {
                    if (connectedBefore) reconnects++;
                    connectedBefore = true;
                    current = socket = net.createConnection({ host, port: 502 });
                    socket.on('data', receive);
                    socket.on('error', error => { if (socket === current) close(error); });
                    socket.on('close', () => { if (socket === current) close(); });
                }
                current.write(frame);
            } catch (error) {
                close(error);
            }
        });
    }
    return { exchange, close, takeStats };
}
