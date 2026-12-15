# H9 history audit

Regenerate with `node tools/h9-audit.js` (stdout only).

This is a candidate inventory of direct dashboard `msg` paths and literal controller context reads, not a complete provenance map.
Aliases, computed keys, repeated-item fields, device inputs and controller object properties need manual tracing.
“Not verified” is distinct from “not recorded.” The numbered file identifies the consumer, not necessarily the producer.

Node 36 writes heat-pump samples every 30 seconds; node 58 appends deduplicated fresh temperature readings and writes the sensor catalog.
Node 57 reads history and requests pruning; it does not append samples.
The new DHW columns come from node 40 via `flow.dhwView`; node 34 exposes them to page 35.
Turning the flag OFF after it was ON writes one new header and keyframe to remove the five DHW columns. Continuously OFF files do not pay this rollback cost.
During a mid-hour upgrade from master, enabling waits for the next natural section: the old state does not track the values retained by sparse deltas.

| Consumer | Property | History | Gap / qualification |
| --- | --- | --- | --- |
| 01 Battery + Grid Controller.js | context.gridLiveModel | Not verified | Trace producer and archive; do not assume missing |
| 01 Battery + Grid Controller.js | context.gridLivePublished | Not verified | Trace producer and archive; do not assume missing |
| 01 Battery + Grid Controller.js | flow.controllerConstantsOverrides | Not verified | Trace producer and archive; do not assume missing |
| 01 Battery + Grid Controller.js | msg.payload | Not verified | Trace producer and archive; do not assume missing |
| 01 Battery + Grid Controller.js | msg.requestId | Not verified | Trace producer and archive; do not assume missing |
| 01 Battery + Grid Controller.js | msg.socketid | Not verified | Trace producer and archive; do not assume missing |
| 01 Battery + Grid Controller.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| 26 Backup manager.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 26 Backup manager.html | topic | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | hpStatic | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.controls.bypass | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.controls.curve | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.controls.curveReason | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChanges | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChanges.counts | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChanges.error | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChanges.recent | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChanges.recent.length | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.differsFromPump | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.enabled | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.formula | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.outdoorText | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.ownerStored | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.p23 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.p24 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.pumpP23 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.pumpP24 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.reported | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.sensor | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.supply | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.svg.now.x | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.curveChart.target | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.devices | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.blocked | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.blocked.at | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: dhw_blocked_at | Flag ON only |
| 35 Heat pump page.html | payload.dhwChart.blocked.why | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: dhw_blocked_why | Flag ON only |
| 35 Heat pump page.html | payload.dhwChart.boilerP23Now | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.autoRetry | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.boilerP24 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.coldCap | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.coldIntervalH | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.coldLimit | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.maxMinCold | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.retryMax | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.retryWait | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.showerForce | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cfg.supplyAdd | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.cold | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.curveSupply | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.defrost | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.defrost.intervalMin | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.defrost.next | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.fresh | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.frostLimit | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.goalP23 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.hyst | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.inCycle | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.lag | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.master | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.mode | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.nextStart | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.outdoor | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.p23Cmd | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.p24Cmd | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.plan | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.plan.byMax | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.plan.eta | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.plan.rate | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.plan.target | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.planned | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.progress | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.prot | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.prot.reason | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.prot.steps | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.restore | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.restore.curve | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: dhw_restore_curve | Flag ON only |
| 35 Heat pump page.html | payload.dhwChart.restore.dp2 | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: dhw_restore_dp2 | Flag ON only |
| 35 Heat pump page.html | payload.dhwChart.restore.valve | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: dhw_restore_valve | Flag ON only |
| 35 Heat pump page.html | payload.dhwChart.shower | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.active | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.dropC | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.enabled | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.evidenceDays | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.expectedAt | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.leadMin | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.manual | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.manual.at | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.manual.queued | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.manual.running | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.manual.until | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.manual.why | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.minDeficitC | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.motionAt | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.observations | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.reason | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.state | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.usage | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.usage.days | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.usage.drawsPerDay | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.usage.dropCPerDay | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.usage.motionShare | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.usage.peakHour | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.shower.usage.visitsPerDay | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.since | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.start | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.startTank | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.state | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.stateLabel | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.svg.now.x | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.svg.now.ySupply | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.svg.now.yTank | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.svg.now.yTarget | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.svg.now.yWanted | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.tank | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.target | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.wanted | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.dhwChart.why | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.blocked | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.boost | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.cfg | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.cfg.allowPowerful | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.cfg.band | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.cfg.bandDown | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.cfg.bandUp | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.cfg.maxCurveOffset | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.cfg.stepMin | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.fresh | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.kick.last | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.kick.phase | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.kick.why | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.lag | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.master | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.mode | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.offCurve | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.offCurve.limitC | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.offCurve.min | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.offCurve.since | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.offCurve.today | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.offCurve.warned | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.pumpMode | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.target | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.warm | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.warm.active | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.warm.deltaC | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.warm.hours | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.warm.note | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.warm.until | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.warmError | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.heatCtl.why | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.pause | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.pause.minutes | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.pause.protection | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.status | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.status.fresh | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.status.kind | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.status.text | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.accTemp | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.bypassOn | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.compressorA | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.compressorHz | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.compressorLoadPct | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.compressorMaxA | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.compressorMaxHz | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.compressorPowerBasis | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.compressorPowerW | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.curve | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.curve.enabled | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.curve.p23 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.curve.p24 | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.defrostSign | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.dhwSetpoint | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.fanRpm | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.faults.join | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.faults.length | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.heatingSetpoint | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.meterOfflineSince | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.mode | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.outdoor | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.outdoorHeld | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.outdoorRaw | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.plateTemp | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.powerA | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.powerSource | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.powerV | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.powerW | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.avgHz | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.avgLoadPct | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.estimateNote | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.estimateUntil | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.estimatedRunH | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.hoursPerYear | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.kwh | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.lifeH | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.lifePct | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.measuredDefrosts | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.measuredRunH | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.measuredSince | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.measuredStarts | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.purchase | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.totalRunH | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.resource.years | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.ret | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.supply | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.tank | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.unitMaxW | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.valveToDhw | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.summary.workMode | Not verified | Trace producer and archive; do not assume missing |
| 35 Heat pump page.html | payload.updated | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.bootNote | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.bypassWasOn | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.cancelledShowerRuns | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.cleanRestart | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.defRecPrev | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.defrostGap | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.defrostGapWarned | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.devDown | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.dhw | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.faultSince | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.faults | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.flag | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.inDefrost | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.lastDefrost | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.lastHpWrite | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.log | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.needLoad | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.ownerCurveRequest | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.preDefSupply | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.pumpAt | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.pumping | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.seqs | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.settings | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.settingsLoaded | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.startedAt | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.supBefore | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | context.supBeforeAt | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | flow.heatPump | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: role-prefixed DPs, st, pw | Partial: not the entire context object |
| 40 Heat pump automations.js | msg.event | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | msg.filename | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | msg.fromUtcp | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | msg.payload | Not verified | Trace producer and archive; do not assume missing |
| 40 Heat pump automations.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.counts.dry | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.counts.live | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.counts.off | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.devices | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.flag.by | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.flag.on | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.flag.since | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.hold | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.log | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.log.length | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.master | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.pauseStandby | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.queue | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.shadowDisagreements | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.shadowSameWriterSupersessions | Not verified | Trace producer and archive; do not assume missing |
| 41 Automations page.html | payload.updated | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.counts.errors | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.counts.events | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.counts.failed | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.counts.ok | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.counts.runs | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.counts.test | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.day | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.days | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.days.length | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.isToday | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.items | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.note | Not verified | Trace producer and archive; do not assume missing |
| 43 Automation log page.html | log.today | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.elvenett | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.elvenettError | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.hourSeries | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.hours | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.omarchyPaybackPendingSettings | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.omarchyPaybackSettingsRefresh | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.omarchyPaybackSettingsSequence | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.omarchyPaybackUsed | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.reading | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | context.settings | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | msg.filename | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | msg.payload | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | msg.payload.action | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | msg.payload.settings | Not verified | Trace producer and archive; do not assume missing |
| 48 Payback model.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| 49 Payback page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 49 Payback page.html | payload.settings | Not verified | Trace producer and archive; do not assume missing |
| 49 Payback page.html | topic | Not verified | Trace producer and archive; do not assume missing |
| 51 Devices page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 51 Devices page.html | topic | Not verified | Trace producer and archive; do not assume missing |
| 53 Air quality page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 53 Air quality page.html | topic | Not verified | Trace producer and archive; do not assume missing |
| 55 Heat pump data page.html | payload.items | Not verified | Trace producer and archive; do not assume missing |
| 55 Heat pump data page.html | payload.items.length | Not verified | Trace producer and archive; do not assume missing |
| 55 Heat pump data page.html | payload.summary.meterDps | Not verified | Trace producer and archive; do not assume missing |
| 55 Heat pump data page.html | payload.summary.meterDps.length | Not verified | Trace producer and archive; do not assume missing |
| 55 Heat pump data page.html | payload.summary.powerSource | Not verified | Trace producer and archive; do not assume missing |
| 55 Heat pump data page.html | payload.unknown | Not verified | Trace producer and archive; do not assume missing |
| 55 Heat pump data page.html | payload.updated | Not verified | Trace producer and archive; do not assume missing |
| 65 Grid control status.html | payload.gridLive | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.deploys | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.deploys.length | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.gridUsage | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.gridUsage.importKWh | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.gridUsage.maxOverWh | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.gridUsage.minutesAboveSetpoint | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.gridUsage.month | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.gridUsage.overAllowanceHours | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.gridUsage.topHours | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.message | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.perf | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.perfOnly | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.storage | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.storage.at | Not verified | Trace producer and archive; do not assume missing |
| 67 Health page.html | payload.storage.rows | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.batteryDirection | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.average | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.error | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.lastLog | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.mode | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.nextAt | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.options | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.reason | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.settings | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.settings.target | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.socMin | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.state | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.gate.status | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.metrics | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.receivedAt | Not verified | Trace producer and archive; do not assume missing |
| 70 Anenji inverter page.html | payload.status | Not verified | Trace producer and archive; do not assume missing |
| 72 Rooms page.html | payload.heater.busy | Not verified | Trace producer and archive; do not assume missing |
| 72 Rooms page.html | payload.heater.connection | Not verified | Trace producer and archive; do not assume missing |
| 72 Rooms page.html | payload.heater.result | Not verified | Trace producer and archive; do not assume missing |
| 72 Rooms page.html | payload.heater.states | Not verified | Trace producer and archive; do not assume missing |
| 72 Rooms page.html | payload.rooms | Not verified | Trace producer and archive; do not assume missing |
| 72 Rooms page.html | payload.rooms.length | Not verified | Trace producer and archive; do not assume missing |
| 78 SolaX inverter page.html | payload | Not verified | Trace producer and archive; do not assume missing |
| 78 SolaX inverter page.html | payload.date | Not verified | Trace producer and archive; do not assume missing |
| 78 SolaX inverter page.html | payload.error | Not verified | Trace producer and archive; do not assume missing |
| 78 SolaX inverter page.html | payload.points | Not verified | Trace producer and archive; do not assume missing |
| 78 SolaX inverter page.html | payload.requestId | Not verified | Trace producer and archive; do not assume missing |
| 78 SolaX inverter page.html | payload.today | Not verified | Trace producer and archive; do not assume missing |
| 78 SolaX inverter page.html | topic | Not verified | Trace producer and archive; do not assume missing |
| 80 Feature flags page.html | payload.error | Not verified | Trace producer and archive; do not assume missing |
| 80 Feature flags page.html | payload.flags | Not verified | Trace producer and archive; do not assume missing |
| 80 Feature flags page.html | payload.journalHealth | Not verified | Trace producer and archive; do not assume missing |
| 80 Feature flags page.html | payload.lastWriteError | Not verified | Trace producer and archive; do not assume missing |
| 80 Feature flags page.html | payload.lastWriteError.at | Not verified | Trace producer and archive; do not assume missing |
| 80 Feature flags page.html | payload.lastWriteError.id | Not verified | Trace producer and archive; do not assume missing |
| 80 Feature flags page.html | payload.lastWriteError.message | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/bookkeeping-handoff.js | flow.gridBookkeepingSeeded | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/bookkeeping-handoff.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | context.forceChargeTierGuard | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | context.gridBudgetAccounting | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | context.gridBudgetPlan | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | context.gridControlHourKey | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | context.gridCurrentLimitA | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | context.gridInputArrivals | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | context.hourBudget | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | flow.gridFlexibleLoadAtRisk | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | flow.solarForecastAdjusted | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | flow.solarForecastToday | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/decision-stage.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridBudgetAccounting | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridBudgetMonthly | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridBudgetPlan | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridBudgetPoll | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridBudgetSaving | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridInputArrivals | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridLiveSeconds | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridLiveState | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-budget-stage.js | context.gridWriteFeedback | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-checkpoint.js | context.gridHourCheckpoint | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/hour-checkpoint.js | context.hourBudget | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.acLoadPowerW | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.activeWindow | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.exportGuard | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.forceChargeLimiterActive | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.gridAccountingPower | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.gridInputArrivals | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.gridLastDecisionPowerW | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.gridPowerW | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.gridSetpoint | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.hourBudget | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.manualDischarge | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.manualDischargeStopVoltage | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | context.voltageLimitActive | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | flow.highVoltageSettings | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | msg.payload | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/inputs.js | msg.topic.endsWith | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/line-voltage.js | context.gridLineVoltage | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/line-voltage.js | flow.gridLineVoltage | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | context.gridInputArrivals | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | context.gridLiveCurrent | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | context.gridLiveMaxima | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | context.gridLiveSaveError | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | context.gridLiveSavedHour | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | context.gridLiveSeconds | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | context.gridLiveState | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-record.js | flow.gridLiveCurrent | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-seconds.js | context.gridBudgetAccounting | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-seconds.js | context.gridBudgetPlan | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-seconds.js | context.gridLiveSeconds | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-seconds.js | context.gridLiveSetpoint | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-seconds.js | context.gridWriteFeedback | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/live-seconds.js | flow.controllerConstantsOverrides | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | context.gridBudgetMonthly | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | context.gridBudgetNotice | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | context.gridDashboard | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | context.gridFeedbackNotice | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | context.gridInputArrivals | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | context.gridLiveModel | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | context.gridWriteFeedback | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | flow.gridLoopHealth | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | flow.gridSensorCache | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/output-stage.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/telemetry-cache.js | flow.gridSensorCache | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/telemetry-cache.js | msg.payload | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/telemetry-cache.js | msg.topic | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/tracking.js | context.gridInputArrivals | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/tracking.js | context.gridTracking | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/tracking.js | context.gridTrackingVerifiedEss | Not verified | Trace producer and archive; do not assume missing |
| lib/grid/tracking.js | context.gridTrackingView | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-helpers.js | context.cancelledShowerRuns | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-helpers.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-helpers.js | context.restartOutdoor | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-helpers.js | context.saveHeldNoted | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-helpers.js | context.settings | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-helpers.js | context.settingsLoaded | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-helpers.js | flow.bathroomMotion | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: motion_* | Sampled every 30 s |
| lib/heat-pump/dhw-restore.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-restore.js | flow.dhwRestore | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-restore.js | flow.heatPump | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: role-prefixed DPs, st, pw | Partial: not the entire context object |
| lib/heat-pump/dhw-tick.js | context.afterDefrostAt | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.flag | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.hpCurveLease | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.lastDefrost | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.ownerCurveRequest | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.preDefSupply | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.recoveredAt | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/dhw-tick.js | context.startedAt | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.defrostSince | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.dhw | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.heatWarmError | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.kick | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.ownerCurveRequest | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.ownerCurveResult | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/heating-tick.js | context.settings | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/idle.js | context.dhw | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/idle.js | context.idle | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/idle.js | context.lastDefrost | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/idle.js | context.startedAt | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/kick.js | context.dhw | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/kick.js | context.heat | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/kick.js | context.kick | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/kick.js | context.lastKickSmartRun | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/kick.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/kick.js | context.shower | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/mode-confirm.js | context.activeModeWrite | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/mode-confirm.js | context.cancelledShowerRuns | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/mode-confirm.js | context.dhw | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/mode-confirm.js | context.modeRetry | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/mode-confirm.js | context.modeSendId | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/mode-confirm.js | flow.heatPump | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: role-prefixed DPs, st, pw | Partial: not the entire context object |
| lib/heat-pump/operator-controls.js | context.pauseCurveWrite | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/operator-controls.js | context.pauseProtection | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/operator-controls.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/state-dhw-view.js | flow.dhwView | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: idl, shower_*, dhw_* (flag ON) | Partial: not the entire context object |
| lib/heat-pump/state-heating-curve.js | flow.dhwView | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: idl, shower_*, dhw_* (flag ON) | Partial: not the entire context object |
| lib/heat-pump/state-model.js | flow.compressorResource | Not verified | Trace producer and archive; do not assume missing |
| lib/heat-pump/state-model.js | flow.dhwView | 36 / heatpump/YYYY-MM-DD/HH.csv[.gz]: idl, shower_*, dhw_* (flag ON) | Partial: not the entire context object |
| lib/heat-pump/write-dispatcher.js | context.queue | Not verified | Trace producer and archive; do not assume missing |
