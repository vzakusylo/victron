# Backup download fix (d#147) — note from the side session

- Deployed to the GX at 23:09 UTC 11 Nov: the flow tab label is now **d#147**. A later deploy must expect d#147 and bump to d#148 (the d#146 check in deploy scripts will abort otherwise).
- Changes (uncommitted) are in worktree `C:\learn\victron\.claude\worktrees\kamilla-linkedin-response-c9070e`, branch `backup-download-stream` (from cbcf1b4):
  - `27 Serve backup download.js`: streams the file (fs.createReadStream → msg.res._res), libs fs; change note 3.
  - `flows.json`: backup-fn-download-01 func/libs/wires, node `backup-file-read-01` deleted, label d#147.
  - `docs/backup-restore.md`, `docs/heat-pump-work-log.md` (row d#147).
  - flows.json / work log will conflict textually with other work on heat-pump-automations; merge by hand.
- Node-RED was overloaded by the old buffered download (≈100 % CPU in V8 GC threads, load 8–10); the Venus OS watchdog rebooted the GX at 23:14:52 UTC ("load average too high"). After the reboot, with the fix: 46.3 MB downloaded in 3.4 s, sha256 equal, load ~2.5, /settings < 0.1 s. Verified.
