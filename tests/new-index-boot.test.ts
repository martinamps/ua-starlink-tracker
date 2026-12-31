/**
 * A start that brings a new index reads that index's table only. A full
 * ANALYZE holds the write lock while it reads every index, about ten seconds
 * on the live size (9 Dec 2026), and the old process stands still meanwhile.
 */

import { expect, test } from "bun:test";
import { migrate } from "../src/database/database";
import { makeFreshDb } from "./helpers";

const NEWEST = "idx_fa_route";
const STAMP = "schema:analyzed_indexes";

test("a new index gets statistics without a fresh read of the other tables", () => {
  const db = makeFreshDb();
  db.exec(`
    INSERT INTO flown_assignments (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number, first_seen, last_seen)
      VALUES ('UA', 'UA1', '2026-12-01', 'SFO', 'EWR', 'N1', 1, 1), ('UA', 'UA2', '2026-12-01', 'DEN', 'EWR', 'N2', 1, 1);
    INSERT INTO adsb_observations (observed_at, tail_number, airborne, provider) VALUES (1, 'N1', 1, 't'), (2, 'N2', 1, 't');
    ANALYZE;
    UPDATE sqlite_stat1 SET stat = '2 7' WHERE idx = 'idx_adsb_obs_at';
    DELETE FROM sqlite_stat1 WHERE idx = '${NEWEST}';
  `);
  const stamp = () =>
    (db.query("SELECT value FROM meta WHERE key = ?").get(STAMP) as { value: string }).value;
  const all = stamp();
  expect(all.split(",")).toContain(NEWEST);
  db.query("UPDATE meta SET value = ? WHERE key = ?").run(
    all
      .split(",")
      .filter((n) => n !== NEWEST)
      .join(","),
    STAMP
  );

  migrate(db);

  const stat = (idx: string) =>
    (db.query("SELECT stat FROM sqlite_stat1 WHERE idx = ?").get(idx) as { stat: string } | null)
      ?.stat;
  expect(stat(NEWEST)).toBe("2 1 1");
  expect(stat("idx_adsb_obs_at")).toBe("2 7");
  expect(stamp()).toBe(all);
  db.close();
});
