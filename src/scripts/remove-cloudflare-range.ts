/**
 * Stops trusting a Cloudflare range that a read added at run time
 * (cloudflare-ranges.ts). In the app's container:
 *
 *   bun src/scripts/remove-cloudflare-range.ts 203.0.113.0/24
 *
 * Prints what it changed, and exits 1 when it changed nothing. Opens the
 * database without migrating it: the running server owns the schema.
 */
import { openDatabase } from "../database/database";
import { removeAddedCloudflareRange } from "./cloudflare-ranges";

const range = process.argv[2];
if (!range || process.argv.length > 3) {
  console.error("usage: bun src/scripts/remove-cloudflare-range.ts <range, e.g. 203.0.113.0/24>");
  process.exit(2);
}

const db = openDatabase();
try {
  const r = removeAddedCloudflareRange(db, range);
  const list = r.added.length > 0 ? r.added.join(", ") : "none";
  if ("refused" in r) {
    console.log(`Nothing changed: ${r.refused}.`);
    console.log(`Added ranges held: ${list}.`);
    process.exitCode = 1;
  } else {
    console.log(`Removed ${r.removed} from the added ranges (both stored copies).`);
    console.log(`Added ranges held now: ${list}.`);
    console.log("Every running process stops trusting it at its next hourly pass.");
    if (r.stillPublished) {
      const at = r.readAt ? new Date(r.readAt).toISOString() : "the last read";
      console.log(
        `Cloudflare still listed it at the last good read (${at}), so the next read adds it again; keeping it out takes a code change.`
      );
    }
  }
} finally {
  db.close();
}
