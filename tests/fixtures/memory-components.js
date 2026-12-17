'use strict';

const MIB = 1024 ** 2;

const snapshot = (minute, { pid = 10, since = 0, rss = 100, heapTotal = 40, heapUsed = 20,
    external = 20, arrayBuffers = 10, counter = minute } = {}) => ({
    at: minute * 60000, since, pid,
    memoryUsage: Object.fromEntries(Object.entries({ rss, heapTotal, heapUsed, external, arrayBuffers })
        .map(([key, value]) => [key, value * MIB])),
    nodes: [{ name: 'node', calls: counter, totalMs: counter, syncMs: counter }]
});

const hourSamples = ({ count = 13, ...options } = {}) =>
    Array.from({ length: count }, (_, i) => snapshot(i * 10, { ...options, rss: 100 + i }));

module.exports = { MIB, snapshot, hourSamples };
