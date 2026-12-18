# SA1 warning investigation

**Date:** 2026-12-18

**Scope:** Code-only review; no live check or GX access was performed.

A sanitized 15:06–16:11 capture has six offline warnings in three pairs 30–33 seconds apart. Node 34 warns when a meter transition leaves `CONNECTED`; the pairs therefore imply an intervening reconnect, but the exact reconnect time is absent. The flow has one SA1 Tuya 3.5 node, a 30-second retry timeout, and one 30-second poll path; the poll sends GET only while the model says `CONNECTED`. Node 34 resets retry delay on each `CONNECTED`, so short connections can prevent backoff from accumulating, but this does not establish what closes the connection. No duplicate SA1 node/path was found; warning, freshness gating, and stale-meter behavior remain unchanged.

The cause remains undetermined. The export lacks the palette's socket/heartbeat implementation and timestamped status, GET, DP, and socket-error evidence needed to distinguish polling, idle timeout, device, or Wi-Fi causes. The spacing is consistent with—but does not prove—a 30-second cadence. A useful read-only follow-up is timestamped SA1 status/GET/DP/error capture correlated with D-Link association and RSSI events.
