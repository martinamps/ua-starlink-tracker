/**
 * Points equal texts in `columns` at one string, in place. SQLite hands out a
 * new string for every cell, so rows that name the same few thousand flights
 * and planes hundreds of thousands of times hold each name as often. For a
 * caller that keeps a whole table in memory; it changes no value.
 */
export function shareText<T extends object>(rows: T[], columns: ReadonlyArray<keyof T>): T[] {
  const first = new Map<unknown, unknown>();
  for (const row of rows) {
    for (const column of columns) {
      const text = row[column];
      if (typeof text !== "string") continue;
      const same = first.get(text);
      if (same === undefined) first.set(text, text);
      else row[column] = same as T[keyof T];
    }
  }
  return rows;
}
