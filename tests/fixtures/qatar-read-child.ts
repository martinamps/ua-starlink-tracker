// Child process for tests/qatar-read-resume.test.ts: one real OS process on a
// shared database file, reading from a stand-in for Qatar that asks no host.
// Every call it makes is appended to its own log before it "answers"; the last
// line is "# <outcome> <resumed_at>". It runs on the wall clock, shifted by
// offsetMs, so a second child can be the process that boots half a minute on.
// It leaves a mark beside its log when it is up (.ready), when its run comes
// due (.due) and the first time it waits on another process's read (.followed).
//
// dieAt "<where>:<k>" has it kill itself outright at one exact place of the
// call with index k, so a test chooses what a kill loses instead of finding
// out where a signal from outside happened to land:
//   taken:k    call k is stored as taken, and not yet made (nor logged)
//   flying:k   call k is made (logged), its answer not yet stored
//   between:k  call k-1 is answered and stored, call k not yet taken
import { appendFileSync, existsSync } from "node:fs";
import type { fetchByRoute } from "../../src/api/qatar-status";
import { openDatabase } from "../../src/database/database";
import { ingestQatarSchedule } from "../../src/scripts/qatar-schedule-ingester";

const [dbPath, logPath, goPath, processId, mode, callMs, offsetMs, dieAt] = process.argv.slice(2);
const [dieWhere, dieCall] = (dieAt ?? "never:0").split(":");
const die = (): never => {
  process.kill(process.pid, "SIGKILL");
  // The signal may take a moment to arrive: do nothing more until it has.
  for (;;) {}
};

const db = openDatabase(dbPath);
// The test is about who takes which call, not about surviving power loss.
db.exec("PRAGMA synchronous = OFF");
// The same-instant test holds the write lock until both children have come
// due; a child kept from the processor meanwhile must not give up on it.
db.exec("PRAGMA busy_timeout = 30000");

appendFileSync(`${logPath}.ready`, "ready\n");
while (!existsSync(goPath)) await Bun.sleep(2);

let made = 0;
const fetchRoute = (async (origin: string, destination: string, date: string) => {
  if (dieWhere === "taken" && made === Number(dieCall)) die();
  appendFileSync(logPath, `${origin}-${destination}-${date}\n`);
  if (dieWhere === "flying" && made === Number(dieCall)) die();
  made++;
  await Bun.sleep(Number(callMs));
  return [];
}) as unknown as typeof fetchByRoute;

// isCurrent is asked before each call is taken and after each answer, so the
// asking numbered 2k+1 comes just before call k is taken.
let askings = 0;
const isCurrent = () => {
  if (dieWhere === "between" && ++askings === 2 * Number(dieCall) + 1) die();
  return true;
};

appendFileSync(`${logPath}.due`, "due\n");
const stats = await ingestQatarSchedule(
  db,
  fetchRoute,
  { isCurrent, resuming: mode === "resume" },
  {
    clock: () => Date.now() + Number(offsetMs),
    delayMs: 0,
    processId,
    wait: () => {
      if (!existsSync(`${logPath}.followed`)) appendFileSync(`${logPath}.followed`, "followed\n");
      return Bun.sleep(25);
    },
  }
);
appendFileSync(logPath, `# ${stats.outcome} ${stats.resumed_at}\n`);
db.close();
