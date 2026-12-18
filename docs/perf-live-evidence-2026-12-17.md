# Sanitized live-performance export result · 2026-12-17

**Verdict: INCONCLUSIVE.** `compare-live.js` returned matching status INCONCLUSIVE for two exported,
equal-duration windows. Each has 12 samples; their snapshots share PID and process-start (`since`), but no applied
revision is attested. The supplied source copies are identified as d#330 in the task material; the exporter does not
use that label as revision proof. This comparison does not establish a same-revision result or any change attributable
to #298.

| Window | Declared duration | Samples | First-to-last sample span | Maximum inter-sample gap | Start / end edge gap |
|---|---:|---:|---:|---:|---:|
| Before · Dec 15 | 7,200 s | 12 | 6,633.072 s | 629.955 s | 0 / 566.928 s |
| After · Dec 16 | 7,200 s | 12 | 6,601.110 s | 600.202 s | 0 / 598.890 s |

Node 01 controller and `gridLiveHighResolution` cumulative counter groups were present in every exported sample.
RSS came only from `memoryUsage.rss`. CPU host ticks were omitted because the source contains sampled CPU percentages,
not cumulative total/idle ticks. Raw input snapshots and both generated capture files remain outside the repository.

The comparator's exact missing-evidence entries were:

- `before window rejected: Invalid or unverified revision stamp`
- `after window rejected: Invalid or unverified revision stamp`

Those structural rejections occur before metric analysis. Separately, source review found no verified revision or
feature-flag poll history, no declared sample cadence, no verified d#312 before-window raw snapshots, no #298
release/ancestry evidence, and no viewer, hour-budget or over-tier measurements scoped to the selected samples.
Control-interval p95 observations are also absent. The repository's Dec 12 backlog records aggregate d#312/d#314
measurements but contains no raw d#312 performance snapshot file; those aggregates are not substituted here.

To move P0-03 beyond INCONCLUSIVE, the owner must supply: verified before/after applied SHA and d#/i# stamps joined
to each poll and supported by live identity plus successful apply records; complete persisted-journal/runtime flag
poll evidence (including `grid-stage-timing` OFF and the complete flag map); expected snapshot cadence; raw d#312
baseline snapshots and later post-#298 snapshots with verified ancestry SHA; and contemporaneous viewer, hour-budget,
over-tier/tier-load, and control-interval evidence scoped to each measured sample span. Until those are available, keep
the acceptance verdict INCONCLUSIVE.
