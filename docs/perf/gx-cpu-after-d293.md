# GX controller load after d#293

On 2026-12-06, node 01 still exceeded both follow-up thresholds after d#293: **6.55 calls/s and 5.72% of one core in measured function time**. Investigate a call-rate fix separately; do not throttle control inputs blindly.

Deploy GX code run `47660318897` recorded the flow apply at **14:39:08 UTC**. The 15:04 entry was a failed health poll, not the apply. The workflow failed its health gate after applying the flow.

| UTC snapshot window | Calls (delta) | Function ms (delta) | Calls/s | ms/call | One-core equivalent |
| --- | ---: | ---: | ---: | ---: | ---: |
| 02:35:53–06:48:23, before counter reset | 93,944 | 756,738 | 6.20 | 8.06 | 5.00% |
| 06:58:23–14:29:57, before apply | 179,361 | 1,426,122 | 6.62 | 7.95 | 5.26% |
| 14:49:58–17:00:04, after apply | 51,098 | 446,355 | 6.55 | 8.74 | 5.72% |
| 14:49:58–16:10:02, after apply, hour budget off | 28,665 | 212,354 | 5.97 | 7.41 | 4.42% |
| 16:20:03–17:00:04, hour budget on | 15,133 | 197,097 | 6.30 | 13.02 | 8.21% |
| 16:30:04–17:00:04, hour budget on, first measured part of household vacuuming | 11,410 | 151,627 | 6.34 | 13.29 | 8.42% |

Rates use endpoint differences from the read-only daily perf log: calls divided by elapsed seconds, function milliseconds divided by calls, and function milliseconds divided by wall milliseconds for the one-core equivalent. This last figure is instrumented elapsed time, not OS CPU accounting. The counter regressed between 06:48 and 06:58 even though the reported `since` field did not distinguish the earlier epoch. No visible reset was seen at the apply. The interval crossing it was excluded, and the after window starts at the next snapshot to avoid measuring the deployment transition. Health-page totals span the apply and cannot answer the question on their own.

## Live host samples

The owner reported enabling hour budget at 16:14 UTC. The high house load around 16:30–17:40 UTC was real household vacuuming, not a synthetic test: house load reached 6.4 kW and was around 5 kW during the 17 UTC hour. The table only covers snapshots through 17:00:04 and excludes the interval crossing 16:14. With hour budget on, calls/s rose about 6%, while ms/call rose about 76%; the higher measured share came mainly from more time per call. Vacuuming overlaps most of the measured on window, so these measurements do not isolate the effect of hour budget. Node 01 already exceeded both thresholds in the after-apply window with hour budget off.

The owner also reported a load average of 0.65 at 15:04 UTC and 2.48 / 3.77 / 4.05 at 17:11 UTC.

| UTC request started | Load average (1 / 5 / 15 min) | Node-RED CPU (`top`) |
| --- | --- | ---: |
| 17:04:01 | 5.71 / 4.96 / 4.37 | 5% |
| 17:07:31 | 3.21 / 4.15 / 4.18 | 14% |
| 17:08:46 | 3.90 / 4.15 / 4.18 | 20% |

An SSH sample stalled, so the successful samples are not evenly spaced. The load averages are from `top` rather than a separate `uptime` command. Host load and Node-RED's instantaneous CPU are not directly comparable to the controller's elapsed-time share.

## Proposed fix and acceptance tests

The committed flow wires eight distinct D-Bus inputs directly into node 01: battery voltage, consumed Ah and current; grid CT, AC load, DC system and PV power; and VE.Bus L1 voltage. No identical type/service/path subscription was found in the flow. The 2 s control and 1 s live recorder injects account for 1.5 calls/s together; live telemetry and occasional commands share the remaining rate, but the aggregate log cannot attribute it by topic.

First measure calls by input topic in a test deployment or replay, then move telemetry ingestion out of node 01. Start with inputs shown to be cache-only: capture each sample at arrival with its timestamp, keep required peak/edge tracking on arrival, and let the existing ticks read the cache. Keep commands and safety/event-sensitive inputs immediate unless equivalence is demonstrated. Do not use a blanket debounce or drop identical samples: repeated samples can refresh freshness, and intermediate measurements can carry peaks.

Regression cases for that follow-up:

- A burst of cache-only D-Bus messages updates the cache without invoking node 01; the existing cadence and command bypass still invoke it. Assert the direct call count so this fails with today's wiring.
- A short CT or load peak followed by a lower reading before the next tick is still counted where the controller uses it; repeated identical samples refresh freshness, while a stopped stream still expires.
- Replay the same input sequence through old and new paths and compare decisions and recorder outputs, including stale inputs and a manual override between ticks. Re-measure both thresholds on GX before closing the fix.
