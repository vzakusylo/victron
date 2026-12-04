// An in-flight filesystem operation cannot survive a node restart.
context.set("gridHourCheckpoint", undefined);
