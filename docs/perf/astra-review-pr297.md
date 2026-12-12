# Astra review of PR #297 (perf-attribution)

Reviewer: gpt-6.2-astra, 12 Dec 2026. All findings fixed in 39182cc and 602dd11 before merge (c1eb268).

- **High — `tools/gx/perf-baseline.js:108`.** The sampler emits `pid: p.id` rather than the PID used to read `/proc/${p.pid}/status`. The sampler uses process identities of the form `pid:starttime`, but both `validSample` and `correlate` require a positive integer PID. Real captures can therefore fail before producing any correlation; the test supplies `pid: 12` by hand. Emit `pid: Number(p.pid)` and pass a row from the actual sampler formatter through validation and correlation.

- **High — `tools/perf/wrap-node.js:97–106`.** One pending async handler keeps V8 promise hooks enabled for **every** promise in the isolate, including unrelated Node-RED traffic. A four-second Modbus wait incurs hook dispatch throughout the wait; a never-settling invocation can leave it enabled indefinitely. The fake-clock tests measure attributed time, not this cost. Use handler-local instrumentation or bounded, opt-in sampling. Benchmark unrelated promise throughput with a tracked handler suspended, against hooks off.

- **Medium — `tools/perf/wrap-node.js:7–9`, `tools/flows.js:79–81`.** Searching for the word `await` is not a handler-scope check. A comment or nested helper can turn a synchronous return into a promise, **even with profiling disabled**. The payback fixture now awaits a result it previously indexed directly, masking that distinction. Parse the expanded handler and distinguish top-level awaits from nested functions; preserve the original execution path when disabled. Test return shape and ordering, not just the resolved value.

- **Medium — `tools/perf/wrap-node.js:44–68`.** Nested execution is double-counted. If wrapped A synchronously invokes wrapped B, B records its segment, but A’s start-to-end segment also includes all of B. The overlapping-waits test suspends A before starting B, so it cannot catch this. Use a shared execution stack for both wrapper paths and pause the parent while the child runs. Test A doing 1 ms of work and calling B for 10 ms: the rows should report 1 and 10, not 11 and 10.

- **Medium — `tools/perf/wrap-node.js:50–59`, `tools/perf/correlate.js:50–68`.** Sync time is posted only when the root finishes. A handler can do 500 ms of work just before a snapshot, await I/O, and settle just after it. The tool then ranks that work in the *next* CPU window; a reset during the wait also imports pre-reset work into the new epoch. Accumulate sync time as each segment ends, keeping completed-call and elapsed counters separate. Test a snapshot and a reset between suspension and completion.

- **Low — `tests/solax-inverter.test.js:433–456`.** The timeout test supplies `4000` to `solaxClient` itself. Changing node 77’s production argument to `400` would leave it green. Initialize node 77 with a configured host and assert the timer installed by its first exchange is 4000 ms.

- **Low — `tests/solax-inverter.test.js:402–430`.** The coalescing test checks sends, but not `flow.set('solaxStatus', …)` or `node.status()`. Restoring either on every busy tick would pass while reintroducing avoidable work. Spy on all three effects: expect none on an unchanged tick and one each on the stale and offline transitions.

No direct change to node 01’s control logic, SolaX lease decisions, or synchronous settings I/O is evident in the diff. I found no demonstrated missed stale/offline send or legacy elapsed-file parsing regression.
