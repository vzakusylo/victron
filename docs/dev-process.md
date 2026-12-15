# Development and rollout

1. Track the task, acceptance criteria, test plan and progress in `BACKLOG.md`, the single source of truth. Claude plans the change and writes the brief; a Herdr worker implements it on a dedicated branch and worktree.
2. Claude reviews the diff. Run Astra review rounds until APPROVE, addressing findings between rounds. Keep only one PR open at a time; while another PR is active, keep work on its own branch.
3. Before opening the PR, fetch and rebase on current `origin/master`. Regenerate flows with `node tools/flows.js sync` for node changes (one `d#` bump), and bump `i#` once for infrastructure changes. Run the flow and infrastructure checks and unit tests. CI runs the required checks and Test GX scenarios. Address review feedback and resolve all threads before enabling merge-commit auto-merge.
4. A green Test GX run on master triggers automatic GX deployment. Verify the successful apply run and applied SHA and versions; neither a merge nor a skipped deploy is proof of deployment. Ship new behavior behind a registered flag that defaults OFF.
5. Establish the applied revision and starting flag state before the observation window. [Omarchy polls successful applies via GitHub](gx-omarchy-verification.md), verifies live health every 15 minutes, and archives and evaluates evidence daily when the default-OFF verifier is enabled. Review roughly 24 hours of evidence against a comparable baseline where required. Heavy analysis stays on Omarchy; time-critical control and hardware safeguards stay on the GX. If evidence is incomplete or a check fails, keep the flag OFF. A check that measures the new path needs data from that path; an OFF baseline alone cannot prove it passes.
6. Record the evidence and decision. The verifier only recommends; the Omarchy monitor (Claude on Omarchy) may enable or disable flags with a reason via MCP `set_feature_flag`, following the [monitor rules](gx-omarchy-verification.md#monitor-decisions). Only the owner dashboard can override the 24-hour gate via its explicit checkbox and a reason. After a successful trial, the owner schedules a separate PR to remove the flag and legacy path.

## Omarchy: Payback history pilot

On Omarchy, run `node tools/omarchy/payback-history.js` from the matching repository revision every five minutes. Set `TZ` to the GX's IANA timezone; keep both clocks synchronized. Set `PAYBACK_READ_TARGET` and `PAYBACK_READ_KEY` to the SSH destination and private key path for the read-only collector. Set `PAYBACK_PUBLISH_TARGET` and `PAYBACK_PUBLISH_KEY` separately for the artifact publisher. Keep these values outside the repository and provision the GX host key in `known_hosts`; both calls are noninteractive and require a verified host key. For staging, provision `/data/home/nodered/omarchy-artifacts` as a local directory readable by Node-RED and writable by the dedicated publisher, which should have no write access to shared config or history. Use a separate read-only collection principal and never reuse the live deployment key.

The worker publishes a versioned JSON file at `omarchy-artifacts/omarchy-payback-history.json` (64 KiB maximum). When `omarchy-payback-history` is ON, the Payback dashboard node reads only that GX-local file and the local settings/statistics. It rejects malformed, mismatched, future-dated, prior-month or older-than-15-minute artifacts and falls back to local history. A failed refresh leaves the previous artifact untouched. There is no GX-initiated network call, and the control nodes do not depend on the artifact. When OFF, the dashboard uses the original GX history calculation.

**Known limits:** The current SSH transport executes Node source rather than invoking fixed GX-side commands. Keep `omarchy-payback-history` OFF until the fixed GX helper and command-restricted credentials are in place (`VERIFY-24H-HARDENING` in `BACKLOG.md`). Separate accounts and the dedicated directory do not replace that gate.

Before enabling, open the **final published file** on the GX as the identity of the running Node-RED service, not as the publisher or an administrator. For example, on a GX with `sudo`, set `NODE_RED_USER` to the verified service account and run:

```sh
sudo -u "$NODE_RED_USER" -- node -e 'const fs = require("node:fs"); fs.closeSync(fs.openSync("/data/home/nodered/omarchy-artifacts/omarchy-payback-history.json", "r"));'
```

Record a successful exit in the rollout evidence. On systems without `sudo`, run the same Node command through the host's approved service-user mechanism. An administrator's successful open alone does not satisfy this check; keep the flag OFF if the service-user check fails or cannot be run.

For rollout evidence, compare identical history/settings snapshots over 24 hours (numeric results within one displayed rounding unit, nonnumeric results exact). Compare GX Payback CPU at matched refresh cadence with mostly artifact hits against the OFF baseline; require a reduction. Compare control cadence against the baseline, including an intentional pause in the worker long enough to expire the artifact; require zero added control tick delays. Keep the flag OFF if any evidence is missing or fails.
