/**
 * One definition of "equipped": the SQL predicate and its JS twin must agree
 * on every evidence combination, and every surface that counts Starlink tails
 * must count the same set.
 */

import { describe, expect, test } from "bun:test";
import {
  countStarlinkPlanes,
  getFleetPageData,
  getFlightAssignments,
  getHubStats,
  updateFlights,
} from "../src/database/database";
import { getSheetModNotes } from "../src/database/sheet-mod-notes";
import {
  equippedSql,
  isEquipped,
  isStarlinkProvider,
  modHoldSql,
  rowEvidence,
  shopExitColumnsSql,
  shopExitCounts,
  starlinkFlag,
  tailEquippedSql,
  tailEvidence,
} from "../src/database/sql/equipped";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import {
  MOD_UNDATED_DAYS,
  addDays,
  modHoldsUntil,
  modNoteHolds,
  utcToday,
} from "../src/utils/sheet-mod-note";
import { makeSyntheticDb, stampShopExit } from "./helpers";

const LISTINGS = [undefined, null, "Starlink", "Viasat", "None", ""] as const;
const SETTLES = [undefined, null, "unknown", "confirmed", "negative"] as const;
// The sheet's hangar note: none, one that holds, one the sheet doubts, one
// lapsed; and an induction note due ahead, one whose day has passed (the jet
// in the shop), one past its cap, and one due ahead on a tail we have read
// Starlink on once.
const NOTES = [
  "none",
  "holds",
  "unsure",
  "lapsed",
  "induction",
  "induction_past",
  "induction_lapsed",
  "induction_read",
] as const;
const NOTE_HOLDS = new Set<(typeof NOTES)[number]>(["holds", "induction", "induction_past"]);
// A ferry out of a fit line (evidence 7), crossed with the notes that matter
// to it: none, and one that holds. Every 737-800 here: Wichita counts it,
// Melbourne's 737-800s are unmeasured. "discovery" is a counting exit on a
// listing our own discovery wrote.
// "closed": a Wichita 737-800 exit, its line closed before the ferry left.
const EXITS = ["none", "counts", "lapsed", "unmeasured", "closed", "untied", "discovery"] as const;
const EXIT_NOTES = new Set<(typeof NOTES)[number]>(["none", "holds"]);

function seeded() {
  const db = makeSyntheticDb();
  const cases: Array<{
    tail: string;
    listed: { verified_wifi: string | null } | null;
    fleet: { starlink_status: string | null } | null;
    inMod: boolean;
    shopExit: boolean;
  }> = [];
  let i = 0;
  const today = utcToday();
  const now = unixNow();
  for (const note of NOTES) {
    for (const wifi of LISTINGS) {
      for (const status of SETTLES) {
        for (const exit of EXIT_NOTES.has(note) ? EXITS : (["none"] as const)) {
          const tail = `N${100 + i++}EQ`;
          if (note.startsWith("induction")) {
            const n = {
              tail,
              station: "TPA",
              started: addDays(
                today,
                note === "induction_past"
                  ? -1
                  : note === "induction_lapsed"
                    ? -MOD_UNDATED_DAYS - 1
                    : 1
              ),
              due_back: null,
              unsure: false,
              induction: true,
            };
            db.query(
              `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure, holds_until, read_at, induction)
             VALUES ('UA', ?, ?, ?, NULL, 0, ?, 1, 1)`
            ).run(tail, n.station, n.started, modHoldsUntil(n));
            if (note === "induction_read") {
              db.query(
                `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
               VALUES (?, 'united', 1, 1, 'Starlink', 1, 'UA')`
              ).run(tail);
            }
          } else if (note !== "none") {
            const n = {
              tail,
              station: "MIA",
              started: addDays(today, -40),
              due_back: addDays(today, note === "lapsed" ? -10 : 10),
              unsure: note === "unsure",
            };
            db.query(
              `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, due_back, unsure, holds_until, read_at)
             VALUES ('UA', ?, ?, ?, ?, ?, ?, 1)`
            ).run(tail, n.station, n.started, n.due_back, n.unsure ? 1 : 0, modHoldsUntil(n));
          }
          seedCase(tail, wifi, status, NOTE_HOLDS.has(note), exit);
        }
      }
    }
  }
  return { db, cases };

  function seedCase(
    tail: string,
    wifi: (typeof LISTINGS)[number],
    status: (typeof SETTLES)[number],
    inMod: boolean,
    exit: (typeof EXITS)[number]
  ) {
    const gid = exit === "discovery" ? "discovery" : "0";
    if (wifi !== undefined) {
      db.query(
        `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
         VALUES ('Boeing 737-800', 'Starlink', ?, '2026-01-01', ?, 'United Airlines', 'mainline', ?, 'UA')`
      ).run(gid, tail, wifi);
    }
    if (status !== undefined) {
      db.query(
        `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, verified_wifi, airline)
         VALUES (?, 'Boeing 737-800', 'fr24', 1, 1, 'mainline', ?, ?, 'UA')`
      ).run(
        tail,
        status,
        status === "confirmed" ? "Starlink" : status === "negative" ? "Viasat" : null
      );
    }
    let stamp = null;
    if (status !== undefined && exit !== "none") {
      const at = now - (exit === "lapsed" ? 6 : 1) * DAY_SEC;
      stamp = {
        shop_exit_at: at,
        shop_exit_station: exit === "unmeasured" ? "MLB" : "IAB",
        shop_exit_family: exit === "closed" ? "B737-800" : "B737-MAX8",
        sheet_listed_at: exit === "untied" ? at - 4 * DAY_SEC : at - 3600,
      };
      stampShopExit(db, tail, {
        at,
        station: stamp.shop_exit_station,
        family: stamp.shop_exit_family,
        listedAt: stamp.sheet_listed_at,
      });
    }
    cases.push({
      tail,
      listed: wifi === undefined ? null : { verified_wifi: wifi },
      fleet: status === undefined ? null : { starlink_status: status },
      inMod,
      shopExit: wifi !== undefined && shopExitCounts({ airline: "UA", sheet_gid: gid }, stamp, now),
    });
  }
}

describe("equipped: SQL predicate and JS twin", () => {
  test("agree on every listing × settle combination", () => {
    const { db, cases } = seeded();
    const sqlEquipped = new Set(
      (
        db
          .query(`SELECT TailNumber AS t FROM starlink_planes sp WHERE ${equippedSql("sp")}`)
          .all() as { t: string }[]
      ).map((r) => r.t)
    );
    for (const c of cases) {
      expect(sqlEquipped.has(c.tail), c.tail).toBe(isEquipped(tailEvidence(c)));
      const probe = db.query(`SELECT ${tailEquippedSql("?")} AS e`).get(c.tail) as { e: number };
      expect(probe.e === 1, c.tail).toBe(isEquipped(tailEvidence(c)));
    }
    db.close();
  });

  test("the shop-exit column is 1 exactly where the count stands on the exit alone", () => {
    const { db, cases } = seeded();
    const kinds = cases.map((c) => tailEvidence(c));
    // The matrix reaches the new evidence, over each thing it outranks.
    expect(kinds).toContain("shop_exit");
    for (const over of ["settled_negative", "verified_other", "in_mod"] as const) {
      expect(
        cases.some((c) => c.shopExit && tailEvidence({ ...c, shopExit: false }) === over)
      ).toBe(true);
    }
    const rows = db
      .query(`SELECT TailNumber AS t, ${shopExitColumnsSql("sp")} FROM starlink_planes sp`)
      .all() as { t: string; shop_exit: number }[];
    for (const r of rows) {
      const c = cases.find((x) => x.tail === r.t) as (typeof cases)[number];
      expect(r.shop_exit === 1, r.t).toBe(tailEvidence(c) === "shop_exit");
    }
    db.close();
  });

  test("the JS twin's notes, read as the tail pages read them, hold the same tails", () => {
    const { db, cases } = seeded();
    const jsHeld = new Set(
      getSheetModNotes(db, "UA")
        .filter((n) => modNoteHolds(n))
        .map((n) => n.tail)
    );
    const sqlHeld = new Set(
      (
        db
          .query(
            `SELECT o.tail_number AS t FROM sheet_mod_notes o
             WHERE ${modHoldSql("o.tail_number", "o.airline")}`
          )
          .all() as { t: string }[]
      ).map((r) => r.t)
    );
    expect([...jsHeld].sort()).toEqual([...sqlHeld].sort());
    // Never NULL, or NOT of it would drop a held listing from the uncounted list too.
    const nulls = db
      .query(`SELECT COUNT(*) AS n FROM starlink_planes sp WHERE (${equippedSql("sp")}) IS NULL`)
      .get() as { n: number };
    expect(nulls.n).toBe(0);
    expect([...jsHeld].sort()).toEqual(
      cases
        .filter((c) => c.inMod)
        .map((c) => c.tail)
        .sort()
    );
    db.close();
  });

  test("a listing names a provider or it doesn't: 'None' and '' are other providers", () => {
    for (const verified_wifi of ["None", ""]) {
      expect(tailEvidence({ listed: { verified_wifi }, fleet: null })).toBe("verified_other");
    }
    expect(
      tailEvidence({ listed: { verified_wifi: null }, fleet: { starlink_status: null } })
    ).toBe("listed");
  });

  test("tailEquippedSql with an airline reads only that airline's listing", () => {
    const db = makeSyntheticDb();
    const list = (airline: string, wifi: string | null) =>
      db
        .query(
          `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
           VALUES ('ERJ-175', 'Starlink', '0', '2026-01-01', 'N200XA', 'SkyWest', 'express', ?, ?)`
        )
        .run(wifi, airline);
    list("AS", "Starlink");
    list("UA", "Viasat");
    const probe = (airline?: string) =>
      (
        db
          .query(`SELECT ${airline ? tailEquippedSql("?", "?") : tailEquippedSql("?")} AS e`)
          .get(...(airline ? ["N200XA", airline] : ["N200XA"])) as { e: number }
      ).e;
    expect(probe("AS")).toBe(1);
    expect(probe("UA")).toBe(0);
    expect(probe("HA")).toBe(0);
    expect(probe()).toBe(1);
    db.close();
  });

  test("a negative settle only un-equips the listing under the same airline", () => {
    const db = makeSyntheticDb();
    db.query(
      `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, airline)
       VALUES ('ERJ-175', 'Starlink', '0', '2026-01-01', 'N201XA', 'SkyWest', 'express', 'Starlink', 'AS')`
    ).run();
    db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, verified_wifi, airline)
       VALUES ('N201XA', 'ERJ-175', 'fr24', 1, 1, 'express', 'negative', 'Viasat', 'UA')`
    ).run();
    const e = db.query(`SELECT ${tailEquippedSql("?", "?")} AS e`).get("N201XA", "AS") as {
      e: number;
    };
    expect(e.e).toBe(1);
    expect(
      isEquipped(
        tailEvidence({
          listed: { verified_wifi: "Starlink" },
          fleet: { starlink_status: "negative" },
        })
      )
    ).toBe(false);
    db.close();
  });

  test("a negative settle outranks any listing; an unlisted confirm is not equipped", () => {
    expect(
      tailEvidence({
        listed: { verified_wifi: "Starlink" },
        fleet: { starlink_status: "negative" },
      })
    ).toBe("settled_negative");
    expect(tailEvidence({ listed: null, fleet: { starlink_status: "confirmed" } })).toBe(
      "fleet_confirmed"
    );
    expect(isEquipped("fleet_confirmed")).toBe(false);
    expect(starlinkFlag("fleet_confirmed")).toBe(1);
    expect(starlinkFlag("unknown")).toBeNull();
  });

  test("check-flight rows classify with the same ranking", () => {
    const { db, cases } = seeded();
    const now = Math.floor(Date.now() / 1000);
    for (const c of cases) {
      if (!c.listed) continue;
      updateFlights(db, c.tail, [
        {
          flight_number: `UA${c.tail.slice(1, 4)}`,
          departure_airport: "SFO",
          arrival_airport: "ORD",
          departure_time: now + 3600,
          arrival_time: now + 7200,
        },
      ]);
    }
    const rows = getFlightAssignments(
      db,
      cases.map((c) => `UA${c.tail.slice(1, 4)}`),
      now,
      now + 86400,
      "UA"
    );
    // A listing held by a hangar note is left out, like an unlisted tail.
    expect(rows.length).toBe(cases.filter((c) => c.listed && tailEvidence(c) !== "in_mod").length);
    expect(cases.some((c) => tailEvidence(c) === "in_mod")).toBe(true);
    for (const r of rows) {
      const c = cases.find((x) => x.tail === r.tail_number);
      expect(rowEvidence(r), r.tail_number).toBe(tailEvidence(c as (typeof cases)[number]));
    }
    for (const c of cases) {
      if (!c.listed) continue;
      const logged = db
        .query("SELECT starlink FROM flight_assignment_log WHERE tail_number = ?")
        .get(c.tail) as { starlink: number | null };
      expect(logged.starlink, c.tail).toBe(starlinkFlag(tailEvidence(c)));
    }
    db.close();
  });

  test("a hangar note holds back only a listing nobody has observed", () => {
    const listed = { verified_wifi: null };
    expect(tailEvidence({ listed, fleet: null, inMod: true })).toBe("in_mod");
    expect(isEquipped("in_mod")).toBe(false);
    expect(starlinkFlag("in_mod")).toBe(0);
    expect(tailEvidence({ listed: { verified_wifi: "Starlink" }, fleet: null, inMod: true })).toBe(
      "verified"
    );
    expect(tailEvidence({ listed: null, fleet: null, inMod: true })).toBe("unknown");
    expect(modNoteHolds({ unsure: true, holds_until: "9999-12-31" })).toBe(false);
    expect(modNoteHolds({ unsure: false, holds_until: "2000-01-01" })).toBe(false);
    expect(modNoteHolds(null)).toBe(false);
  });

  test("every equipped tail renders in a Starlink provider bucket", () => {
    const { db } = seeded();
    const page = getFleetPageData(db, ["UA"]);
    const buckets = page.allTails.filter((t) => isStarlinkProvider(t.provider));
    expect(buckets.length).toBe(page.totalStarlink);
    // The seed covers every evidence combination, so both buckets are present:
    // a square that is counted but unconfirmed must not fall back to "unknown".
    expect(buckets.some((t) => t.provider === "starlink")).toBe(true);
    expect(buckets.some((t) => t.provider === "starlink_listed")).toBe(true);
    db.close();
  });

  test("headline, hub card and /fleet count the same tails", () => {
    const { db, cases } = seeded();
    const onRoster = cases.filter((c) => c.fleet && isEquipped(tailEvidence(c))).length;
    const headline = countStarlinkPlanes(db, "UA");
    expect(headline).toBe(cases.filter((c) => isEquipped(tailEvidence(c))).length);
    const page = getFleetPageData(db, ["UA"]);
    expect(page.totalStarlink).toBe(onRoster);
    expect(page.families.reduce((s, f) => s + f.starlink, 0)).toBe(page.totalStarlink);
    expect(getHubStats(db, ["UA"])[0].starlink).toBe(headline);
    db.close();
  });
});
