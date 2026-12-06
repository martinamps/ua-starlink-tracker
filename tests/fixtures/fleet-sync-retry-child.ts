// Child process for tests/fleet-sync-resume.test.ts: a second OS process on a
// shared database file that spends the cut run's one retry and then holds its
// write lock for holdMs before committing, so the test's own process asks for
// the same retry while the spend is still uncommitted. It leaves a mark beside
// its log once it holds the lock (.held), and writes what the spend returned
// ("null" or the run's start) to the log after the commit.
import { appendFileSync, writeFileSync } from "node:fs";
import { openDatabase } from "../../src/database/database";
import { spendFleetSyncRetry } from "../../src/scripts/fleet-sync";

const [dbPath, logPath, nowMs, holdMs] = process.argv.slice(2);

const db = openDatabase(dbPath);
db.exec("PRAGMA synchronous = OFF");

const got = db
  .transaction(() => {
    const start = spendFleetSyncRetry(db, Number(nowMs));
    appendFileSync(`${logPath}.held`, "held\n");
    Bun.sleepSync(Number(holdMs));
    return start;
  })
  .immediate();

writeFileSync(logPath, `${got}\n`);
db.close();
