import type { Database } from "bun:sqlite";
import { unixNow } from "./sql/windows";

/** Some reads also ask the clock (a shop-exit count ends by itself, a hangar
 * note on its day), so an answer is never kept longer than this. */
const KEPT_SEC = 10;
/** A date is a caller's to choose, and a day's answer can run to some MB:
 * past this many answers all are dropped. */
const MAX_ENTRIES = 32;

interface Kept {
  answers: Map<string, unknown>;
  /** The database's two change counts when `answers` were read. */
  stand: string;
  since: number;
}
const keptBy = new WeakMap<Database, Kept>();
/** The same for the reads that go through nothing Qatar's read writes. */
const keptPastQatarBy = new WeakMap<Database, Kept>();
const qatarChanges = new WeakMap<Database, number>();

const totalChanges = (db: Database) =>
  (db.query("SELECT total_changes() AS n").get() as { n: number }).n;

/**
 * Runs a write of Qatar's schedule read. It must touch Qatar's own tables and
 * meta rows alone, since it ends no answer kept with `pastQatar`.
 */
export function writeQatar<T>(db: Database, write: () => T): T {
  // What all other writes had changed by now; one of these inside another counts once.
  const others = totalChanges(db) - (qatarChanges.get(db) ?? 0);
  try {
    return write();
  } finally {
    qatarChanges.set(db, totalChanges(db) - others);
  }
}

/**
 * `read()` once per key until any row of the database changes: a write through
 * this handle moves total_changes(), one through another handle or process
 * data_version. So a kept answer is the one a new read would give, and the
 * requests between two writes share it. Asking for both counts costs some 2 µs,
 * so this is for reads that go through a whole day or table.
 *
 * Callers share the value and must not change it. Inside a transaction nothing
 * is kept, since a rollback takes rows back without moving either count.
 *
 * `pastQatar` is for a read that goes through none of Qatar's tables or meta
 * rows: it stays kept while writeQatar stores them.
 */
export function untilWrite<T>(db: Database, key: string, read: () => T, pastQatar = false): T {
  if (db.inTransaction) return read();
  const store = pastQatar ? keptPastQatarBy : keptBy;
  const n = totalChanges(db) - (pastQatar ? (qatarChanges.get(db) ?? 0) : 0);
  const { data_version } = db.query("PRAGMA data_version").get() as { data_version: number };
  const stand = `${n}|${data_version}`;
  const now = unixNow();
  let kept = store.get(db);
  if (!kept || kept.stand !== stand || Math.abs(now - kept.since) >= KEPT_SEC) {
    kept = { answers: new Map(), stand, since: now };
    store.set(db, kept);
  }
  if (kept.answers.has(key)) return kept.answers.get(key) as T;
  const value = read();
  if (kept.answers.size >= MAX_ENTRIES) kept.answers.clear();
  kept.answers.set(key, value);
  return value;
}
