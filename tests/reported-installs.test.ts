/**
 * Reported installs: tails the community sheet lists as Starlink while our own
 * check still reads another provider. They are shown on the United log and in
 * its feed, marked and apart, and must never reach a count or the confirmed
 * list. Seeded rosters only: the snapshot's mismatches drift.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { FRESH_TITLE, REPORTED_PANEL_ROWS } from "../src/components/newly-equipped-page";
import { zonedDeparture } from "../src/components/ui/format";
import {
  REPORTED_MAX_AGE_DAYS,
  getRecentInstalls,
  getReportedInstalls,
  getWifiMismatches,
  logVerification,
  reconcileConsensus,
  replaceFleetProgressTails,
  updateDatabase,
} from "../src/database/database";
import { SHEET_DAILY_LIMIT } from "../src/database/listing-rule";
import { createApp } from "../src/server/app";
import { addFleet, bodyOf, jsonOf, makeSyntheticDb, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;

// The clock is read once, here, and held at that reading while the file's
// tests run. Read again at each call, a UTC midnight between the seeding and
// a test made "a day ago" two different days.
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const daysAgo = (n: number) => new Date(NOW_MS - n * 86_400_000).toISOString().slice(0, 10);

function seed(
  db: Database,
  tail: string,
  o: { wifi?: string; verified: string | null; found: string; gid?: string; airline?: string }
) {
  db.query(
    `INSERT INTO starlink_planes (aircraft, wifi, sheet_gid, sheet_type, DateFound, TailNumber, OperatedBy, fleet, verified_wifi, verified_at, airline)
     VALUES ('Boeing 737 MAX 9', ?, ?, '', ?, ?, 'United Airlines', 'mainline', ?, ?, ?)`
  ).run(
    o.wifi ?? "Starlink",
    o.gid ?? "4",
    o.found,
    tail,
    o.verified,
    o.verified === null ? null : utc(`${o.found}T12:00:00Z`),
    o.airline ?? "UA"
  );
}

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = makeSyntheticDb();
  seed(db, "N10001", { verified: "Starlink", found: daysAgo(4) });
  seed(db, "N10002", { verified: null, found: daysAgo(3) });
  seed(db, "N20001", { verified: "Viasat", found: daysAgo(2) });
  seed(db, "N20002", { verified: "Thales", found: daysAgo(1) });
  // Not reported: a regional None flap (a Starlink read on record, then
  // "None"), a contradicted listing past the age cap, a bulk
  // seed row, and a sheet row that never said Starlink.
  seed(db, "N30001", { verified: "None", found: daysAgo(2) });
  logVerification(db, {
    tail_number: "N30001",
    source: "united",
    checked_at: utc(`${daysAgo(9)}T12:00:00Z`),
    has_starlink: true,
    wifi_provider: "Starlink",
    aircraft_type: "Embraer E175",
    flight_number: "UA5000",
    error: null,
    tail_confirmed: 1,
    airline: "UA",
  });
  seed(db, "N30002", { verified: "Viasat", found: daysAgo(REPORTED_MAX_AGE_DAYS + 5) });
  seed(db, "N30003", { verified: "Viasat", found: daysAgo(2), gid: "ua_seed" });
  seed(db, "N30004", { wifi: "Viasat", verified: "Viasat", found: daysAgo(2) });
  // Ours, not the sheet's: a discovery row whose later check read another
  // provider, still in the table because the purge waits on a good scrape.
  seed(db, "N30005", { verified: "Viasat", found: daysAgo(1), gid: "discovery" });
  app = createApp(db);
});

describe("getReportedInstalls", () => {
  test("returns the sheet-yes, check-says-other rows, newest first", () => {
    const rows = getReportedInstalls(db, "UA");
    expect(rows.map((r) => r.TailNumber)).toEqual(["N20002", "N20001"]);
    expect(rows[0]).toMatchObject({ airline: "UA", observed_wifi: "Thales" });
    expect(typeof rows[0].observed_at).toBe("number");
  });

  test("never overlaps the confirmed log", () => {
    const confirmed = new Set(getRecentInstalls(db, "UA", 500).map((r) => r.TailNumber));
    for (const r of getReportedInstalls(db, "UA")) {
      expect(confirmed.has(r.TailNumber), `${r.TailNumber} is in both lists`).toBe(false);
    }
  });

  test("is a subset of /api/mismatches' own list", () => {
    const mismatched = new Set(getWifiMismatches(db, "UA").map((m) => m.TailNumber));
    for (const r of getReportedInstalls(db, "UA")) {
      expect(mismatched.has(r.TailNumber)).toBe(true);
    }
  });

  test("a listing ages out once it passes the cap", () => {
    const later = Math.floor(Date.now() / 1000) + (REPORTED_MAX_AGE_DAYS + 1) * 86_400;
    expect(getReportedInstalls(db, "UA", 25, later)).toEqual([]);
  });

  test("leaves out rows our own discovery wrote", () => {
    expect(getReportedInstalls(db, "UA").map((r) => r.TailNumber)).not.toContain("N30005");
  });

  test("is scoped to the airline asked for", () => {
    expect(getReportedInstalls(db, "AS")).toEqual([]);
  });
});

describe("/newly-equipped", () => {
  test("shows reported tails in their own section, after the confirmed list", async () => {
    const { status, text } = await bodyOf(app, "/newly-equipped", UA);
    expect(status).toBe(200);
    const split = text.indexOf("Reported, not yet confirmed");
    expect(split).toBeGreaterThan(-1);
    const confirmedHtml = text.slice(0, split);
    const reportedHtml = text.slice(split);
    for (const tail of ["N20001", "N20002"]) {
      expect(reportedHtml).toContain(`id="${tail}"`);
      expect(confirmedHtml).not.toContain(`id="${tail}"`);
    }
    for (const tail of ["N10001", "N10002"]) {
      expect(confirmedHtml).toContain(`id="${tail}"`);
      expect(reportedHtml).not.toContain(`id="${tail}"`);
    }
    expect(reportedHtml).toContain("not in our count");
    // DateFound is the day our scrape first read the listing, so the row and
    // the panel's footer must say that and never "Listed <date>".
    expect(reportedHtml).toContain("First seen ");
    expect(reportedHtml).not.toMatch(/Listed\s+[A-Z][a-z]{2} \d/);
    expect(reportedHtml).toContain("Dates are when we first saw the listing on the sheet");
    expect(reportedHtml).toContain("Viasat");
  });

  test("excluded rows appear nowhere on the page", async () => {
    const { text } = await bodyOf(app, "/newly-equipped", UA);
    for (const tail of ["N30001", "N30004", "N30005"]) {
      expect(text).not.toContain(`id="${tail}"`);
    }
  });

  test("a listing the sheet still keeps stays on the panel past the feed's age cap", async () => {
    const { text } = await bodyOf(app, "/newly-equipped", UA);
    const reportedHtml = text.slice(text.indexOf("Reported, not yet confirmed"));
    for (const tail of ["N30002", "N30003"]) {
      expect(reportedHtml).toContain(`id="${tail}"`);
    }
    const old = reportedHtml.slice(reportedHtml.indexOf('id="N30002"'));
    expect(old.slice(0, old.indexOf("Not confirmed"))).toContain("First seen ");
  });

  test("the panel's rows are /api/mismatches' own list", async () => {
    const { text } = await bodyOf(app, "/newly-equipped", UA);
    const reportedHtml = text.slice(text.indexOf("Reported, not yet confirmed"));
    const api = await jsonOf(app, "/api/mismatches", UA);
    const listed = (api.listed_not_counted as { tail_number: string }[]).map((r) => r.tail_number);
    expect(listed.length).toBeGreaterThan(0);
    const shown = [...reportedHtml.matchAll(/id="(N[0-9A-Z]+)"/g)].map((m) => m[1]);
    expect(new Set(shown)).toEqual(new Set(listed));
  });

  test("a listing the sheet drops leaves the panel", async () => {
    const dropped = makeSyntheticDb();
    seed(dropped, "N30002", { verified: "Viasat", found: daysAgo(REPORTED_MAX_AGE_DAYS + 5) });
    dropped.query("DELETE FROM starlink_planes WHERE TailNumber = 'N30002'").run();
    const { text } = await bodyOf(createApp(dropped), "/newly-equipped", UA);
    expect(text).not.toContain('id="N30002"');
    dropped.close();
  });

  test("a bulk-imported listing's date reads as approximate, an organic one's as exact", async () => {
    const text = (await bodyOf(app, "/newly-equipped", UA)).text.replaceAll("<!-- -->", "");
    const rowHtml = (tail: string) => {
      const start = text.indexOf(`id="${tail}"`);
      if (start < 0) return "";
      const end = text.indexOf('id="', start + 1);
      return text.slice(start, end < 0 ? undefined : end);
    };
    expect(rowHtml("N30003")).toMatch(/First seen [^<]+ or earlier/);
    expect(rowHtml("N20001")).toContain("First seen");
    expect(rowHtml("N20001")).not.toContain("or earlier");
  });

  test("the panel stops at its row cap and counts the rest, while the API keeps them all", async () => {
    const flood = makeSyntheticDb();
    // The page answers only once the log holds a confirmed install.
    seed(flood, "N10001", { verified: "Starlink", found: daysAgo(4) });
    const extra = 7;
    for (let i = 0; i < REPORTED_PANEL_ROWS + extra; i++) {
      seed(flood, `N${String(50000 + i)}`, { verified: "Viasat", found: daysAgo(2) });
    }
    const floodApp = createApp(flood);
    const text = (await bodyOf(floodApp, "/newly-equipped", UA)).text.replaceAll("<!-- -->", "");
    const reportedHtml = text.slice(text.indexOf("Reported, not yet confirmed"));
    const shown = [...reportedHtml.matchAll(/id="(N[0-9A-Z]+)"/g)].map((m) => m[1]);
    expect(shown.length).toBe(REPORTED_PANEL_ROWS);
    expect(reportedHtml).toContain(`And ${extra} more`);
    expect(reportedHtml).toContain('href="/api/mismatches"');
    const api = await jsonOf(floodApp, "/api/mismatches", UA);
    expect((api.listed_not_counted as unknown[]).length).toBe(REPORTED_PANEL_ROWS + extra);
    flood.close();
  });

  test("under the cap the panel has no more line", async () => {
    const text = (await bodyOf(app, "/newly-equipped", UA)).text.replaceAll("<!-- -->", "");
    const reportedHtml = text.slice(text.indexOf("Reported, not yet confirmed"));
    expect(reportedHtml).not.toMatch(/And \d+ more/);
  });

  test("with nothing reported the panel says so plainly", async () => {
    const clean = makeSyntheticDb();
    seed(clean, "N10001", { verified: "Starlink", found: daysAgo(4) });
    const { text } = await bodyOf(createApp(clean), "/newly-equipped", UA);
    const reportedHtml = text.slice(text.indexOf("Reported, not yet confirmed"));
    expect(text).toContain("Reported, not yet confirmed");
    expect(reportedHtml).toContain("None right now.");
    expect(reportedHtml).not.toContain("not in our count");
    clean.close();
  });

  describe("a plane on its first day on the sheet", () => {
    const HOUR = 3600;
    const NOW = Math.floor(NOW_MS / 1000);
    const STEADY = Array.from({ length: 60 }, (_, i) => `N${20000 + i}`);
    afterEach(() => {
      setSystemTime(new Date(NOW_MS));
    });

    /** The sheet's hourly read, so many hours ago, and the reconcile after it. */
    const read = (d: Database, hoursAgo: number, tails: string[]) => {
      const at = NOW - hoursAgo * HOUR;
      setSystemTime(new Date(at * 1000));
      const refused = updateDatabase(
        d,
        100,
        [...STEADY, ...tails].map((TailNumber) => ({
          TailNumber,
          Aircraft: "Boeing 737-900",
          WiFi: "StrLnk",
          sheet_gid: "100",
          sheet_type: "739",
          fleet: "mainline",
        })) as Parameters<typeof updateDatabase>[2],
        { express: { total: 0 }, mainline: { total: 100 } } as Parameters<typeof updateDatabase>[3],
        "UA"
      );
      expect(refused).toBeNull();
      reconcileConsensus(d, at);
      setSystemTime(new Date(NOW_MS));
    };
    /** Our copy of the progress workbook, so many hours ago, with these planes in the shop. */
    const workbook = (d: Database, hoursAgo: number, inShop: string[]) => {
      setSystemTime(new Date((NOW - hoursAgo * HOUR) * 1000));
      replaceFleetProgressTails(
        d,
        "UA",
        "mainline",
        inShop.map((tail) => ({
          segment: "mainline",
          type_code: "739",
          tail,
          state: "in_mod",
          mod_location: null,
          sheet_updated: null,
        }))
      );
      setSystemTime(new Date(NOW_MS));
    };
    /** A sheet read for a month, with planes that our checks know of. */
    const start = () => {
      const d = makeSyntheticDb();
      read(d, 30 * 24, []);
      for (const t of ["N40001", "N40002", "N40003"]) {
        addFleet(d, t, "unknown", { verifiedAt: null });
      }
      return d;
    };
    const pageOf = async (d: Database, host = UA) =>
      (await bodyOf(createApp(d), "/newly-equipped", host)).text.replaceAll("<!-- -->", "");
    const tailsIn = (html: string) =>
      [...html.matchAll(/id="(N[0-9A-Z]+)"/g)].map((m) => m[1]).filter((t) => t.startsWith("N4"));
    const partsOf = (html: string) => {
      const [log, panel] = ["Latest installs", "Reported, not yet confirmed"].map((t) =>
        html.indexOf(t)
      );
      return { top: html.slice(0, log), log: html.slice(log, panel), panel: html.slice(panel) };
    };
    const placesOf = async (d: Database) => {
      const { top, log, panel } = partsOf(await pageOf(d));
      expect(top.includes(FRESH_TITLE)).toBe(tailsIn(top).length > 0);
      return { top: tailsIn(top), log: tailsIn(log), panel: tailsIn(panel) };
    };

    test("leads the page, and is in neither list below", async () => {
      const d = start();
      read(d, 2, ["N40001"]);
      const { top, log, panel } = partsOf(await pageOf(d));
      expect(top).toContain("Not confirmed: the sheet has listed it for less than a day.");
      expect(top).toContain("It is not in our count yet");
      expect(top).not.toMatch(/has Starlink/);
      expect([tailsIn(top), tailsIn(log), tailsIn(panel)]).toEqual([["N40001"], [], []]);
      expect(panel).toContain("None right now.");
      d.close();
    });

    test("leads it too while our older copy of the workbook has it in the shop, and says so", async () => {
      const d = start();
      workbook(d, 20, ["N40001", "N40002"]);
      read(d, 5, ["N40001"]);
      read(d, 3, ["N40001", "N40002"]);
      read(d, 1, ["N40001", "N40002", "N40003"]);
      expect(await placesOf(d)).toEqual({
        top: ["N40003", "N40002", "N40001"],
        log: [],
        panel: [],
      });
      const { date, time } = zonedDeparture(NOW - 20 * HOUR, null);
      const { top } = partsOf(await pageOf(d));
      const said = `Not confirmed: our last copy of the community progress sheet, from ${date}, ${time}, still had it in the shop or awaiting verification.`;
      expect(top.split(said).length - 1).toBe(2);
      // The next copy has them no longer. The hold itself waits for the sheet's next read.
      workbook(d, 0.5, []);
      const between = partsOf(await pageOf(d)).top;
      expect(between).not.toContain("our last copy");
      expect(between).toContain(
        "an earlier copy of the community progress sheet had it in the shop"
      );
      read(d, 0.25, ["N40001", "N40002", "N40003"]);
      expect(partsOf(await pageOf(d)).top.split("for less than a day").length - 1).toBe(3);
      d.close();
    });

    test("a day after its listing it is counted, or waits below with what holds it", async () => {
      const d = start();
      workbook(d, 30, ["N40002"]);
      read(d, 24.5, ["N40001", "N40002"]);
      // Its day is over, and the sheet's next read is still to come.
      expect(await placesOf(d)).toEqual({ top: [], log: [], panel: ["N40001", "N40002"] });
      const { panel } = partsOf(await pageOf(d));
      expect(panel).toContain("listed it for a full day, and it counts once our next read");
      expect(panel).not.toContain("less than a day");
      read(d, 0, ["N40001", "N40002"]);
      expect(await placesOf(d)).toEqual({ top: [], log: ["N40001"], panel: ["N40002"] });
      d.close();
    });

    test("one read on another system since stands there with that reading", async () => {
      const d = start();
      read(d, 3, ["N40001"]);
      logVerification(d, {
        tail_number: "N40001",
        source: "united",
        checked_at: NOW - 2 * HOUR,
        has_starlink: false,
        wifi_provider: "Viasat",
        aircraft_type: "Boeing 737-900",
        flight_number: "UA99",
        error: null,
        tail_confirmed: 1,
        airline: "UA",
      });
      read(d, 1, ["N40001"]);
      expect((await placesOf(d)).top).toEqual(["N40001"]);
      expect(partsOf(await pageOf(d)).top).toContain("Not confirmed: our check read Viasat");
      d.close();
    });

    test("one that the sheet listed long ago and lists again waits below", async () => {
      for (const [from, dropped] of [
        // Our stamp keeps a listing's start for a week over a drop, and the drop for good.
        [6 * 24, 6 * 24 - 15],
        [20 * 24, 3],
        [20 * 24, 19 * 24],
      ]) {
        const d = start();
        read(d, from, ["N40001"]);
        read(d, dropped, []);
        read(d, 2, ["N40001"]);
        expect(await placesOf(d), `${from} h ago`).toEqual({ top: [], log: [], panel: ["N40001"] });
        d.close();
      }
    });

    test("one dropped and listed again within its first day still leads", async () => {
      const d = start();
      read(d, 9, ["N40001"]);
      read(d, 8, []);
      expect(await placesOf(d)).toEqual({ top: [], log: [], panel: [] });
      read(d, 2, ["N40001"]);
      expect((await placesOf(d)).top).toEqual(["N40001"]);
      d.close();
    });

    test("one that the sheet takes back leaves no trace on the page", async () => {
      const d = start();
      const ids = (html: string) => [...html.matchAll(/id="(N[0-9A-Z]+)"/g)].map((m) => m[1]);
      const before = ids(await pageOf(d));
      read(d, 2, ["N40001"]);
      read(d, 1, []);
      const after = await pageOf(d);
      expect(after).not.toContain("N40001");
      expect(ids(after)).toEqual(before);
      d.close();
    });

    test("a slip that lists a whole tab doesn't lead the page", async () => {
      const d = start();
      const tab = Array.from({ length: SHEET_DAILY_LIMIT + 1 }, (_, i) => `N${41000 + i}`);
      workbook(d, 20, tab.slice(0, 3));
      read(d, 2, tab);
      expect(await placesOf(d)).toEqual({ top: [], log: [], panel: tab });
      d.close();
    });

    test("both lists share the one cap, and the rest are counted", async () => {
      const d = start();
      for (let i = 0; i < REPORTED_PANEL_ROWS + 1; i++) {
        seed(d, `N${42000 + i}`, { verified: "Viasat", found: daysAgo(0) });
      }
      read(d, 2, ["N49999", ...Array.from({ length: 21 }, (_, i) => `N${42000 + i}`)]);
      const { top, panel } = partsOf(await pageOf(d));
      expect(tailsIn(top)).toEqual(["N49999"]);
      expect(tailsIn(panel).length).toBe(REPORTED_PANEL_ROWS - 1);
      expect(panel).toContain("And 2 more");
      d.close();
    });

    test("changes neither what search reads of the page nor the API's order", async () => {
      const [plain, d] = [start(), start()];
      read(plain, 2, []);
      read(d, 2, ["N40001"]);
      // An ordinary week: on a list gone quiet, a new listing redates the count.
      for (const x of [plain, d]) seed(x, "N10001", { verified: "Starlink", found: daysAgo(3) });
      const [without, page] = [await pageOf(plain), await pageOf(d)];
      const head = (html: string) => html.slice(0, html.indexOf("</head>"));
      const data = (html: string) =>
        html.match(/<script type="application\/ld\+json".*?<\/script>/gs);
      expect(head(page)).toBe(head(without));
      expect(data(page)).not.toBeNull();
      expect(data(page)).toEqual(data(without));
      const row = (await jsonOf(createApp(d), "/api/mismatches", UA)).listed_not_counted;
      expect(row).toMatchObject([{ tail_number: "N40001", reason: "new_listing" }]);
      for (const key of ["listed_at", "first_day", "workbook_read_at"]) {
        expect(JSON.stringify(row)).not.toContain(key);
      }
      d.close();
      plain.close();
    });

    test("is not on the all-airlines log", async () => {
      const d = start();
      read(d, 2, ["N40001"]);
      const text = await pageOf(d, HUB);
      expect(text).not.toContain(FRESH_TITLE);
      expect(text).not.toContain("N40001");
      d.close();
    });
  });

  test("the hub log stays confirmed-only", async () => {
    const { status, text } = await bodyOf(app, "/newly-equipped", HUB);
    expect(status).toBe(200);
    expect(text).not.toContain("Reported, not yet confirmed");
    expect(text).not.toContain('id="N20001"');
  });
});

describe("/feed.xml", () => {
  const entriesOf = (xml: string) => xml.split("<entry>").slice(1);

  test("reported entries are a kind of their own", async () => {
    const { text } = await bodyOf(app, "/feed.xml", UA);
    const entries = entriesOf(text);
    const reported = entries.filter((e) => e.includes('<category term="reported"/>'));
    const confirmed = entries.filter((e) => e.includes('<category term="confirmed"/>'));
    // N10002 is counted on its listing alone: the tier rule's "listed" kind.
    const listed = entries.filter((e) => e.includes('<category term="listed"/>'));
    expect(reported.length).toBe(2);
    expect(confirmed.length).toBe(1);
    expect(listed.length).toBe(1);
    expect(reported.length + confirmed.length + listed.length).toBe(entries.length);
    for (const e of reported) {
      expect(e).toContain("reported with Starlink, not yet confirmed</title>");
      expect(e).not.toContain("now has Starlink");
      expect(e).toContain("is not confirmed and is not in the tracker&apos;s Starlink count");
      expect(e).toContain("the date this tracker first read the listing");
      expect(e).toMatch(/<id>tag:[^<]+:reported:N2000\d<\/id>/);
      expect(e).toMatch(/<link href="https:\/\/[^"]+\/newly-equipped#N2000\d"\/>/);
    }
    for (const e of confirmed) {
      expect(e).toContain("now has Starlink</title>");
      expect(e).not.toContain("N2000");
    }
  });

  test("a tail's reported and confirmed entries never share an id", async () => {
    const { text } = await bodyOf(app, "/feed.xml", UA);
    const ids = [...text.matchAll(/<entry>\s*<title>[^<]*<\/title>\s*<id>([^<]+)<\/id>/g)].map(
      (m) => m[1]
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain(`https://${UA}/newly-equipped#N20001`);
  });

  test("the feed's own <updated> covers the newest entry of either kind", async () => {
    const { text } = await bodyOf(app, "/feed.xml", UA);
    const feedUpdated = text.match(/<\/id>\s*<updated>([^<]+)<\/updated>\s*<author>/)?.[1];
    expect(feedUpdated).toBe(`${daysAgo(1)}T12:00:00Z`);
    expect(text).toMatch(/<subtitle>[^<]*community listings this tracker has not confirmed/);
  });

  test("the hub feed carries no reported entries", async () => {
    const { text } = await bodyOf(app, "/feed.xml", HUB);
    expect(text).not.toContain('term="reported"');
    expect(text).not.toContain("N20001");
  });

  test("a discovery row is in neither kind of entry", async () => {
    const { text } = await bodyOf(app, "/feed.xml", UA);
    expect(text).not.toContain("N30005");
  });
});

describe("counts and the confirmed list stay as they were", () => {
  test("reported tails are in no total, list or CSV", async () => {
    const data = await jsonOf(app, "/api/data", UA);
    const tails = (data.starlinkPlanes as { TailNumber: string }[]).map((p) => p.TailNumber);
    expect(tails.sort()).toEqual(["N10001", "N10002"]);
    const csv = await bodyOf(app, "/data/starlink-tails.csv", UA);
    expect(csv.text).not.toContain("N20001");
    expect(csv.text).not.toContain("N20002");
    const badge = await bodyOf(app, "/badge.svg", UA);
    expect(badge.status).toBe(200);
  });

  test("removing the reported rows changes no count", async () => {
    const before = await jsonOf(app, "/api/fleet-summary", UA);
    const twin = makeSyntheticDb();
    seed(twin, "N10001", { verified: "Starlink", found: daysAgo(4) });
    seed(twin, "N10002", { verified: null, found: daysAgo(3) });
    seed(twin, "N30001", { verified: "None", found: daysAgo(2) });
    seed(twin, "N30002", { verified: "Viasat", found: daysAgo(REPORTED_MAX_AGE_DAYS + 5) });
    seed(twin, "N30003", { verified: "Viasat", found: daysAgo(2), gid: "ua_seed" });
    seed(twin, "N30004", { wifi: "Viasat", verified: "Viasat", found: daysAgo(2) });
    seed(twin, "N30005", { verified: "Viasat", found: daysAgo(1), gid: "discovery" });
    const after = await jsonOf(createApp(twin), "/api/fleet-summary", UA);
    expect({ ...after, generatedAt: null }).toEqual({ ...before, generatedAt: null });
    twin.close();
  });
});
