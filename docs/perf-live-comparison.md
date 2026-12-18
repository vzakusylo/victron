# Offline live-performance comparison

`tools/perf/compare-live.js` compares sanitized exports from two live observation windows. It is offline: it does not
connect to the GX or Omarchy, read local secrets, or change flags. Keep raw exports outside the repository. Commit
only this tool, synthetic tests, and sanitized aggregate results.

```powershell
node tools/perf/compare-live.js BEFORE.json AFTER.json
```

The CLI prints the comparison JSON and exits nonzero if either window is rejected. Valid captures with missing optional
evidence still exit successfully and report `INCONCLUSIVE`; malformed or unreadable input reports an error on stderr.

CLI input files are limited to 16 MiB and must be regular files; reads are capped independently of initial file size.
Invalid UTF-8 and duplicate JSON object keys are rejected. JSON nesting is limited to 64 containers, total JSON
arrays and objects to 200,000, and the parser rejects more than 4,000,000 JSON values and object keys. The total
container cap bounds materialized heap use when both parsed captures are retained for comparison. Each capture is limited to 100,000 performance rows, 250,000
total distribution observations, 250,000 rolling stall observations, 256 feature flags with IDs at most 80 characters,
1,000 intervening revisions and five distinct confounders. Revision labels must be safely representable positive
integers. Percentile series are sorted once per metric.

Each input is one UTF-8 JSON object with `schemaVersion: 1`, `window`, and `samples`. The `window` fields are:

| Field | Meaning |
|---|---|
| `from`, `to` | UTC timestamps with whole seconds or exactly three fractional digits (`Z`); bounds for the declared observation window |
| `revision` | `{ "sha": "<40 lowercase hex>", "d": "d#312", "i": "i#...", "verified": true }`; SHA and versions must be verified against live identity and the successful apply record |
| `revision.post298Verified`, `revision.post298EvidenceSha` | On the after revision, verify through release or ancestry evidence that it contains #298; provide the verified 40-character evidence commit SHA. A higher d# alone is not proof |
| `revisionVerified`, `revisionSamples` | Exporter attests the same applied revision for every included poll; count those polls, with at least one attested revision poll per performance sample |
| `flagsVerified`, `flagSamples`, `flags` | Exporter attests persisted journal/runtime agreement for the complete window; count those polls, with at least one attested flag poll per performance sample. `flags` maps flag IDs to booleans and must include `grid-stage-timing` and `perf-output-stage-reuse` |
| `expectedSampleIntervalSeconds` | Expected performance-snapshot polling interval, as a positive integer no greater than 900 seconds |
| `workloadFrom`, `workloadTo` | Bounds over which viewer and over-tier aggregates were measured; both must be inside the declared window, and totals cannot exceed this interval. Both must match the first and last performance sample timestamps for acceptance matching |
| `viewerSeconds` | Seconds with a dashboard viewer in the workload evidence interval |
| `hourBudgetMode` | `enabled` or `disabled` |
| `overTierSeconds`, `overTierCoverageSeconds` | Seconds over tier and seconds with valid tier/load coverage in the workload evidence interval, respectively |
| `interveningRevisions` | Optional array of intervening 40-character commit SHAs known between the two window revisions |
| `confounders` | Optional IDs from `known-revision-changes`, `viewer-activity`, `hour-budget`, `call-rate`, `over-tier` |

Each `samples` row is a timestamped cumulative snapshot. Required fields are `at`, `since`, `pid`, and positive
`rssBytes`. Optional cumulative series, when supplied, must exist on every row:

| Field | Meaning / unit |
|---|---|
| `controller.calls`, `controller.syncMs` | Node 01 cumulative calls and synchronous milliseconds; synchronous work cannot exceed elapsed wall time in any adjacent-snapshot interval or across any observed cumulative span (1 ms clock-rounding tolerance). Every cumulative sync counter must also fit the process age at its snapshot, even when calls have already occurred. When complete or one-short cadence evidence constrains calls to a shorter poll span, sync work must also fit that span |
| `encoder.publications`, `encoder.syncMs` | `gridLiveHighResolution` cumulative calls and synchronous milliseconds; sync work cannot exceed elapsed wall time across any observed cumulative span, and every cumulative sync counter must fit process age at its snapshot (1 ms tolerance), even when publications have already occurred. An initial sync counter above 1 ms also requires at least one publication |
| `cpu.totalTicks`, `cpu.idleTicks` | Cumulative host CPU ticks from the same counter source |
| `nodeErrors`, `fatalErrors` | Cumulative timestamped Node-RED error/fatal counts; each metric is reported independently and no log text is included |
| `stallCount` | Cumulative event-loop stall count |
| `stalls` | Optional rolling recent events `{ "at": "...Z", "delayMs": number }`; repeated copies across snapshots are deduplicated by timestamp and duration, pre-window history is ignored, and events later than their containing snapshot are rejected. Rolling-event metrics are available when every sample supplies an array, independently of `stallCount`; without the cumulative counter, whether the rolling list is capped is unknown |

`events.controllerExecutionMs` is an optional chronological array of
`{ "at": "...Z", "durationMs": number }` per-call observations, timestamped at call completion and wholly within the
measured span;
`events.eventLoopDelayMs` is an optional array of individual nonnegative millisecond delay observations. Controller
execution values are distinct per-call observations of the same synchronous execution scope as `controller.syncMs`.
Chronologically ordered execution observations cannot overlap beyond a single 1 ms timestamp-rounding range,
even when cadence observations are unavailable; each rounded completion timestamp admits at most ±0.5 ms when
checking whether the full sequence can fit a serial schedule. An unmatched execution must fit after the latest cadence
completion definitely more than 1 ms before it, allowing the combined 1 ms timestamp-rounding uncertainty; a nearer
ambiguous completion does not hide an earlier definite completion;
equal-rounded completion ties remain subject to the cadence and call-order checks below.
At the opening sample, an execution is feasible only if its latest rounded completion can contain its full duration
after the window starts. Each execution must start within the measured span and, when matched to an interval, must
fit both that call's control-interval duration and the interval's overlap with its assigned poll, with a 1 ms
tolerance. A partial series
may leave an execution unmatched at an equal rounded timestamp; it is treated as a possible distinct call only when
ordering, poll call counts and sync-ms budgets allow it. A standalone execution's full duration must also fit from its
assigned poll's start through its latest feasible rounded completion; a boundary timestamp cannot charge work from
before that poll to it. An unmatched completion definitely inside a supplied cadence
interval contradicts that interval's implied preceding call, with a 1 ms allowance for timestamp rounding.
Within a tied completion group, the sum of distinct call durations after the longest call must fit within 1 ms.
The inferred first-call timestamp in a one-short series is calculated relative to the first sample; its plus/minus
0.5 ms range is narrowed by every later cadence completion before poll assignment. For complete and one-short series,
the same common timestamp adjustment narrows every recorded completion at a poll boundary, and each completion's
feasible side must agree with the poll assigned by the cumulative call counters; all assignments, including the
inferred first call, must share one common feasible adjustment. Boundary execution tie-breaking also
checks the cadence interval's overlap clipped to the candidate poll and the capacity left for unobserved work after
the candidate assignment, not only its total duration or sync budget. An execution matched to that call
must have an intersecting rounded timestamp range within the assigned poll, and its duration fits only the cadence
capacity remaining from that poll's start to its latest feasible completion. Counters constrain which side of a poll
boundary can contain it. Complete-series predecessor constraints further narrow the shared adjustment to keep the
predecessor between process birth (after initial cumulative sync work) and the first sample before any poll capacity
is calculated. A one-short series that cannot place its inferred opening predecessor within its timestamp and poll
capacity constraints is downgraded to partial evidence; the constrained predecessor still counts against the poll
capacities when its rounded range is unambiguous. Poll capacities for complete and one-short evidence use one shared
feasible timestamp adjustment,
not raw rounded times or independent per-poll allowances; total controller sync time must also fit the
aggregate cadence capacity within one 1 ms tolerance, even when a tied execution assignment is unknown. With complete
or one-short cadence evidence, sync time left after observed executions must fit within the summed measured cadence
intervals for calls without execution observations. Execution durations are accumulated with compensation before
per-poll and boundary-prefix capacity checks. Each
interval's capacity is intersected with its assigned poll, and pre-window time does not count. At a poll boundary,
timestamped calls retain chronological order and may be split only at a sequence prefix; execution and cadence evidence use the same
call assignment and sync-ms budget. In each poll interval execution count cannot exceed the call delta and its
duration sum cannot exceed the cumulative sync-ms delta by more than 1 ms. Cumulative sync-minus-execution residuals
are also checked over every contiguous span, with only one 1 ms allowance per span, so rounding error cannot accrue
across polls and disappear in a later poll. Spans whose execution observations cover every call must agree in both
directions within that same tolerance; partially observed spans may contain additional unobserved sync work.
Inconsistent controller observations are reported and prevent a verdict.
In a partial cadence series, any poll whose call delta is fully accounted for by assigned cadence intervals is also
checked against that poll's measured cadence capacity; missing intervals in other polls cannot hide a local overrun.
`events.controlIntervalMs` is a chronological array of
`{ "at": "...Z", "durationMs": number }` records, where `at` is the event time for the completed call interval. It
must include exactly one record per controller call, or one fewer when
the first call has no preceding interval. A complete series requires a nonzero initial call counter to account for
the first interval's predecessor. In complete series, that predecessor must be feasible relative to process start
plus the initial cumulative controller sync time, after applying the same shared timestamp adjustment as the recorded
completions. The control interval p95 is available only for a complete distribution, or a one-short distribution
when the initial controller call counter is zero; with a nonzero initial counter, the missing observation could
change the percentile. An empty cadence array with zero calls is an idle capture, not complete cadence evidence, and
its p95 is unavailable. Every
supplied interval start must also fall after process birth, including in partial series, before coverage is clipped.
For a partial series, a predecessor definitely before the opening sample must also be no earlier than process birth
plus the opening cumulative sync time, with the same 1 ms clock-rounding tolerance.
Complete and one-short series must track completion-time separation within 1 ms at timestamp precision, requiring the spread
between the minimum and maximum cumulative residual to stay within 1 ms (so alternating rounding errors cannot
accumulate). A nominally one-short series with a larger residual spread is treated as partial evidence, not as a proven
opening-only omission. Partial series may have residual increases from omitted intervals, but residuals cannot decrease by more
than 1 ms from their prior maximum. A poll wholly inside a supplied cadence interval cannot contain a positive call delta,
because no completion can occur there. In a partial series, the first interval's inferred predecessor call must be
accounted for by cumulative calls whenever its rounded start is definitely after the first performance sample. If
the initial call counter is zero and the opening predecessor's rounded start can be at or after the first sample,
that predecessor consumes first-poll call capacity even when its timestamp range straddles the sample boundary.
Every distinct partial-interval predecessor definitely inside the measured span also consumes its poll's call
capacity, unless its rounded timestamp coincides with an already-accounted cadence or execution completion. When
such a predecessor is reconciled with a completion, the completion must precede that interval, have an overlapping
rounded timestamp range, and admit the same poll assignment; execution completions must also fit that poll's call
and sync budgets. A zero-duration interval cannot reuse its own completion as its predecessor. When such a
predecessor shares a poll boundary with other completions and their order is ambiguous, execution assignment is left
unverified rather than guessed, but only after mandatory adjacent-poll call and sync capacity checks.
Equal-time execution-to-cadence searches have a bounded candidate-check budget; if an unusually large ambiguous group
exceeds it, affected execution assignments remain unverified and cannot support a matched verdict. The diagnostic
requests completion identifiers or higher-resolution timestamps for an exhausted tie search, rather than asking for
counters already included in the capture.
Full series reconcile cumulative records with
cumulative call deltas at every poll; events timestamped exactly at a poll, including the opening sample, may be counted
on either side of that boundary, within the adjacent poll call capacities. A one-short series is accepted only when the
first record's inferred preceding call falls inside the measured span and reconciles at each poll. If that opening-only
omission is infeasible, the matching observation count is not proof of where a row was omitted, so the series is retried
as partial evidence. Partial series cannot report
more interior completions in any poll interval than the call delta for that interval; exact-boundary completions
must fit the residual call capacity of the adjacent intervals.
Per-poll duration sums may exceed elapsed time by no more than the longest single interval crossing that boundary
plus 1 ms. Only interval time inside the measured window counts toward coverage: any duration before the first
snapshot is clipped after applying the shared timestamp adjustment for complete and one-short cadence series. The
measured duration must cover at least 90% of elapsed milliseconds and may exceed that
span by at most 1 ms; the inclusive 90% threshold uses a machine-precision allowance for floating-point summation,
not a relaxed measurement threshold. A known overrun is inconsistent evidence. This rejects sparse, impossible and
high-rate zero-duration cadence evidence. Controller execution and event-loop delay percentiles are explicitly
**observed-sample statistics**, not whole-window percentiles unless their source coverage is independently
established. Do not reconstruct per-call execution percentiles from snapshot averages.
An absent or undersampled series is reported as unavailable, with the exact required supplemental evidence; it does
not silently become zero. Controller percentiles use the nearest-rank method (`ceil(p × n)`).

All rates use actual elapsed seconds between the first and last valid performance snapshots, not the declared window
duration or a nominal sampling interval. Calls/s and sync ms/s use cumulative endpoint deltas; mean sync ms/call is
the sync-ms delta divided by call delta. Encoder ms/publication and encoder ms/s are separate from Node 01 totals.
CPU busy percentage is `100 × (delta total ticks − delta idle ticks) / delta total ticks`; each adjacent CPU counter
interval must also have idle ticks no greater than total ticks. RSS trend uses nearest-rank medians in each inclusive
quarter of the span between the first and last poll representatives. RSS growth is `min(Q3, Q4) - Q1`; acceptance
requires at least 60 minutes of process-consistent RSS observations in both windows. Error and stall rates use
cumulative deltas; available error and fatal counters are
reported independently. Rolling stall events are deduplicated and counted only when their delay exceeds one second;
if their distinct in-window count exceeds the `stallCount` delta in any adjacent-snapshot interval, the stall metric
is marked inconsistent.
Overflow when summing finite rolling-event delays is reported as an inconsistent rolling-event metric, not as an
available metric with a missing total; complete rolling arrays with this overflow also make capture validation
inconsistent. The event arrays are evidence for observed event durations only and never added to the cumulative stall
count. A known-inconsistent stall metric prevents a matched acceptance verdict; rolling-event counts and sampled delay remain
reported when available, while their capped status is unknown if the cumulative counter contradicts them. Missing
optional rolling arrays do not invalidate an otherwise supported cumulative metric.

The tool rejects invalid UTC timestamps, duplicate/out-of-order samples, a PID or `since` change, counter
regressions, partial cumulative series, malformed supplied counter groups (`null` is not an absent group), gaps over
15 minutes between samples or from either window edge to its nearest sample, less than 90% of expected sample-poll
slots, or less than 90% time coverage. The expected poll count is `floor(window duration / expected interval) + 1`. Each
snapshot is assigned to its nearest expected slot, with jitter tolerance `min(60 seconds, 10% of the interval)`;
duplicate polls in one slot count once, at least 90% of slots must be covered, and both edge slots are required.
RSS uses one sample per covered slot: the snapshot closest to the expected slot time, with earlier timestamps winning
ties. The first and last representatives also anchor RSS quarter boundaries, so extra nonrepresentative edge polls
cannot move the RSS trend. The reported `coverage.maximumGapSeconds` includes both window-edge gaps and every
inter-sample gap. Stall events are counted only in
`(first performance snapshot, last performance snapshot]`, matching the cumulative counter-delta interval.
Revision and flag poll counts must each cover every included performance sample. Before and after windows must not
overlap or be reversed. Workload matching requires a verified d#312 before window and a verified later after window;
a d#312 window claiming verified post-#298 ancestry is contradictory. The after revision must have verified #298
release/ancestry evidence; a later d# by itself only supports a generic revision comparison and leaves the
acceptance verdict INCONCLUSIVE. Viewer and over-tier totals must be scoped exactly to the first and last performance
sample timestamps; otherwise workload matching is INCONCLUSIVE because activity cannot be assigned to the measured
performance span, and workload differences/tolerance checks are unavailable. Both windows need verified flag history
with `grid-stage-timing` OFF, identical complete flag maps and hour-budget mode, declared durations and measured
elapsed spans within 10% relative, controller calls/s within 10% relative, viewer-active fractions within 10% relative,
over-tier fractions within 10% relative, and at least 90% over-tier coverage. Over-tier fractions use the relative tolerance
`abs(before - after) <= 0.1 × max(before, after)`; zero matches only zero. Zero viewer activity must match zero
exactly; positive viewer fractions are compared without first dividing them into potentially underflowing fractions. The
pre-#298 baseline is compared with a later revision; this cannot establish causal attribution to #298. The output
lists known intervening revisions reported by either window and confounders rather than assuming they had no effect.
The report's `verificationModel: "exporter-attested"` label is explicit: the comparator checks declared attestation
booleans and poll counts, but cannot independently prove that revision or flag verification records join to every
individual performance poll. That source-level association remains the exporter's responsibility.
Full flag maps are compared internally, but output includes only the two allowlisted flag IDs to avoid leaking
arbitrary input keys.

Acceptance-required metrics are Node 01 sync ms per actual wall-second, control interval p95, and sustained RSS
growth. The p95 in each window must satisfy the verifier's cadence range `(0, 10,000]` ms. RSS must be valid and
span at least 60 minutes in both windows; its acceptance decision uses the same process-consistent evidence and
quarter calculation as `tools/gx/verify-ledger.js`. **PASS** requires matched windows, at least 10% sync-cost
improvement, no worse control interval p95, and no after-window RSS growth. Improvement is calculated from
unrounded measurements as `100 × (before − after) / before`; the inclusive threshold uses cross-products with a
machine-precision-only margin. RSS observations on a quarter boundary belong to both adjacent quarters, and
nearest-rank median is `sorted[ceil(0.5 × n) − 1]`.

Controller execution distributions, raw call counts and mean sync per call, event-loop delay and stall diagnostics, CPU,
node-error/fatal counts, and encoder metrics are diagnostic-only; their absence does not block an otherwise supported
acceptance decision. Controller calls/s remains required workload-matching evidence. Missing required evidence is
**INCONCLUSIVE**. Missing diagnostic-only evidence remains
`unavailable` with a null value and never counts as a pass or zero. Encoder publication count and ms/s remain available
when both deltas are known to be zero; ms/publication is then unavailable because its denominator is zero.
**FAIL** requires complete, matched evidence for a
failed criterion; missing or incomparable evidence is **INCONCLUSIVE**. A zero/nonpositive before sync rate cannot
be used as a denominator. The exported module validator returns only `valid` or `inconsistent` status after checking a
capture; structural input errors are rejected. It does not expose normalized rows or arbitrary metadata. Module API inputs are expected to be inert JSON-derived data; an
unexpected getter or other runtime exception is reported with a fixed generic rejection rather than echoing its message.
The output is deterministic JSON with numeric aggregates rounded
to six decimals only after calculations. It whitelists report fields and never echoes raw logs or arbitrary input metadata.

With the current snapshot format, controller execution distributions, raw control-interval/event-loop-delay
observations, cumulative host CPU tick counters, cumulative error/fatal counts, and verified flag/revision history
may be absent. The report names each absent export. `grid-stage-timing` stays OFF; if encoder deltas are unavailable,
the report requests them explicitly and does not ask to enable the flag to manufacture evidence.

## Exporting from GX perf snapshots

`tools/perf/export-live.js` converts offline performance JSONL snapshots into one strict schema-v1 capture. It never
connects to a device. For example, first inspect available windows, then choose exact equal-length bounds:

```powershell
node tools/perf/export-live.js --suggest --in $env:TEMP\perf-2026-12-15.jsonl $env:TEMP\perf-2026-12-16.jsonl
node tools/perf/export-live.js --in $env:TEMP\perf-2026-12-15.jsonl $env:TEMP\perf-2026-12-16.jsonl `
  --from 2026-12-15T10:00:00.000Z --to 2026-12-15T12:00:00.000Z --out $env:TEMP\before.json
```

`--suggest` reports up to 50 representative matched candidates (whole-hour lengths, prioritizing different-day,
longer and farther-apart windows) and gives the number of additional candidate pairs not listed,
with equal durations and consistent PID/process-start (`since`) counters within each candidate. It also explains short
epochs, epochs without an equal-length counterpart, and restart/gap boundaries. Candidate bounds still need to be
checked against the source samples; export rejects a window with fewer than two samples, an edge/inter-sample gap
over 15 minutes, or a PID/`since` change. Input files must be regular UTF-8 JSONL files with unique JSON object keys;
the combined input and optional attestation are bounded to 16 MiB and 100,000 rows. The exporter reports the observed
maximum inter-sample gap and edge gaps without emitting source rows.

The allowlisted sample mapping is deliberately narrow:

| Export field | Snapshot source | Notes |
|---|---|---|
| `at`, `since`, `pid` | Same-named source fields | Timestamps become UTC ISO strings. Changes within a selected window are rejected. |
| `rssBytes` | `memoryUsage.rss` | `maxRSSKiB` is never a fallback. |
| `stallCount` | `stallCount` | Included only when it is a complete nonnegative cumulative series. |
| `stalls` | `stalls[].at`, `stalls[].delayMs` | Included only when every snapshot has an array; node names and all other event properties are stripped. |
| `controller.calls`, `controller.syncMs` | `nodes[]` entry named `Battery + Grid Controller` | Included only as a complete series; the node name and every other node field are stripped. |
| `encoder.publications`, `encoder.syncMs` | `gridBlocks.gridLiveHighResolution.calls`, `.syncMs` | Included only as a complete series. |

Everything else is discarded, including node and block names (except their use to select the two known counter groups),
context sizes/content, heap history, logging/text, `maxRSSKiB`, CPU percentages and CPU samples. The current `cpu`
shape contains sampled percentages, not cumulative host total/idle ticks, so no `cpu` counter group is exported. No
controller execution distribution, control-interval observations, dashboard-viewer evidence, workload/tier aggregates,
revision polls, or persisted feature-flag evidence can be derived from these snapshots.

`--from` and `--to` declare capture bounds. All other window evidence must come from an optional owner-supplied
`--attest <json>` object using the comparator's window field names: `revision`, `revisionVerified`,
`revisionSamples`, `flagsVerified`, `flagSamples`, `flags`, `expectedSampleIntervalSeconds`, `workloadFrom`,
`workloadTo`, `viewerSeconds`, `hourBudgetMode`, `overTierSeconds`, `overTierCoverageSeconds`,
`interveningRevisions`, and `confounders`. Unknown attestation properties are rejected. Only verified source evidence
belongs in this file: a displayed d# is not proof of the applied SHA; a revision needs live identity plus the successful
apply record, #298 needs release/ancestry evidence, flags need complete persisted-journal/runtime polls, and workload
fields need contemporaneous measurement. Without attestation these fields are omitted, not guessed; the existing
comparator may reject such incomplete captures and reports INCONCLUSIVE. Its acceptance rules are unchanged.

Keep raw snapshots and generated capture JSON outside the repository. Commit only code, synthetic fixtures and
sanitized aggregate verdicts. For the inspected Dec 15–17 d#330 copies, two stable windows can be selected, but those
snapshots alone do not attest their revision/flags/workload metadata. The repository records Dec 12 aggregate results,
not raw d#312 performance snapshots; do not synthesize that missing baseline.
