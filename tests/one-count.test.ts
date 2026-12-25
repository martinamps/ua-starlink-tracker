/**
 * One count of verified and unverified tails, on every United surface.
 *
 * In November 2026 the same day's /fleet gave 732 verified and 7 unverified,
 * /api/data's fleetStats 6 unverified, and /api/mismatches' summary 729
 * "verified_starlink": three rules for one split. The snapshot cannot show
 * that (every equipped tail in it is verified on both tables), so a copy of
 * it is seeded with the states that told the rules apart, and every surface
 * is then held to the others. Nothing here pins a figure.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { getFleetPageData, getStarlinkPlanes } from "../src/database/database";
import { equippedSql, equippedTier, observedStarlinkSql } from "../src/database/sql/equipped";
import { getTailRecord } from "../src/database/tails";
import { createApp } from "../src/server/app";
import { bodyOf, jsonOf, snapshotInMemory } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const now = Math.floor(Date.now() / 1000);
const DAY = 86400;

let db: Database;
let app: ReturnType<typeof createApp>;

const setListing = (tail: string, wifi: string | null, at: number | null = now - DAY) =>
  db
    .query(
      "UPDATE starlink_planes SET verified_wifi = ?, verified_at = ? WHERE TailNumber = ? AND airline = 'UA'"
    )
    .run(wifi, at, tail);

const setRoster = (tail: string, status: string, wifi: string | null, firstRead = false) =>
  db
    .query(
      `UPDATE united_fleet SET starlink_status = ?, verified_wifi = ?, first_read_counted_at = ?
       WHERE tail_number = ? AND airline = 'UA'`
    )
    .run(status, wifi, firstRead ? now - DAY : null, tail);

function read(tail: string, provider: string, at: number, confirmed = true) {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, '', 'UA1', NULL, ?, 'UA')`
  ).run(tail, at, provider === "Starlink" ? 1 : 0, provider, confirmed ? 1 : 0);
}

/** The states of November 2026, each on a tail the snapshot counts. */
const SEEDED = {
  // The listing's verdict was cleared by mixed reads; the roster's settled
  // Starlink reading still stands. Verified.
  rosterOnly: "N130SY",
  rosterOnlyToo: "N89315",
  // The reverse: the listing reads Starlink and the roster holds no reading.
  // Its roster status stays "confirmed": with "unknown" the roster-status
  // rule counted it unverified, which offset confirmedNoReading and let that
  // rule pass this file. Each direction is seeded alone further down.
  listingOnly: "N751YX",
  // Counted, the roster calls it confirmed, and no reading on either table
  // names Starlink. The row /api/data once left out of its unverified.
  confirmedNoReading: "N144SY",
  // Counted on one read of ours (first-read rule): no verdict anywhere yet.
  firstRead: "N157SY",
  // Counted on the sheet's listing alone.
  sheetAlone: "N200SY",
  // The listing reads Starlink, the roster settled it negative: not counted.
  listingUnderNegative: "N208SY",
};
/** A listing whose verdict was written long after the check it rests on. */
const STALE_VERDICT = "N77258";

beforeAll(() => {
  db = snapshotInMemory();
  setListing(SEEDED.rosterOnly, null);
  setListing(SEEDED.rosterOnlyToo, null);
  setRoster(SEEDED.listingOnly, "confirmed", null);
  setListing(SEEDED.confirmedNoReading, null);
  setRoster(SEEDED.confirmedNoReading, "confirmed", null);
  setListing(SEEDED.firstRead, null);
  setRoster(SEEDED.firstRead, "unknown", null, true);
  setListing(SEEDED.sheetAlone, null, null);
  setRoster(SEEDED.sheetAlone, "unknown", null);
  setRoster(SEEDED.listingUnderNegative, "negative", "Viasat");

  db.query("DELETE FROM starlink_verification_log WHERE tail_number = ?").run(STALE_VERDICT);
  read(STALE_VERDICT, "Viasat", now - 24 * DAY);
  read(STALE_VERDICT, "Viasat", now - 20 * DAY);
  // A newer read of another aircraft on its flight: no check of this tail.
  read(STALE_VERDICT, "Starlink", now - 2 * DAY, false);
  setListing(STALE_VERDICT, "Viasat", now - 12 * DAY);
  app = createApp(db);
});

const html = async (path: string, host = UA) => {
  const { status, text } = await bodyOf(app, path, host);
  if (status !== 200) throw new Error(`${path} → ${status}`);
  return text;
};

/** The tails /fleet draws in each Starlink square, read off the page itself. */
async function fleetPageTiers() {
  const page = await html("/fleet");
  const tails = (suffix: string) =>
    [...page.matchAll(/aria-label="(\S+) [^"]*· ([^"]*)"/g)]
      .filter((m) => m[2] === suffix)
      .map((m) => m[1])
      .sort();
  return {
    verified: tails("Starlink"),
    listed: tails("Probably Starlink (listed, not yet verified)"),
  };
}

describe("the tier rule and its SQL twin", () => {
  test("agree on every counted listing", () => {
    const rows = db
      .query(
        `SELECT sp.TailNumber AS tail,
                ${observedStarlinkSql("sp.TailNumber", "sp.airline")} AS observed,
                EXISTS (SELECT 1 FROM starlink_planes l
                        WHERE l.TailNumber = sp.TailNumber AND l.airline = sp.airline
                          AND l.verified_wifi = 'Starlink') AS listed_verified,
                (SELECT uf.verified_wifi FROM united_fleet uf
                 WHERE uf.tail_number = sp.TailNumber AND uf.airline = sp.airline) AS fleet_wifi
         FROM starlink_planes sp WHERE ${equippedSql("sp")}`
      )
      .all() as Array<{
      tail: string;
      observed: number;
      listed_verified: number;
      fleet_wifi: string | null;
    }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const tier = equippedTier({
        listedVerified: r.listed_verified === 1,
        fleetWifi: r.fleet_wifi,
      });
      expect(`${r.tail} ${tier}`).toBe(`${r.tail} ${r.observed === 1 ? "verified" : "listed"}`);
    }
  });

  test("a roster reading counts however it is cased or padded, and no other does", () => {
    const tier = (fleetWifi: string | null) => equippedTier({ listedVerified: false, fleetWifi });
    expect(tier("Starlink")).toBe("verified");
    expect(tier(" starlink ")).toBe("verified");
    for (const other of [null, "", "None", "Viasat", "Starlink?", "StrLnk"]) {
      expect(tier(other)).toBe("listed");
    }
    expect(equippedTier({ listedVerified: true, fleetWifi: "Viasat" })).toBe("verified");
  });
});

describe("United's surfaces give one split of the count", () => {
  test("the seeded states land where the rule puts them on /fleet", async () => {
    const tiers = await fleetPageTiers();
    expect(tiers.verified).toContain(SEEDED.rosterOnly);
    expect(tiers.verified).toContain(SEEDED.rosterOnlyToo);
    expect(tiers.verified).toContain(SEEDED.listingOnly);
    expect(tiers.listed).toEqual(
      [SEEDED.confirmedNoReading, SEEDED.firstRead, SEEDED.sheetAlone].sort()
    );
    const drawn = [...tiers.verified, ...tiers.listed];
    expect(drawn).not.toContain(SEEDED.listingUnderNegative);
    expect(drawn).not.toContain(STALE_VERDICT);
  });

  test("/fleet, /api/data, /api/mismatches, the CSV and /api/fleet-summary agree", async () => {
    const tiers = await fleetPageTiers();
    const counted = tiers.verified.length + tiers.listed.length;

    const page = getFleetPageData(db, "UA");
    const drawn = page.allTails.filter((t) => t.provider.startsWith("starlink"));
    expect(drawn.map((t) => t.tail).sort()).toEqual([...tiers.verified, ...tiers.listed].sort());

    const data = await jsonOf(app, "/api/data", UA);
    const { express, mainline } = data.fleetStats;
    expect(data.starlinkPlanes).toHaveLength(counted);
    expect(express.starlink + mainline.starlink).toBe(counted);
    expect(express.unverified + mainline.unverified).toBe(tiers.listed.length);
    expect(data.starlinkPlanes.map((p: { TailNumber: string }) => p.TailNumber).sort()).toEqual(
      [...tiers.verified, ...tiers.listed].sort()
    );

    const { summary, listed_not_counted } = await jsonOf(app, "/api/mismatches", UA);
    expect(summary.counted_planes).toBe(counted);
    expect(summary.counted_verified).toBe(tiers.verified.length);
    expect(summary.counted_unverified).toBe(tiers.listed.length);
    expect(summary.counted_verified + summary.counted_unverified).toBe(summary.counted_planes);
    expect(summary.listed_not_counted_count).toBe(listed_not_counted.length);

    const csv = (await html("/data/starlink-tails.csv")).trim().split("\n");
    expect(
      csv
        .slice(1)
        .map((line) => line.split(",")[0])
        .sort()
    ).toEqual([...tiers.verified, ...tiers.listed].sort());

    const fleetSummary = await jsonOf(app, "/api/fleet-summary", UA);
    const ua = fleetSummary.airlines.find((a: { code: string }) => a.code === "UA");
    expect(ua.installed).toBe(counted);
  });

  test("every counted tail's own page gives the tier /fleet draws it in", async () => {
    const tiers = await fleetPageTiers();
    const verdictOf = async (tail: string) => {
      const record = getTailRecord(db, "UA", tail);
      const page = await html(`/fleet/${tail}`);
      // The page's own words, so a tier the record holds and the page words
      // differently cannot pass.
      expect(page.includes("probably has Starlink.")).toBe(record?.kind === "listed");
      return record?.kind;
    };
    for (const tail of tiers.verified)
      expect(`${tail} ${await verdictOf(tail)}`).toBe(`${tail} verified`);
    for (const tail of tiers.listed)
      expect(`${tail} ${await verdictOf(tail)}`).toBe(`${tail} listed`);
  });

  test("the listing-row keys keep their old meaning, and the feed says what they count", async () => {
    const { summary, notes } = await jsonOf(app, "/api/mismatches", UA);
    const rows = db
      .query(
        `SELECT COUNT(*) AS total,
                SUM(verified_wifi = 'Starlink') AS starlink,
                SUM(verified_wifi IS NULL) AS blank
         FROM starlink_planes WHERE airline = 'UA'`
      )
      .get() as { total: number; starlink: number; blank: number };
    expect(summary.total_planes).toBe(rows.total);
    expect(summary.verified_starlink).toBe(rows.starlink);
    expect(summary.unverified_count).toBe(rows.blank);
    // The seeds make the two readings differ, as they did live: a row count
    // that happened to equal the tier count would prove nothing above.
    expect(summary.verified_starlink).not.toBe(summary.counted_verified);
    expect(summary.unverified_count).not.toBe(summary.counted_unverified);
    expect(notes.summary).toContain("counted_verified");
    // One read is not enough: a first-read tail has one and is unverified.
    expect(notes.summary).toContain("settled reading");
    expect(notes.summary).not.toContain("once a check of ours has read");
    expect(notes.summary).toContain("listing rows");
    expect(notes.verified_at).toContain("last_checked_at");
    expect(notes.last_attempt_at).toContain("last_attempt_result");
  });
});

/**
 * What /api/data's unverified was before: counted listing rows whose roster
 * status is not "confirmed". Kept here only to prove the seeds tell it apart
 * from the tier; where the two agree, an equality above proves nothing.
 */
function rosterStatusUnverified(d: Database): number {
  return (
    d
      .query(
        `SELECT COUNT(*) AS n FROM starlink_planes sp
         LEFT JOIN united_fleet uf ON uf.tail_number = sp.TailNumber
         WHERE sp.airline = 'UA' AND ${equippedSql("sp")}
           AND uf.starlink_status IS NOT 'confirmed'`
      )
      .get() as { n: number }
  ).n;
}

/** /fleet's listed squares and /api/data's unverified, off one database. */
async function listedAndUnverified(d: Database) {
  const served = createApp(d);
  const listed = getFleetPageData(d, "UA").allTails.filter((t) => t.provider === "starlink_listed");
  const { express, mainline } = (await jsonOf(served, "/api/data", UA)).fleetStats;
  return {
    listed: {
      express: listed.filter((t) => t.fleet !== "mainline").length,
      mainline: listed.filter((t) => t.fleet === "mainline").length,
    },
    unverified: { express: express.unverified, mainline: mainline.unverified },
  };
}

describe("/api/data's unverified is the tier, never the roster's status", () => {
  test("on the seeded states the two rules differ, and the feed gives the tier's", async () => {
    const { listed, unverified } = await listedAndUnverified(db);
    expect(unverified).toEqual(listed);
    expect(rosterStatusUnverified(db)).not.toBe(listed.express + listed.mainline);
  });

  test("a counted tail the roster calls confirmed, with no reading, is unverified", async () => {
    // Its own copy: getFleetPageData memoises per database handle.
    const before = await listedAndUnverified(snapshotInMemory());
    const only = snapshotInMemory();
    only
      .query(
        "UPDATE starlink_planes SET verified_wifi = NULL WHERE TailNumber = ? AND airline = 'UA'"
      )
      .run(SEEDED.confirmedNoReading);
    only
      .query(
        "UPDATE united_fleet SET starlink_status = 'confirmed', verified_wifi = NULL WHERE tail_number = ? AND airline = 'UA'"
      )
      .run(SEEDED.confirmedNoReading);
    const stale = rosterStatusUnverified(only);
    const { listed, unverified } = await listedAndUnverified(only);
    expect(unverified).toEqual(listed);
    const total = (t: { express: number; mainline: number }) => t.express + t.mainline;
    expect(total(unverified)).toBe(total(before.unverified) + 1);
    // The roster-status rule does not see this tail at all.
    expect(stale).toBe(total(unverified) - 1);
  });

  test("a counted tail whose listing reads Starlink is verified whatever the roster's status", async () => {
    // Its own copy: getFleetPageData memoises per database handle.
    const before = await listedAndUnverified(snapshotInMemory());
    const only = snapshotInMemory();
    only
      .query(
        "UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL WHERE tail_number = ? AND airline = 'UA'"
      )
      .run(SEEDED.listingOnly);
    const stale = rosterStatusUnverified(only);
    const { listed, unverified } = await listedAndUnverified(only);
    expect(unverified).toEqual(listed);
    expect(unverified).toEqual(before.unverified);
    // The roster-status rule counts this verified tail as unverified.
    expect(stale).toBe(unverified.express + unverified.mainline + 1);
  });
});

describe("a tail's last check is one time everywhere", () => {
  test("each row of /api/mismatches carries the time its tail page gives", async () => {
    const body = await jsonOf(app, "/api/mismatches", UA);
    const rows = [...body.mismatches, ...body.listed_not_counted] as Array<{
      tail_number: string;
      verified_at: string | null;
      last_checked_at: string | null;
    }>;
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const last = getTailRecord(db, "UA", r.tail_number)?.checks.last ?? null;
      expect(`${r.tail_number} ${r.last_checked_at}`).toBe(
        `${r.tail_number} ${last ? new Date(last.checked_at * 1000).toISOString() : null}`
      );
    }
  });

  test("each row's last attempt is never before its last clean check, and a clean one is the same time", async () => {
    const body = await jsonOf(app, "/api/mismatches", UA);
    const rows = [...body.mismatches, ...body.listed_not_counted] as Array<{
      tail_number: string;
      last_checked_at: string | null;
      last_attempt_at: string | null;
      last_attempt_result: string | null;
    }>;
    const results = new Set(["read", "other_aircraft", "error", "no_reading"]);
    for (const r of rows) {
      const tag = `${r.tail_number} ${r.last_attempt_result} ${r.last_attempt_at} ${r.last_checked_at}`;
      if (r.last_attempt_at === null) {
        expect(`${tag} ${r.last_attempt_result}`).toBe(`${tag} null`);
        continue;
      }
      expect(`${tag} ${results.has(r.last_attempt_result ?? "")}`).toBe(`${tag} true`);
      if (r.last_checked_at !== null) {
        expect(`${tag} ${Date.parse(r.last_attempt_at) >= Date.parse(r.last_checked_at)}`).toBe(
          `${tag} true`
        );
      }
      if (r.last_attempt_result === "read") {
        expect(`${tag} ${r.last_attempt_at}`).toBe(`${tag} ${r.last_checked_at}`);
      }
    }
  });

  test("a verdict written after its check does not pass for the check", async () => {
    const body = await jsonOf(app, "/api/mismatches", UA);
    const row = body.mismatches.find(
      (m: { tail_number: string }) => m.tail_number === STALE_VERDICT
    );
    expect(row).toBeDefined();
    expect(row.verified_at).toBe(new Date((now - 12 * DAY) * 1000).toISOString());
    expect(row.last_checked_at).toBe(new Date((now - 20 * DAY) * 1000).toISOString());
    // The newer read found another aircraft: tried, and nothing learned.
    expect(row.last_attempt_at).toBe(new Date((now - 2 * DAY) * 1000).toISOString());
    expect(row.last_attempt_result).toBe("other_aircraft");
    const page = await html(`/fleet/${STALE_VERDICT}`);
    expect(page).toContain("Latest check");
  });
});

describe("hosts with no verified tier are left as they were", () => {
  for (const host of [AS, HUB]) {
    test(`${host} /api/mismatches gains no key`, async () => {
      const body = await jsonOf(app, "/api/mismatches", host);
      expect(Object.keys(body)).toEqual(["summary", "mismatches", "listed_not_counted"]);
      expect(Object.keys(body.summary).some((k) => k.startsWith("counted_"))).toBe(false);
      for (const r of [...body.mismatches, ...body.listed_not_counted]) {
        expect(r).not.toHaveProperty("last_checked_at");
        expect(r).not.toHaveProperty("last_attempt_at");
      }
    });
  }

  test("an airline settled by type keeps the roster's status in fleetStats", async () => {
    const data = await jsonOf(app, "/api/data", AS);
    const counted = getStarlinkPlanes(db, "AS").length;
    const { express, mainline } = data.fleetStats;
    expect(express.starlink + mainline.starlink).toBe(counted);
    const unconfirmed = (
      db
        .query(
          `SELECT COUNT(*) AS n FROM starlink_planes sp
           LEFT JOIN united_fleet uf ON uf.tail_number = sp.TailNumber
           WHERE sp.airline = 'AS' AND ${equippedSql("sp")}
             AND uf.starlink_status IS NOT 'confirmed'`
        )
        .get() as { n: number }
    ).n;
    expect(express.unverified + mainline.unverified).toBe(unconfirmed);
  });
});
