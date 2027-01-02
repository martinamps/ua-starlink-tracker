/**
 * What it takes for erased text to leave the database's files, not only its
 * rows: the old bytes in the main file are overwritten as they are replaced,
 * and the write-ahead log, which holds older copies of whole pages, is emptied.
 */

import type { Database } from "bun:sqlite";

/** Runs `write` with secure_delete on, and sets the connection back after. */
export function withSecureDelete<T>(db: Database, write: () => T): T {
  const { secure_delete: before } = db.query("PRAGMA secure_delete").get() as {
    secure_delete: number;
  };
  db.exec("PRAGMA secure_delete = ON");
  try {
    return write();
  } finally {
    // 2 is SQLite's "fast" setting, which ON would not give back.
    db.exec(`PRAGMA secure_delete = ${before === 2 ? "FAST" : before}`);
  }
}

/**
 * Moves the log into the main file and empties it. Never waits: if another
 * process is using the database, it returns false and a later call finishes it.
 */
export function emptyWriteAheadLog(db: Database): boolean {
  const { timeout } = db.query("PRAGMA busy_timeout").get() as { timeout: number };
  db.exec("PRAGMA busy_timeout = 0");
  try {
    const { busy } = db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
    return busy === 0;
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}
