# Appliance load profiles

The hour-budget unit tests combine one-second appliance traces with synthetic household base load and heat-pump
power. A fixture marked `measured` is a median trace inferred from aggregate power, not a device-level reading.
Appliance names are hypotheses matched against the [appliance table](grid-hour-budget.md#load-profiles-for-tests-owners-house-1-phase-via-the-multiplus).
Repeated similar events improve confidence but do not independently confirm the device.

## Learned from 4–5 December 2026

The learner processed 21 Oslo-hour grid files (72,319 unique recorded seconds), with heat-pump power available
for 69,446 seconds (96%). It produced ten clusters; eight remain unnamed.

| Appliance | Median power (observed range) | Duration (observed range) | Events | Confidence | First 8 seconds (W) |
|---|---:|---:|---:|---|---|
| Kettle | 2,024 W (1,964–2,366 W) | 157 s | 1 | Low: one matched step pair | `2326, 2366, 2307, 2243, 2196, 2148, 2089, 2084` |
| Microwave | 1,153 W (1,069–1,202 W) | 110 s | 1 | Low: one matched step pair | `1082, 1092, 1085, 1115, 1093, 1077, 1069, 1078` |

**Still synthetic:** EV, boiler, hob, oven, dishwasher, washing machine, tumble dryer, hair dryer, AC and heat pump.
The heat pump is subtracted, not learned. The apparent 2 kW, 24-minute event was too irregular to identify as
the boiler. Other possible matches lacked a complete or distinctive signature.

## Re-run

Keep the raw data outside the repository. Supply one directory of `grid-live-1s` hourly CSVs named
`YYYY-MM-DD-HH+offset.csv` and a second directory of heat-pump `hp1` CSVs or `.csv.gz` files, optionally grouped
into date directories. The 30-second grid JSONL files are not used for learning one-second shapes.

```powershell
node tools\loads\learn-profiles.js <grid-dir> <heatpump-dir> <fresh-output-dir>
```

The learner aligns both recorders by Oslo hour and uses the last heat-pump sample for at most 90 seconds. For
older logs without `pw`, it decodes the SA1 meter's `m6` field. Near large heat-pump changes, it discards candidate
appliance edges that could be artifacts of the recorder's 30-second sample interval.
At most two missing grid seconds are interpolated when the surrounding readings differ by no more than 150 W.
Longer gaps, ambiguous repeated DST hours and incomplete step pairs are not bridged. After subtracting
heat-pump power, it estimates background with a trailing ten-minute tenth percentile. It anchors each event to
the pre-rise background and accounts for load already running at the rise, so a long event cannot become its
own background. It pairs rises above 600 W with similar falls and joins nearby same-power pulses into cycling
events. It clusters by power, duration and shape and takes the per-second median after aligning durations.

Review the output before copying any named profile to `tests\fixtures\loads`. Inspect the original event
context when two appliances can produce similar shapes. Unknown groups are numbered in the scratch output;
do not substitute them for named fixtures. In particular, isolated washer and dishwasher heater pulses cannot
be reliably distinguished from aggregate power. Leave unobserved or ambiguous appliances synthetic. Keep the
existing hour-budget assertions when checking a replacement.
