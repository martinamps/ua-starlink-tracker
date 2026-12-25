/**
 * The "Latest changes" list on /fleet, and on each type's page, says of a newly
 * counted plane what the plane's own page says: "Starlink verified" only once
 * our checks have settled on Starlink. It used to say so of every plane the
 * day it was counted, those standing on a ferry out of a fit line or on one
 * read among them, while their pages said "Yes, not yet verified".
 */
import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { PROVIDER_LABEL } from "../src/components/fleet/providers";
import { computeFleetMovements, insertPipelineEvents } from "../src/database/database";
import { noteShopExit } from "../src/database/shop-exit";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { seedFullFleet } from "./fixtures/full-fleet";
import { bodyOf, makeFreshDb, readableText } from "./helpers";

const UNITED = SITES.united.canonicalHost;
const NOW = unixNow();
const LISTED_AT = NOW - DAY_SEC;
const TYPE = "Boeing 737 MAX 9";
const utcDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);

const VERIFIED = "Starlink verified";
const LISTED = PROVIDER_LABEL.starlink_listed;

/** Counted a day ago: what our checks have settled for the listing and the roster. */
function countedJet(
  db: Database,
  tail: string,
  settled: { listing: string | null; roster: string | null }
) {
  const status = { Starlink: "confirmed", Viasat: "negative" }[settled.roster ?? ""] ?? "unknown";
  db.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at,
       fleet, operated_by, starlink_status, verified_wifi, verified_at, sheet_listed_at, airline)
     VALUES (?, ?, 'test', 1, 1, 'mainline', 'United Airlines', ?, ?, ?, ?, 'UA')`
  ).run(tail, TYPE, status, settled.roster, settled.roster && LISTED_AT, LISTED_AT);
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, DateFound, TailNumber, OperatedBy, fleet,
       verified_wifi, airline)
     VALUES (?, 'StrLnk', '100', ?, ?, 'United Airlines', 'mainline', ?, 'UA')`
  ).run(TYPE, utcDay(LISTED_AT), tail, settled.listing);
}

function unitedRead(db: Database, tail: string, wifi: string) {
  db.query(
    `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider,
       tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 1, 'UA')`
  ).run(tail, NOW - 3600, wifi === "Starlink" ? 1 : 0, wifi);
}

/** Each newly counted plane, how it is counted, and the list's words for it. */
const PLANES = [
  ["N37601", "settled on Starlink", VERIFIED],
  ["N37602", "settled on the roster while the listing's newest reads are mixed", VERIFIED],
  ["N37603", "on its ferry out of a fit line, last read Viasat", LISTED],
  ["N37604", "on one Starlink read that has not settled", LISTED],
] as const;

function seed(): Database {
  const db = makeFreshDb();
  seedFullFleet(db);
  countedJet(db, "N37601", { listing: "Starlink", roster: "Starlink" });
  countedJet(db, "N37602", { listing: null, roster: "Starlink" });
  countedJet(db, "N37603", { listing: "Viasat", roster: "Viasat" });
  unitedRead(db, "N37603", "Viasat");
  const ferry = {
    flight_number: "UA3875",
    departure_airport: "KMLB",
    arrival_airport: "KIAH",
    departure_time: NOW - 2 * 3600,
  };
  expect(noteShopExit(db, "N37603", "UA", [ferry], NOW - 5 * 3600)).not.toBeNull();
  countedJet(db, "N37604", { listing: null, roster: null });
  unitedRead(db, "N37604", "Starlink");
  // The type's own column on the progress sheet, which its page draws from.
  db.query(
    `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
       verification_needed, sheet_updated, fetched_at)
     VALUES ('UA', 'mainline_nb', '39M', 197, 80, 6, 2, '12/06/2026 09:00', ?)`
  ).run(NOW);
  return db;
}

/** The words of the tail's row in the page's "Latest changes" list. */
function rowOf(html: string, tail: string): string {
  const list = html.slice(html.indexOf(">Latest changes<"));
  const row = new RegExp(`<a href="[^"]*#t-${tail}"[^>]*>([\\s\\S]*?)</a>`).exec(list);
  return readableText((row?.[1] ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ");
}

describe("the last 14 days and the planes' own pages", () => {
  let app: ReturnType<typeof createApp>;
  let fleet: string;
  let typePage: string;
  beforeAll(async () => {
    app = createApp(seed());
    fleet = (await bodyOf(app, "/fleet", UNITED)).text;
    typePage = (await bodyOf(app, "/fleet/737-max-9", UNITED)).text;
  });

  test.each(PLANES)("%s, %s: %s", async (tail, _how, words) => {
    const other = words === VERIFIED ? LISTED : VERIFIED;
    for (const [page, html] of Object.entries({ fleet, typePage })) {
      expect(rowOf(html, tail), page).toContain(words);
      expect(rowOf(html, tail), page).not.toContain(other);
    }
    const own = await bodyOf(app, `/fleet/${tail}`, UNITED);
    expect(own.status).toBe(200);
    expect(own.text.includes("probably has Starlink.")).toBe(words === LISTED);
  });

  test("a transition on the day a plane is counted gives way to its counted row", () => {
    const db = seed();
    db.query("UPDATE starlink_planes SET DateFound = ? WHERE DateFound = ?").run(
      utcDay(unixNow()),
      utcDay(LISTED_AT)
    );
    insertPipelineEvents(
      db,
      "UA",
      PLANES.map(([tail]) => ({
        tail,
        type_code: "39M",
        segment: "mainline_nb",
        event: "to_verification",
        mod_location: null,
      }))
    );
    const rows = computeFleetMovements(db, ["UA"]);
    for (const [tail, , words] of PLANES) {
      const kinds = rows.filter((m) => m.tail === tail).map((m) => m.kind);
      expect(kinds, tail).toEqual([words === VERIFIED ? "confirmed" : "listed"]);
    }
  });
});
