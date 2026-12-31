/**
 * A /fleet square or registry row in the "unknown" bucket said "Not checked
 * yet" from the settled reading alone, which one check doesn't make, while
 * the tail's own page showed the check. Such a plane now says what our checks
 * read, as its page does. The bucket stays: every count the squares add up
 * to, the fleet totals, the APIs and the equipped total are the same with the
 * checks logged as without them.
 *
 * Seeded on a fresh database, so each rule stands on rows the test wrote.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { PROVIDER_LABEL } from "../src/components/fleet/providers";
import { getFleetPageData } from "../src/database/database";
import { programmeHeadline, programmeRoster } from "../src/database/roster";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, jsonOf, makeFreshDb, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

function addCheck(db: Database, tail: string, provider: string, daysAgo: number) {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA100', NULL, 1, 'UA')`
  ).run(tail, now - daysAgo * DAY, provider === "Starlink" ? 1 : 0, provider);
}

/** The same fleet twice; only `withChecks` logs the checks. */
function seed(withChecks: boolean): Database {
  const db = makeFreshDb();
  // Equipped, listed and read: the lit squares.
  addPlane(db, "N1VER", "Starlink");
  addFleet(db, "N1VER", "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY });
  // Settled on another provider.
  addFleet(db, "N4VIA", "negative", { verifiedWifi: "Viasat", verifiedAt: now - 3 * DAY });
  // Never read.
  addFleet(db, "N5NEW", "unknown", { verifiedAt: null });
  // One clean read of Viasat, nothing settled (N17497 on 15 Dec).
  addFleet(db, "N5ONE", "unknown", { verifiedAt: null });
  // No list names it; read Starlink once, then Viasat, nothing settled.
  addFleet(db, "N5SKY", "unknown", { verifiedAt: null });
  // A check that never reached the plane's Wi-Fi is no read.
  addFleet(db, "N5ERR", "unknown", { verifiedAt: null });
  if (withChecks) {
    addCheck(db, "N1VER", "Starlink", 1);
    addCheck(db, "N4VIA", "Viasat", 3);
    addCheck(db, "N5ONE", "Viasat", 0.2);
    addCheck(db, "N5SKY", "Starlink", 3);
    addCheck(db, "N5SKY", "Viasat", 1);
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
       VALUES ('N5ERR', 'united', ?, NULL, NULL, 'Boeing 737-900', 'UA100', 'timeout', 1, 'UA')`
    ).run(now - HOUR);
  }
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  return db;
}

let checked: Database;
let bare: Database;
let html: string;

const page = async (db: Database, path: string) =>
  (
    await createApp(db).dispatch(
      req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
    )
  ).text();
const decode = (s: string) => s.replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&");
const squareTitle = (doc: string, tail: string) =>
  decode(doc.match(new RegExp(`<a href="#t-${tail}"[^>]* title="([^"]*)"`))?.[1] ?? "");
const rowLabel = (doc: string, tail: string) =>
  decode(doc.match(new RegExp(`<a id="t-${tail}"[^>]* aria-label="([^"]*)"`))?.[1] ?? "");

beforeAll(async () => {
  checked = seed(true);
  bare = seed(false);
  html = await page(checked, "/fleet");
});

describe("/fleet: a plane our checks have read never says it was not checked", () => {
  test("one read, nothing settled: the square and the row say what the check read", () => {
    expect(squareTitle(html, "N5ONE")).toBe(
      "N5ONE · No Starlink read yet: our one check read Viasat Wi-Fi"
    );
    expect(rowLabel(html, "N5ONE")).toContain(
      "No Starlink read yet: our one check read Viasat Wi-Fi"
    );
    expect(squareTitle(html, "N5SKY")).toBe(
      "N5SKY · Not confirmed: our latest check read Viasat Wi-Fi"
    );
  });

  test("a plane never read, or only by a failed check, still reads Not checked yet", () => {
    for (const tail of ["N5NEW", "N5ERR"]) {
      expect(squareTitle(html, tail)).toBe(`${tail} · ${PROVIDER_LABEL.unknown}`);
      expect(rowLabel(html, tail)).toContain(PROVIDER_LABEL.unknown);
    }
  });

  test("no square or row with a clean check in the log says Not checked yet", () => {
    const data = getFleetPageData(checked, ["UA"]);
    const read = new Set(
      (
        checked
          .query(
            `SELECT DISTINCT tail_number AS tail FROM starlink_verification_log
             WHERE error IS NULL AND tail_confirmed = 1 AND wifi_provider <> ''`
          )
          .all() as Array<{ tail: string }>
      ).map((r) => r.tail)
    );
    let seen = 0;
    for (const t of data.allTails) {
      if (!read.has(t.tail)) continue;
      seen++;
      expect(squareTitle(html, t.tail), t.tail).not.toContain(PROVIDER_LABEL.unknown);
      expect(rowLabel(html, t.tail), t.tail).not.toContain(PROVIDER_LABEL.unknown);
    }
    expect(seen).toBeGreaterThanOrEqual(4);
  });

  test("the legend names the bucket truly", async () => {
    const wider = `${PROVIDER_LABEL.unknown}, or checked but not settled`;
    expect(html).toContain(wider);
    // Without a read plane in the bucket, the legend keeps its own words.
    const plain = await page(bare, "/fleet");
    expect(plain).not.toContain(wider);
    expect(plain).toContain(PROVIDER_LABEL.unknown);
  });
});

describe("/fleet: the checks move no count", () => {
  test("the same planes are equipped with the checks logged as without", () => {
    const equipped = (db: Database) =>
      programmeRoster(db, "UA")
        .filter((r) => r.equipped)
        .map((r) => r.tail_number)
        .sort();
    expect(equipped(checked)).toEqual(equipped(bare));
    expect(programmeHeadline(checked, "UA")).toEqual(programmeHeadline(bare, "UA"));
  });

  test("every tail keeps its bucket, and every grid and fleet count is unchanged", () => {
    const a = getFleetPageData(checked, ["UA"]);
    const b = getFleetPageData(bare, ["UA"]);
    const buckets = (d: typeof a) => d.allTails.map((t) => [t.tail, t.provider]);
    expect(buckets(a)).toEqual(buckets(b));
    expect(a.allTails.filter((t) => t.provider === "unknown").length).toBeGreaterThanOrEqual(4);
    expect(a.bodyClass).toEqual(b.bodyClass);
    expect([a.totalFleet, a.totalStarlink]).toEqual([b.totalFleet, b.totalStarlink]);
    expect(a.byAirline).toEqual(b.byAirline);
    expect(a.carriers).toEqual(b.carriers);
    const fams = (d: typeof a) => d.families.map((f) => [f.family, f.total, f.starlink]);
    expect(fams(a)).toEqual(fams(b));
  });

  test("/api/data and /api/fleet-summary answer the same", async () => {
    // The response's own clock aside.
    const answer = async (db: Database, path: string) => {
      const { generatedAt: _, ...rest } = await jsonOf(createApp(db), path, UA);
      return rest;
    };
    for (const path of ["/api/data", "/api/fleet-summary"]) {
      expect(await answer(checked, path), path).toEqual(await answer(bare, path));
    }
  });
});
