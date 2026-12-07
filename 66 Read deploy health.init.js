// #include lib/perf-stalls.js
let last = __perfProcess.hrtime.bigint();
setInterval(() => {
    const next = __perfProcess.hrtime.bigint();
    recordPerfStall(__perfProcess, last, next, Date.now());
    last = next;
}, 1000);
