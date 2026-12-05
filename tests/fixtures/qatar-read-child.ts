// Child process for tests/qatar-read-resume.test.ts: one real OS process on a
// shared database file, reading from a stand-in for Qatar that asks no host.
// Every call it makes is appended to its own log before it "answers"; the last
// line is "# <outcome> <resumed_at>". It runs on the wall clock, shifted by
// offsetMs, so a second child can be the process that boots half a minute on.
import { appendFileSync, existsSync } from "node:fs";
import type { fetchByRoute } from "../../src/api/qatar-status";
import { openDatabase } from "../../src/database/database";
import { ingestQatarSchedule } from "../../src/scripts/qatar-schedule-ingester";

const [dbPath, logPath, goPath, processId, mode, callMs, offsetMs] = process.argv.slice(2);

const db = openDatabase(dbPath);
// The test is about who takes which call, not about surviving power loss.
db.exec("PRAGMA synchronous = OFF");

appendFileSync(`${logPath}.ready`, "ready\n");
while (!existsSync(goPath)) await Bun.sleep(2);

const fetchRoute = (async (origin: string, destination: string, date: string) => {
  appendFileSync(logPath, `${origin}-${destination}-${date}\n`);
  await Bun.sleep(Number(callMs));
  return [];
}) as unknown as typeof fetchByRoute;

const stats = await ingestQatarSchedule(
  db,
  fetchRoute,
  { isCurrent: () => true, resuming: mode === "resume" },
  {
    clock: () => Date.now() + Number(offsetMs),
    delayMs: 0,
    processId,
    wait: () => Bun.sleep(25),
  }
);
appendFileSync(logPath, `# ${stats.outcome} ${stats.resumed_at}\n`);
db.close();
