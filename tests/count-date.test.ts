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
    /** The stored count of each day: equipped_by_day. */
    days?: [day: string, equipped: number][];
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
  const stored = db.query("INSERT INTO equipped_by_day VALUES ('UA', ?, ?, 0)");
  for (const [day, equipped] of o.days ?? []) stored.run(day, equipped);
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

  test("once no plane has joined for over a week it is the day the list last grew", async () => {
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

  test("a plane held out of the count has joined the list all the same", async () => {
    // The pages show it by its listing day, beside "none has joined since".
    const db = await united({ newest: "2026-12-30", before: "2026-12-20", newestWifi: "Viasat" });
    expect(createReaderFactory(db)("UA").getListQuietSince()).toBeNull();
    expect(dates(db).counted).toBe(iso(SHEET_READ));
    db.close();
  });

  test("a count that grew later than its newest listing day is dated by that growth", async () => {
    // A plane listed weeks ago and counted from the 22nd: the date may not say
    // the count already stood there on the 1st.
    const since = async (days: [string, number][]) => {
      const db = await united({ newest: "2026-12-01", before: "2026-11-28", days });
      const day = createReaderFactory(db)("UA").getListQuietSince();
      db.close();
      return day;
    };
    expect(
      await since([
        ["2026-12-21", 7],
        ["2026-12-22", 8],
        ["2026-12-23", 8],
      ])
    ).toBe("2026-12-22");
    // Dipped and came back: no growth.
    expect(
      await since([
        ["2026-12-09", 7],
        ["2026-12-10", 8],
        ["2026-12-20", 7],
        ["2026-12-21", 8],
      ])
    ).toBe("2026-12-10");
    // One taken back: the weeks since the 10th are as empty as before.
    expect(
      await since([
        ["2026-12-09", 7],
        ["2026-12-10", 9],
        ["2026-12-21", 8],
      ])
    ).toBe("2026-12-10");
    // Grew within the week.
    expect(
      await since([
        ["2026-12-10", 7],
        ["2026-12-30", 8],
      ])
    ).toBeNull();
  });

  test("once nothing that adds planes has been read for a day, the last read is as far as we saw", async () => {
    const quiet = async (o: Parameters<typeof united>[0]) => {
      const db = await united({ before: "2026-11-28", ...o });
      const since = createReaderFactory(db)("UA").getListQuietSince();
      const at = dates(db).counted;
      db.close();
      return { since, at };
    };
    const read = NOW - 25 * HOUR;
    // Not "since the 28th": on the 31st we still saw the whole list.
    expect(await quiet({ newest: "2026-12-28", sheet: read })).toEqual({
      since: "2026-12-31",
      at: iso(read),
    });
    expect((await quiet({ newest: "2026-12-28", sheet: NOW - 23 * HOUR })).since).toBeNull();
    // united.com answers: our own checks still find planes.
    expect(
      (await quiet({ newest: "2026-12-28", sheet: read, site: NOW - 5 * MIN })).since
    ).toBeNull();
    // A plane our flight data counted after the last read is as far as we saw.
    const sheet = NOW - 4 * 24 * HOUR;
    expect((await quiet({ newest: "2026-12-30", sheet })).since).toBe("2026-12-30");
    expect((await quiet({ newest: "2027-01-01", sheet })).since).toBeNull();
    // Still for over a week: the day it last grew, read since or not.
    expect(await quiet({ newest: "2026-12-20", sheet: read })).toEqual({
      since: "2026-12-20",
      at: "2026-12-20T00:00:00.000Z",
    });
    expect((await quiet({ newest: "2026-12-24", sheet })).since).toBe("2026-12-24");
  });

  test.each([
    ["one day", 25, "2026-12-31", "2027-01-01", null],
    ["two days", 49, "2026-12-30", "2026-12-31", "2026-12-31"],
    ["ten days", 240, "2026-12-22", "2026-12-23", "2026-12-23"],
  ])(
    "unread for %s, a plane listed before and counted since dates the count by the day it counted",
    async (_, hours, listed, rose, since) => {
      const db = await united({
        newest: listed,
        before: "2026-11-28",
        sheet: NOW - hours * HOUR,
        site: Date.parse("2026-12-20T00:00:00Z"),
        days: [
          [listed, 7],
          [rose, 8],
        ],
      });
      expect(createReaderFactory(db)("UA").getListQuietSince()).toBe(since);
      expect(dates(db).counted).toBe(`${rose}T00:00:00.000Z`);
      db.close();
    }
  );

  test("only a count above the last read's moves its date, and only where nothing is read", async () => {
    const sheet = NOW - 3 * 24 * HOUR;
    const counted = async (days: [string, number][], read = sheet) => {
      const db = await united({ newest: "2026-12-28", before: "2026-11-28", sheet: read, days });
      const at = dates(db).counted;
      db.close();
      return at;
    };
    // Dipped and came back to what it was on the day of the read.
    expect(
      await counted([
        ["2026-12-29", 8],
        ["2026-12-30", 7],
        ["2026-12-31", 8],
      ])
    ).toBe(iso(sheet));
    // Above the read's, if below a day before it: the read never saw this count.
    const above: [string, number][] = [
      ["2026-12-27", 9],
      ["2026-12-29", 7],
      ["2026-12-30", 8],
    ];
    expect(await counted(above)).toBe("2026-12-30T00:00:00.000Z");
    // With the list read today, the read's own time, to the second.
    expect(await counted([...above, ["2027-01-01", 9]], SHEET_READ)).toBe(iso(SHEET_READ));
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
    // For the lines on widebodies and on the pipeline.
    addFleet(db, "N27901", "negative", { aircraftType: "787-9", verifiedWifi: "Viasat" });
    db.query(
      `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod, fetched_at)
       VALUES ('UA', 'express', 'Totals', 12, 8, 1, ?)`
    ).run(NOW / 1000 - 3600);
    db.query(
      `INSERT INTO fleet_progress_tails (tail, airline, segment, type_code, state, fetched_at)
       VALUES ('N108SY', 'UA', 'express', 'E175', 'in_mod', ?)`
    ).run(NOW / 1000 - 3600);
    const app = createApp(db);
    const get = async (path: string, host = UNITED) => {
      const { status, text } = await bodyOf(app, path, host);
      expect(status, path).toBe(200);
      return text.replace(/<!-- -->/g, "");
    };
    return { db, app, get };
  };

  test("every page dates the count by the day it last grew, and says why its last weeks are empty", async () => {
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
      ["/timeline", "aircraft with Starlink on December 20, 2026, plus"],
      ["/fleet/e175", SENTENCE],
      ["/is-starlink-free", "had Starlink on December 20, 2026. Most of the rest"],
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
    expect(home).toMatch(/On some\. As of December 20, 2026, .* United widebodies have it/);
    // October and November: December stopped on its 20th.
    expect(home).toContain("About 4 aircraft a month.");
    expect(home).not.toMatch(/aircraft have it today|plan\. Today |some\. Today /);
    // One plane's picture quotes no count: it keeps the day it was drawn from.
    expect(await get("/fleet/N101SY")).toContain("/static/share/tail/N101SY.png?d=2027-01-01");
    expect(await get("/install-rate", HUB)).toContain(SENTENCE);
    expect((await mcpTool(app, UNITED, "get_fleet_stats")).text).toContain(
      "(as of 2026-12-20T00:00:00.000Z):"
    );
    db.close();
  });

  test("a list nobody could read for days isn't told as an empty week", async () => {
    // Last read on Tuesday the 29th, and it is Friday.
    const o = { newest: "2026-12-26", before: "2026-11-28", site: ANSWERED };
    const { db, get } = await pages({ ...o, sheet: NOW - 3 * 24 * HOUR });
    const since = "No aircraft has joined our list since December 29, 2026, so any fitted later";
    for (const [path, words] of [
      ["/", "As of December 29, 2026, "],
      ["/", "none since December 29, 2026"],
      ["/fleet", since],
      ["/install-rate", "As of Dec 29, 2026, "],
      ["/install-rate", since],
      ["/timeline", since],
      ["/is-starlink-free", "had Starlink on December 29, 2026. Most of the rest"],
    ] as const) {
      expect(await get(path), path).toContain(words);
    }
    expect(await get("/")).not.toMatch(/this week so far|aircraft have it today/);
    db.close();
    const ok = await pages({ ...o, sheet: SHEET_READ });
    for (const path of ["/", "/fleet", "/install-rate", "/timeline"]) {
      expect(await ok.get(path), path).not.toMatch(/has joined our list since|none since/);
    }
    ok.db.close();
  });

  test("a plane counted while nobody could read the list leaves one date for the count", async () => {
    // The read of the 29th listed it; it flew out of the workshop on the 30th.
    const { db, app, get } = await pages({
      newest: "2026-12-29",
      before: "2026-11-28",
      site: ANSWERED,
      sheet: NOW - 3 * 24 * HOUR,
      days: [
        ["2026-12-29", 7],
        ["2026-12-30", 8],
      ],
    });
    const counted =
      /(as of|since|starlink on|had it on) (Dec(ember)? \d+, 2026|Jan(uary)? 1, 2027)/gi;
    for (const [path, least] of [
      ["/", 4],
      ["/fleet", 3],
      ["/fleet/e175", 2],
      ["/install-rate", 2],
      ["/timeline", 2],
      ["/is-starlink-free", 1],
      ["/llms.txt", 1],
    ] as const) {
      const said = [...(await get(path)).matchAll(counted)].map((m) => m[2]);
      expect(said.length, path).toBeGreaterThanOrEqual(least);
      for (const day of said) expect(day, path).toMatch(/^Dec(ember)? 30, 2026$/);
    }
    // The hub dates each airline by its own list.
    const hub = await get("/install-rate", HUB);
    expect(hub).toContain("As of Dec 30, 2026, ");
    expect(hub).not.toMatch(/Dec(ember)? 29, 2026/);
    expect(JSON.parse(await get("/api/data")).countedAt).toBe("2026-12-30T00:00:00.000Z");
    expect((await mcpTool(app, UNITED, "get_fleet_stats")).text).toContain(
      "(as of 2026-12-30T00:00:00.000Z):"
    );
    db.close();
  });

  test("a type's page forecasts nothing from weeks we couldn't see", async () => {
    const o = { newest: "2026-12-26", before: "2026-11-28", site: ANSWERED };
    const typePage = async (sheet: number) => {
      const { db, get } = await pages({ ...o, sheet });
      for (let i = 0; i < 60; i++) {
        const tail = `N375${10 + i}`;
        const listed = i < 30;
        addFleet(db, tail, listed ? "confirmed" : "negative", {
          aircraftType: "Boeing 737 MAX 9",
          verifiedWifi: listed ? "Starlink" : "Viasat",
        });
        const found = iso(NOW - (6 + 3 * i) * 24 * HOUR).slice(0, 10);
        if (listed) planeListed(db, found, tail, "Starlink", { aircraft: "Boeing 737 MAX 9" });
      }
      const text = await get("/fleet/737-max-9");
      db.close();
      return text;
    };
    const forecast = /more are likely in the next two months|two-month range held/;
    expect(await typePage(SHEET_READ)).toMatch(forecast);
    const unread = await typePage(NOW - 3 * 24 * HOUR);
    expect(unread).toContain("found in the last 30 days. No aircraft has joined our list since");
    expect(unread).not.toMatch(forecast);
  });

  test("two empty weeks in the pipeline are told as ours", async () => {
    const { db, get } = await pages({ newest: "2026-12-10", before: "2026-11-28" });
    const fleet = await get("/fleet");
    expect(fleet).toContain("No changes are on record here from the last 14 days.");
    expect(fleet).not.toContain("No aircraft moved through the pipeline");
    db.close();
  });

  test("while planes keep joining no page says it", async () => {
    const { db, get } = await pages({ newest: WEEK_AGO, before: "2026-11-28" });
    for (const path of ["/", "/fleet", "/install-rate", "/timeline"]) {
      expect(await get(path), path).not.toMatch(/has joined our list since|none since/);
    }
    expect(await get("/")).toContain("aircraft have it today. The");
    expect(await get("/")).toContain("not part of that plan. Today ");
    expect(await get("/")).toContain("On some. Today ");
    expect(await get("/")).toContain("About 3 aircraft a month.");
    expect(await get("/")).toContain("this week so far");
    db.close();
  });
});
