/** The server's daily copy job, for tests/copy-database.test.ts, which sets
 * where the database and the copies are. `once` runs it and starts it again;
 * `cut` stops it, as a restart does, while the copy is being made. */
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { openDatabase } from "../../src/database/database";
import { watchedSources } from "../../src/database/source-health";
import { startDatabaseCopyJob } from "../../src/scripts/copy-database";
import { sleep } from "../../src/utils/sleep";

const inTemp = () => readdirSync(tmpdir()).length;

const db = openDatabase();
const job = startDatabaseCopyJob(db);
const watched = watchedSources(db).some((w) => w.id === "database_copy");
console.log(`watched before the first run: ${watched}`);
console.log(`in the temp folder after the start: ${inTemp()}`);

if (process.argv[2] === "once") {
  await job.tick();
  job.stop();
  startDatabaseCopyJob(db).stop();
} else {
  // Without the write-ahead log a writer holds readers off, so the copy waits
  // here with its folder made.
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("BEGIN EXCLUSIVE");
  const run = job.tick();
  while (inTemp() === 0) await sleep(5);
  job.stop();
  await run;
  db.exec("COMMIT");
}
db.close();
