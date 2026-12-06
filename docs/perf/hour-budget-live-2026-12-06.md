# Live hour-budget check — 6 December 2026

The owner enabled the hourly budget at 16:14 UTC. All observations are read-only.
Hour labels in the GX files use Oslo time (`+1`); the table uses UTC.

| Hour start (UTC) | Used / allowance (Wh) | Used | Max (W) | MISS s | SAT s | Status | Reason |
|---|---:|---:|---:|---:|---:|---|---|
| 15:00 (before enable) | 2,643 / 4,950 | 53.4% | 5,040 | 0 | 0 | PASS | — |
| 16:00 (enabled at :14) | 4,293 / 4,950 | 86.7% | 6,670 | 0 | 0 | PASS | — |
| 17:00 | 4,933 / 4,950 | 99.7% | 6,777 | 31 | 2 | PASS | — |
| 18:00 | — | — | — | — | — | Not observed | 19:00 UTC SSH timed out on LAN and Tailscale |
| 19:00 | — | — | — | — | — | Not observed | 20:00 UTC SSH timed out on LAN and Tailscale |

The owner reported the GX unreachable around 19:55 UTC. The owner ended
monitoring early and skipped the 22:00 UTC observation. No later hours were
verified.

At 16:25 UTC the dashboard projected 4,066 / 4,950 Wh (82.1%), with
694 Wh reserved. The 6,077 W ESS write and 0 A DVCC write were pending
read-back; VE.Bus was verified at 32 A. At 16:27 UTC the checkpoint showed
1,592 Wh used, 5,688 W peak, no MISS or SAT seconds, and 6,199 W written
versus 4,593 W measured. A checkpoint is not a read-back verification.
At 17:00 UTC the new-hour checkpoint showed 4,949 W written versus
4,560 W measured, with no new matching alarms in the automation log. The
preceding hour also produced a closed 1-second recording.

**Projection alert:** The closed recording confirms 492 post-enable samples
at or above 4,703 Wh (over 95% of 4,950 Wh); the first such sample at
16:32:33 UTC projected 4,711 Wh with 6,450 W written and 5,309 W measured.
The hour nevertheless closed at 86.7%. Its final sample projected 4,295 Wh
with 6,886 W written and 4,627 W measured. This is one observed recovery,
not evidence that all above-threshold projections will recover.

The 17:00 UTC hour also crossed the projection gate: its first sample
projected 6,372 Wh (128.7%), and at least 3,397 recorded samples met or
exceeded the 95% threshold. It closed just 17 Wh under the allowance.
The last sample showed 7,075 W written versus 6,756 W measured; the
18:00 UTC checkpoint showed 5,142 W written versus 6,629 W measured.
No new matching automation alarms appeared.

ESS read-back verification and actual writes per hour were not established.
The CSV captures written targets at sampling time, not individual write
events or read-back results; the full recording transfer also timed out.
The samples therefore do not establish whether tightening occurred or
whether there were write storms.

The owner confirmed that the elevated house load from about 16:30 to
17:40 UTC was vacuum cleaning: a real household load, not a synthetic test.
The owner reported up to about 6.4 kW and roughly 5 kW during the 17:00 UTC hour.

`missSeconds` and `satSeconds` in the hourly CSV count accounted samples
flagged `MISS` and `SAT`, respectively. `MISS` is a sustained positive
measured-minus-written difference above the configured threshold, not a count
of all individual excursions. `SAT` indicates that the controller could not
meet the import target within battery or inverter limits.

The automation log contained three DVCC read-back mismatches before enable
(expected 2.3/2.9/3.6 A, read 2/2/3 A). None appeared after enable in the
initial snapshot. The owner rollback is **Constants → Hourly grid budget →
0 → Save**. The observation triggers are a failed hour, a projection above
95% of allowance, or repeated alarms.

## Grid Live

The coarse daily file was still advancing after the 14:39 UTC restart; the
latest closed 1-second file at the initial check was `2026-12-06-16+1.csv`.
Both plain and gzip archives exist. #256 added gzip fallback for reads and
normalizes `.csv.gz` entries to `.csv` in the dashboard picker; the latest
closed file is plain. An empty current-hour selection can be normal before
the tier is crossed, but does not explain both panels being empty while
coarse samples and closed recordings exist. Direct browser confirmation was
blocked by the GX certificate trust error. No recorder or dashboard code
change is justified by the file inventory alone.
