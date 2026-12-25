/**
 * Shows which readers of Qatar's and Alaska's sites were refused by them, and
 * lets one ask again (database/reader-hold.ts). In the app's container:
 *
 *   bun run reader-hold                        # every reader's state
 *   bun run reader-hold clear qatar_schedule   # that reader may ask again
 *
 * Asks no site anything itself. Opens the database without migrating it: the
 * running server owns the schema.
 */
import { openDatabase } from "../database/database";
import { type HeldReader, READER_SITES, clearHold, readerStatus } from "../database/reader-hold";

const readers = Object.keys(READER_SITES) as HeldReader[];
const [action, name] = process.argv.slice(2);
const reader = readers.find((r) => r === name);
if (action !== undefined && !(action === "clear" && reader)) {
  console.error(`usage: bun run reader-hold [clear <${readers.join("|")}>]`);
  process.exit(2);
}

const time = (ms: number | null) => (ms === null ? "never" : new Date(ms).toISOString());
const db = openDatabase();
try {
  if (reader) {
    clearHold(db, reader);
    console.log(`${reader} may ask again: at its job's next run, robots.txt first.`);
  }
  for (const r of readers) {
    const s = readerStatus(db, r);
    const why = s.reason ? `, last refusal ${s.reason} at ${time(s.refusedAt)}` : "";
    const silent = s.silentRuns ? `, ${s.silentRuns} reads in a row unanswered or broken off` : "";
    const next = s.state === "paused" ? `, one try after ${time(s.nextTryAt)}` : "";
    console.log(`${r}: ${s.state}${why}${silent}${next}`);
  }
} finally {
  db.close();
}
