//! Dashboard rule view builder for node 40 (Heat pump automations).
function buildRuleViews(rules, runtime, sequences, modeOf, runs, runsFailed) {
    return rules.map((r) => {
        const rt = runtime[r.id] || {}; const s = sequences[r.id];
        return { id: r.id, name: r.name, cloud: r.cloud, group: r.group, when: r.when,
            then: r.steps.map((x) => x.text).join(' → '), mode: modeOf(r.id, r), ok: !!rt.ok, streak: rt.streak || 0,
            detail: rt.detail || '', lastFire: rt.lastFire || 0, lastText: rt.lastText || '',
            runs: runs[r.cloud] || 0, runsFailed: runsFailed[r.cloud] || 0,
            running: s ? { idx: s.idx, total: s.total, live: s.live } : null };
    });
}
