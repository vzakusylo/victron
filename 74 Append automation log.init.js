// #replace-file true
const ROOT = '/data/home/nodered/grid-control-logs';
const DIR = ROOT + '/automations';
const EXT = 'jsonl';
// Cloud PIR recovery can backfill seven days.
const FOLDERS = [[DIR, EXT, 0], [ROOT + '/sensor-events', EXT, 8]];
// #include lib/history/day-writer.js
