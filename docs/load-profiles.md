# Appliance load profiles

The hour-budget unit tests combine one-second appliance traces with synthetic household base load and heat-pump
power. A fixture marked `measured` is a median trace inferred from aggregate power, not a device-level reading.
Appliance names are hypotheses matched against the [appliance table](grid-hour-budget.md#load-profiles-for-tests-owners-house-1-phase-via-the-multiplus).
Repeated similar events improve confidence but do not independently confirm the device.

## Owner-labelled kitchen session, 5 December 2026

The owner-labelled capture supersedes unlabelled kitchen guesses. The capture has roughly four-second samples;
fixture values are held until the next sample to replay at one second, not measured at one-second resolution.
Baseline and separately labelled overlapping loads are subtracted where the capture permits.

| Appliance | Profile | Capture used | Example |
|---|---|---|---|
| Oven | ~2.0 kW, two elements | First 42 s, including the off interval | ~0.9 kW → ~2.0 kW → off |
| Hob | ~1.2 kW per burner; up to ~3.6 kW across three | 46 s of isolated single-burner operation; replay burners separately | Two observed on pulses, about 8 s each |
| Microwave | ~2.0 kW startup, ~1.5 kW running; ~2.3 kW at max | 38 s of the later run; a selectable `max` variant preserves the last 9 s of the max run, after the burners switched off | ~2.02 kW → ~1.50 kW; max ~2.32 kW |
| Kettle | ~1.2 kW | 71 s, with coffee and hob overlap subtracted using adjacent plateaus | ~1.20 kW → off |
| Coffee maker | ~1.5 kW | 57 s after the labelled handoff, before the kettle; not an independently detected start | ~1.45–1.53 kW |

The `measured` field preserves each observed window. Default replay repeats the energized samples at the
pre-PR scenario wattage and duty cycle (oven 3,600 s, hob 1,800 s, kettle and microwave 180 s, coffee maker
300 s). These are workload envelopes, not inferred full appliance cycles. Scenario tests guard kitchen energy
and peak against the pre-PR workload.

**Detector audit:** The one-second paired detector returned **0 complete events** on the native capture: it
requires contiguous one-second input. A separate cadence-aware edge audit (adjacent samples up to 8 s apart,
step magnitude above 600 W, same sign within ±4 s of the annotation) matched **9 of 14** annotated edges. It
matched oven on, three burners on, max microwave on/off, burners off, later microwave on, kettle on/off, and
one burner on. It missed the unknown pulse at its annotated time, both sides of the microwave-to-coffee
handoff, and the approximate later microwave-on and hob-off annotations. A hit identifies a nearby aggregate
step, not a device or an exact wattage when several loads overlap.

To regenerate from the private capture:

```powershell
node tools\loads\learn-kitchen.js owner-labels\kitchen-capture-2026-12-05.csv <fresh-output-dir>
```

**Still synthetic:** EV, boiler, dishwasher, washing machine, tumble dryer, hair dryer, AC and heat pump.
The heat pump is subtracted in the one-second learner, not learned.

## Unlabelled comparison, 4–5 December 2026

The learner processed 21 Oslo-hour grid files (72,319 unique recorded seconds), with heat-pump power available
for 69,446 seconds (96%). It produced ten clusters; eight remain unnamed.

The two tentative named clusters are not used for the kitchen fixtures. An apparent 2 kW, 24-minute event
was too irregular to identify as the boiler.

## Re-run

Keep the raw data outside the repository. Supply one directory of `grid-live-1s` hourly CSVs named
`YYYY-MM-DD-HH+offset.csv` (plain or `.gz`) and a second directory of heat-pump `hp1` CSVs or `.csv.gz` files, optionally grouped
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
