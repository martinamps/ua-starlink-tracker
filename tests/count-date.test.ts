/**
 * The date beside a count is the day the count is from (count-date.ts).
 *
 * On 26 Dec 2026 /install-rate said "As of Dec 25, 2026" over 803 planes, the
 * 803rd listed on the 26th: united.com had stopped answering our checks, which
 * held the site's stamp back, while the community sheet went on adding planes.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { buildShareCardSpecs, countDate } from "../scripts/generate-og-images";
import { SITES } from "../src/airlines/registry";
import { setMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import {
  type SourceId,
  checkSourceHealth,
  newestCountRead,
  recordSourceSuccess,
} from "../src/database/source-health";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, bodyOf, makeSyntheticDb, mcpTool } from "./helpers";

const UNITED = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const MIN = 60_000;
const HOUR = 60 * MIN;

/** The year's count, read the morning after. */
const NOW = Date.parse("2027-01-01T06:30:00.000Z");
/** The listing day a week before NOW: the longest gap that is still ordinary. */
const WEEK_AGO = "2026-12-25";
/** united.com's last answer, and the sheet's newest read. */
const ANSWERED = Date.parse("2026-12-25T17:42:11.000Z");
const SHEET_READ = NOW - 20 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

const webhook = process.env.SLACK_WEBHOOK_URL;
beforeAll(() => {
  setSystemTime(new Date(NOW));
  process.env.SLACK_WEBHOOK_URL = "";
});
afterAll(() => {
  setSystemTime();
  if (webhook === undefined) Reflect.deleteProperty(process.env, "SLACK_WEBHOOK_URL");
  else process.env.SLACK_WEBHOOK_URL = webhook;
});

const planeListed = (
  db: Database,
  found: string,
  tail: string,
  wifi: string | null,
  opts: { airline?: string; aircraft?: string }
) => {
  addPlane(db, tail, wifi, opts);
  db.query("UPDATE starlink_planes SET DateFound = ? WHERE TailNumber = ?").run(found, tail);
};

/** Twelve United E175s, eight with Starlink, the newest found on `newest` and
 * the one before it on `before`. */
async function united(
  o: {
    newest?: string;
    before?: string;
    sheet?: number;
    site?: number;
    newestWifi?: string | null;
  } = {}
): Promise<Database> {
  const { newest = "2026-12-31", sheet = SHEET_READ, site = ANSWERED } = o;
  const { before = "2026-10-07" } = o;
  const db = makeSyntheticDb();
  for (let i = 0; i < 12; i++) {
    const tail = `N${100 + i}SY`;
    const listed = i < 8;
    addFleet(db, tail, listed ? "confirmed" : "negative", {
      aircraftType: "ERJ-175",
      verifiedWifi: listed ? "Starlink" : "Viasat",
    });
    if (listed && i > 0) {
      const found = i === 7 ? before : `2026-10-0${i}`;
      planeListed(db, found, tail, "Starlink", { aircraft: "ERJ-175" });
    }
  }
  // Listed by the sheet, never read on united.com.
  const wifi = o.newestWifi === undefined ? null : o.newestWifi;
  db.query(
    "UPDATE united_fleet SET starlink_status = 'unknown', verified_wifi = NULL WHERE tail_number = 'N100SY'"
  ).run();
  planeListed(db, newest, "N100SY", wifi, { aircraft: "ERJ-175" });
  const totals = { totalAircraftCount: 12, expressTotal: 12, expressStarlink: 8 };
  for (const [key, n] of Object.entries(totals)) setMeta(db, key, n, "UA");
  addFlight(db, "N101SY", "UA5001", "DEN", NOW / 1000 + 3600, {
    arrivalAirport: "ORD",
    lastUpdated: (NOW - 3 * MIN) / 1000,
  });

  setMeta(db, "lastUpdated", iso(sheet), "UA");
  recordSourceSuccess(db, "sheet_scrape", "UA", sheet);
  recordSourceSuccess(db, "united_site", "UA", site);
  recordSourceSuccess(db, "flight_schedule", "ALL", NOW - 3 * MIN);
  recordSourceSuccess(db, "fleet_roster", "UA", NOW - HOUR);
  await checkSourceHealth(db, { now: NOW });
  return db;
}

const dates = (db: Database, airline: "UA" | "AS" | "HA" | "AF" | "ALL" = "UA") => {
  const r = createReaderFactory(db)(airline);
  return { counted: r.getCountedAt(), held: r.getLastUpdatedRaw() };
};

describe("the rule", () => {
  test("a silent united.com holds the stamp, and the count goes by the sheet", async () => {
    const db = await united();
    expect(dates(db)).toEqual({ counted: iso(SHEET_READ), held: iso(ANSWERED) });
    db.close();
  });

  test("a silent sheet holds the stamp, and the count goes by united.com", async () => {
    const db = await united({
      sheet: ANSWERED,
      site: NOW - 5 * MIN,
      newest: WEEK_AGO,
    });
    expect(dates(db)).toEqual({ counted: iso(NOW - 5 * MIN), held: iso(ANSWERED) });
    db.close();
  });

  test("with both silent the date stands still, whatever else is read", async () => {
    const db = await united({ sheet: ANSWERED - HOUR, newest: WEEK_AGO });
    expect(dates(db).counted).toBe(iso(ANSWERED - HOUR));
    db.close();
  });

  test("with every source up it is the stamp, to the second", async () => {
    // A check minutes newer than the sheet's read says the same day, and a
    // sitemap date that moved with each check would tell a crawler nothing.
    const db = await united({ site: NOW - MIN });
    expect(dates(db)).toEqual({ counted: iso(SHEET_READ), held: iso(SHEET_READ) });
    db.close();
  });

  test("is never before the day of the newest plane counted", async () => {
    // Both silent since Christmas, and a plane counted on the 28th all the same.
    const both = { sheet: ANSWERED - HOUR, newest: "2026-12-28" };
    const db = await united(both);
    expect(dates(db).counted).toBe("2026-12-28T00:00:00.000Z");
    db.close();

    // One our checks settled as something else isn't in the count.
    const settled = await united({ ...both, before: WEEK_AGO, newestWifi: "Viasat" });
    expect(dates(settled).counted).toBe(iso(ANSWERED - HOUR));
    settled.close();
  });

  test.each([["2027-03-01"], ["2026-12-99"], ["soon"], [""]])(
    "a listing day of %p dates nothing",
    async (newest) => {
      const db = await united({ sheet: ANSWERED - HOUR, newest, before: WEEK_AGO });
      expect(dates(db).counted).toBe(iso(ANSWERED - HOUR));
      db.close();
    }
  );

  test("a fleet never stamped has no date", () => {
    const db = makeSyntheticDb();
    recordSourceSuccess(db, "sheet_scrape", "UA", NOW);
    expect(dates(db)).toEqual({ counted: null, held: null });
    db.close();
  });

  test("a community list keeps its curator's date, whenever we listed its planes", () => {
    const db = makeSyntheticDb();
    setMeta(db, "lastUpdated", "2026-11-02T00:00:00.000Z", "AF");
    recordSourceSuccess(db, "fleet_roster", "AF", NOW);
    planeListed(db, "2026-12-30", "F-GZNA", null, { airline: "AF" });
    expect(dates(db, "AF").counted).toBe("2026-11-02T00:00:00.000Z");
    db.close();
  });

  test("once no plane has joined for over a week it is the newest plane's day", async () => {
    const quiet = async (newest: string) => {
      const db = await united({ newest, before: "2026-11-28" });
      const read = createReaderFactory(db);
      const out = { at: read("UA").getCountedAt(), since: read("UA").getListQuietSince() };
      expect(read("ALL").getListQuietSince()).toBeNull();
      db.close();
      return out;
    };
    expect(await quiet(WEEK_AGO)).toEqual({ at: iso(SHEET_READ), since: null });
    expect(await quiet("2026-12-24")).toEqual({
      at: "2026-12-24T00:00:00.000Z",
      since: "2026-12-24",
    });
  });

  test("a list that stands still in the ordinary way is never quiet", () => {
    const db = makeSyntheticDb();
    setMeta(db, "lastUpdated", iso(NOW), "AS");
    planeListed(db, "2026-06-01", "N644QX", "Starlink", { airline: "AS" });
    expect(createReaderFactory(db)("AS").getListQuietSince()).toBeNull();
    expect(dates(db, "AS").counted).toBe(iso(NOW));
    db.close();
  });

  test("only a source that decides an airline's count can date it", () => {
    const db = makeSyntheticDb();
    const read = (id: SourceId, scope: string) => recordSourceSuccess(db, id, scope, NOW);
    read("flight_schedule", "ALL");
    read("fleet_roster", "UA");
    read("alaska_site", "AS");
    read("alaska_site", "HA");
    for (const a of ["UA", "AS", "HA", "AF", "QR"]) expect(newestCountRead(db, a), a).toBeNull();
    read("alaska_tracker", "AS");
    read("fleet_roster", "HA");
    read("sheet_scrape", "UA");
    for (const a of ["UA", "AS", "HA"]) expect(newestCountRead(db, a), a).toBe(NOW);
    db.close();
  });
});

describe("while united.com is silent, on the pages", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const get = async (path: string, host = UNITED) => {
    const { status, text } = await bodyOf(app, path, host);
    expect(status, path).toBe(200);
    return text.replace(/<!-- -->/g, "");
  };
  /** The day no page may print for the count, in each of its spellings. */
  const OLD = /Dec(ember)? 25, 2026|2026-12-25T/;

  beforeAll(async () => {
    db = await united();
    app = createApp(db);
  });
  afterAll(() => db.close());

  test.each([
    ["/install-rate", "As of Jan 1, 2027, "],
    ["/", "As of January 1, 2027, "],
    ["/", "Data last updated January 1, 2027"],
    ["/fleet", "As of January 1, 2027, "],
    ["/fleet/e175", " As of Jan 1, 2027."],
    ["/llms.txt", "As of January 1, 2027, "],
    ["/sitemap.xml", `<lastmod>${iso(SHEET_READ)}`],
    ["/", `"dateModified":"${iso(SHEET_READ)}"`],
    ["/routes", `"dateModified":"${iso(SHEET_READ)}"`],
  ])("%s says %p", async (path, words) => {
    const text = await get(path);
    expect(text).toContain(words);
    expect(text).not.toMatch(OLD);
  });

  test("the hub's date for United moves with it", async () => {
    for (const path of ["/install-rate", "/airlines/united"]) {
      expect(await get(path, HUB), path).not.toMatch(OLD);
    }
  });

  test("the schedule is dated by its own source, not by united.com's silence", async () => {
    expect(await get("/routes")).toContain("Schedule last refreshed Jan 1, 2027, 06:27 UTC");
  });

  test("get_fleet_stats dates its counts, in the form it always had", async () => {
    expect((await mcpTool(app, UNITED, "get_fleet_stats")).text).toContain(
      `United Airlines Starlink Installation Progress (as of ${iso(SHEET_READ)}):`
    );
  });

  test("/api/data keeps lastUpdated held, and dates the counts in a key of their own", async () => {
    const data = JSON.parse(await get("/api/data"));
    expect(data.lastUpdated).toBe(iso(ANSWERED));
    expect(data.countedAt).toBe(iso(SHEET_READ));
  });

  test("the daily cards are stamped with the counts' date", () => {
    const data = { starlinkPlanes: [], lastUpdated: iso(ANSWERED), countedAt: iso(SHEET_READ) };
    const airline = {
      code: "UA",
      name: "United Airlines",
      installed: 8,
      total: 12,
      percentage: 67,
    };
    const [card] = buildShareCardSpecs({ airlines: [airline] }, () => countDate(data));
    expect(card?.params.get("date")).toBe("2027-01-01");
    // A server that predates the key.
    expect(countDate({ starlinkPlanes: [], lastUpdated: iso(ANSWERED) })).toBe(iso(ANSWERED));
  });
});

describe("once no plane has joined for over a week, on the pages", () => {
  const SENTENCE =
    "No aircraft has joined our list since December 20, 2026, so any fitted later are missing here.";
  const pages = async (o: Parameters<typeof united>[0]) => {
    const db = await united(o);
    const app = createApp(db);
    const get = async (path: string, host = UNITED) => {
      const { status, text } = await bodyOf(app, path, host);
      expect(status, path).toBe(200);
      return text.replace(/<!-- -->/g, "");
    };
    return { db, app, get };
  };

  test("every page dates the count by the newest plane, and says why its last weeks are empty", async () => {
    const { db, app, get } = await pages({ newest: "2026-12-20", before: "2026-11-28" });
    const today = /As of Jan(uary)? 1, 2027|as of Jan(uary)? 1, 2027/;
    for (const [path, words] of [
      ["/", "As of December 20, 2026, "],
      ["/", "none since December 20, 2026"],
      ["/fleet", "As of December 20, 2026, "],
      ["/fleet", SENTENCE],
      ["/install-rate", "As of Dec 20, 2026, "],
      ["/install-rate", SENTENCE],
      ["/timeline", SENTENCE],
      ["/llms.txt", "As of December 20, 2026, "],
    ] as const) {
      const text = await get(path);
      expect(text, path).toContain(words);
      expect(text, path).not.toMatch(today);
    }
    expect(await get("/")).not.toContain("this week so far");
    // Nor does an answer on the home page say "today" of the count.
    const home = await get("/");
    expect(home).toContain("aircraft had it on December 20, 2026. The");
    expect(home).toContain("not part of that plan. As of December 20, 2026, ");
    expect(home).not.toMatch(/aircraft have it today|plan\. Today /);
    // One plane's picture quotes no count: it keeps the day it was drawn from.
    expect(await get("/fleet/N101SY")).toContain("/static/share/tail/N101SY.png?d=2027-01-01");
    expect(await get("/install-rate", HUB)).toContain(SENTENCE);
    expect((await mcpTool(app, UNITED, "get_fleet_stats")).text).toContain(
      "(as of 2026-12-20T00:00:00.000Z):"
    );
    db.close();
  });

  test("while planes keep joining no page says it", async () => {
    const { db, get } = await pages({ newest: WEEK_AGO, before: "2026-11-28" });
    for (const path of ["/", "/fleet", "/install-rate", "/timeline"]) {
      expect(await get(path), path).not.toMatch(/has joined our list since|none since/);
    }
    expect(await get("/")).toContain("aircraft have it today. The");
    expect(await get("/")).toContain("not part of that plan. Today ");
    expect(await get("/")).toContain("this week so far");
    db.close();
  });
});
