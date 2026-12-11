'use strict';

const assert = require('node:assert/strict');
const { Duplex, Writable } = require('node:stream');
const { setImmediate: nextTurn } = require('node:timers/promises');
const dbus = require('dbus-native-victron');
const { marshall } = require('dbus-native-victron/lib/message');
const { readSource } = require('../harness');

class ControlledTransport extends Duplex {
    constructor(stall) {
        super();
        this.stall = stall;
        this.requests = 0;
        this.sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
        this.sink.on('error', error => this.emit('error', error));
    }

    setNoDelay() {}
    _read() {}
    _write(chunk, _encoding, done) {
        if (chunk.toString().startsWith('AUTH ')) this.push('OK 0123456789abcdef0123456789abcdef\r\n');
        if (Buffer.isBuffer(chunk) && chunk[0] === 0x6c && ++this.requests === 2 && !this.stall) {
            setImmediate(() => {
                for (const [replySerial, signature, body] of [[1, 's', [':1.1']], [2, 'v', [['i', 42]]]]) {
                    this.push(marshall({ type: dbus.messageType.methodReturn, serial: replySerial,
                        replySerial, signature, body }));
                }
            });
        }
        done();
    }

    write(chunk, ...args) {
        if (this.stall && !this.releaseHello && Buffer.isBuffer(chunk) && chunk[0] === 0x6c) {
            // Hold the real driver's Hello write until its remote writable endpoint has ended.
            this.releaseHello = () => {
                this.sink.end();
                this.sink.write(chunk, ...args);
            };
            return true;
        }
        return super.write(chunk, ...args);
    }
}

async function main() {
    assert.equal(require('dbus-native-victron/package.json').version, '0.4.13');
    const omitCallback = process.argv.includes('--omit-hello-callback');
    const stalled = new ControlledTransport(true);
    const healthy = new ControlledTransport(false);
    const streams = [stalled, healthy];
    const createClient = dbus.createClient;
    dbus.createClient = (options, ...args) =>
        createClient({ ...options, stream: streams.shift() }, ...(omitCallback ? [] : args));

    let deadline;
    const read = new Function('dbus', 'env', 'node', 'context', 'globalThis', 'setTimeout', 'clearTimeout',
        `${readSource('lib/victron-bus.js')}\n${readSource('lib/grid/readback.js')}\nreturn readGridOutput;`)(
        dbus, { get() {} }, { on() {}, warn() {} }, new Map(), {},
        callback => { deadline = callback; }, () => {});
    const channel = { name: 'ESS', path: '/Settings/CGwacs/AcPowerSetPoint' };
    const timedOut = read(channel);
    await nextTurn();
    assert.equal(typeof stalled.releaseHello, 'function', 'the real driver queued Hello');
    deadline();
    await assert.rejects(timedOut, /D-Bus read-back timed out/);
    assert.ok(stalled.destroyed || stalled.writableEnded, 'the timed-out transport was closed');
    stalled.releaseHello();
    await nextTurn();

    assert.deepEqual(await read(channel), { value: 42 });
    assert.equal(healthy.destroyed, true);
    assert.equal(healthy.requests, 2);
    console.log('Late driver write contained; next read succeeded');
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
