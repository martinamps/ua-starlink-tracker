/**
 * The Atom feed and the hub's home say of a counted aircraft what the one
 * tier rule says (sql/equipped.ts equippedTier).
 *
 * The feed once titled every counted aircraft "now has Starlink" under the
 * category "confirmed", one counted on the sheet alone among them, and the
 * hub's home listed the same aircraft with no mark. Each surface here is held
 * to the rule asked of the stored rows, never to a list of today's tails.
 *
 * Reads go through applyUnitedObservation. No test opens any outside host.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, verifierReadsWifi } from "../src/airlines/registry";
import { yesBasis } from "../src/airlines/starlink-basis";
import { PROVIDER_LABEL } from "../src/components/fleet/providers";
import { listedNotYetVerified } from "../src/components/newly-equipped-page";
import { LIKELY_LABEL } from "../src/components/ui/listed-doubt";
import { countStarlinkPlanes, getRecentInstalls, updateDatabase } from "../src/database/database";
import { equippedTier } from "../src/database/sql/equipped";
import { applyUnitedObservation, classifyCheckResult } from "../src/scripts/united-verdict";
import { FEED_LIKELY_TITLE, FEED_LISTED_TITLE, createApp, feedListedNote } from "../src/server/app";
import {
  addFleet,
  addPlane,
  makeFreshDb,
  makeSyntheticDb,
  openSnapshot,
  readableText,
  req,
  utc,
} from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const AS_HOST = "alaskastarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const MARK = PROVIDER_LABEL.starlink_listed;
const DAY = 24 * 3600;
const T0 = utc("2026-11-01T00:00:00Z");

afterEach(() => setSystemTime());
afterAll(() => setSystemTime());

/** The tier the one rule gives the tail, read from its stored rows. */
function tierOf(db: Database, tail: string, airline = "UA") {
  const listings = db
    .query("SELECT verified_wifi FROM starlink_planes WHERE TailNumber = ? AND airline = ?")
    .all(tail, airline) as { verified_wifi: string | null }[];
  const fleet = db
    .query("SELECT verified_wifi FROM united_fleet WHERE tail_number = ? AND airline = ?")
    .get(tail, airline) as { verified_wifi: string | null } | null;
  return equippedTier({
    listedVerified: listings.some((l) => l.verified_wifi === "Starlink"),
    fleetWifi: fleet?.verified_wifi,
  });
}

/** What the rule and the registry together say: counted, and not yet verified by us. */
const unverified = (db: Database, tail: string, airline: string) =>
  tierOf(db, tail, airline) === "listed" && verifierReadsWifi(AIRLINES[airline]);

/** Our list alone counts it, at an airline whose site never shows Wi-Fi. */
const listOnly = (db: Database, tail: string, airline: string) => {
  const row = db
    .query("SELECT Aircraft AS type FROM starlink_planes WHERE TailNumber = ? AND airline = ?")
    .get(tail, airline) as { type: string };
  return yesBasis(AIRLINES[airline], [row.type], [])?.by === "list";
};

function listedTail(db: Database, tail: string): void {
  addPlane(db, tail, null);
  addFleet(db, tail, "unknown", { verifiedAt: null });
}

/** A verified tail, one counted on its listing alone, one whose listing's
 * verdict was cleared while the roster's reading stands (verified), one whose
 * roster says confirmed with no reading (listed), and an Alaska listing no
 * check of ours can ever read. */
function seeded(): Database {
  const db = makeSyntheticDb();
  addPlane(db, "N12345", "Starlink");
  addFleet(db, "N12345", "confirmed", { verifiedWifi: "Starlink" });
  listedTail(db, "N777ZZ");
  addPlane(db, "N778ZZ", null);
  addFleet(db, "N778ZZ", "confirmed", { verifiedWifi: "Starlink" });
  addPlane(db, "N779ZZ", null);
  addFleet(db, "N779ZZ", "confirmed", { verifiedWifi: null });
  addPlane(db, "N555AS", null, { airline: "AS", aircraft: "Boeing 737 MAX 9" });
  return db;
}

interface Entry {
  tail: string;
  title: string;
  id: string;
  link: string;
  category: string;
  summary: string;
  updated: string;
}

async function feed(db: Database, host: string) {
  const res = await createApp(db).dispatch(req("/feed.xml", host));
  expect(res.status).toBe(200);
  const xml = await res.text();
  const pick = (e: string, re: RegExp) => e.match(re)?.[1] ?? "";
  const entries: Entry[] = xml
    .split("<entry>")
    .slice(1)
    .map((e) => {
      const link = pick(e, /<link href="([^"]+)"\/>/);
      return {
        tail: decodeURIComponent(link.split("#")[1] ?? ""),
        title: pick(e, /<title>([^<]*)<\/title>/),
        id: pick(e, /<id>([^<]*)<\/id>/),
        link,
        category: pick(e, /<category term="([^"]+)"\/>/),
        summary: pick(e, /<summary>([^<]*)<\/summary>/),
        updated: pick(e, /<updated>([^<]*)<\/updated>/),
      };
    });
  return { xml, entries, subtitle: pick(xml, /<subtitle>([^<]*)<\/subtitle>/) };
}

/** Holds one entry to the rule's answer for its tail. */
function expectKind(e: Entry, host: string, notVerified: boolean, likely = false) {
  const what = `${e.tail}: ${e.title}`;
  if (likely) {
    expect(e.title, what).toEndWith(FEED_LIKELY_TITLE);
    expect(e.category, what).toBe("listed");
    // The id it had as "now has Starlink", so no reader's app gets it twice.
    expect(e.id, what).toBe(`https://${host}/newly-equipped#${e.tail}`);
    expect(e.summary, what).toContain("likely has Starlink: it joined this tracker&apos;s list");
    expect(e.summary, what).toContain("alaskaair.com shows which aircraft flies a flight");
    expect(`${e.title} ${e.summary}`, what).not.toMatch(
      /now has Starlink|not yet|First seen flying Starlink/
    );
    return;
  }
  if (notVerified) {
    expect(e.title, what).toEndWith(FEED_LISTED_TITLE);
    expect(e.category, what).toBe("listed");
    expect(e.id, what).toBe(`tag:${host},2026:listed:${e.tail}`);
    expect(e.title, what).not.toContain("now has Starlink");
    expect(e.summary, what).not.toContain("now has Starlink");
    expect(e.summary, what).toContain(
      "probably has Starlink: it is listed with it and is in this tracker&apos;s count"
    );
    expect(e.summary, what).toMatch(/not settled/);
  } else {
    expect(e.title, what).toEndWith("now has Starlink");
    expect(e.category, what).toBe("confirmed");
    expect(e.id, what).toBe(e.link);
    expect(`${e.title} ${e.summary}`, what).not.toMatch(/not yet verified|not settled on Starlink/);
  }
}

let clock = T0;
const atom = (sec: number) => `${new Date(sec * 1000).toISOString().slice(0, 19)}Z`;
function read(db: Database, tail: string, provider: string) {
  clock += DAY;
  setSystemTime(new Date(clock * 1000));
  return applyUnitedObservation(
    db,
    classifyCheckResult(
      {
        hasStarlink: provider === "Starlink",
        wifiProvider: provider,
        tailNumber: tail,
        shipNumber: null,
        aircraftType: "737-900",
        flightNumber: "UA100",
        date: "2026-11-01",
        origin: "SFO",
        destination: "EWR",
      },
      tail,
      new Map()
    ),
    { flightNumber: "UA100", aircraftType: "737-900" }
  );
}

describe("/feed.xml: an entry says what the tier rule says of its aircraft", () => {
  test("United's feed: each entry's kind is the rule's, tail by tail", async () => {
    const db = seeded();
    const { entries } = await feed(db, UA_HOST);
    expect(entries.map((e) => e.tail).sort()).toEqual(["N12345", "N777ZZ", "N778ZZ", "N779ZZ"]);
    for (const e of entries) expectKind(e, UA_HOST, unverified(db, e.tail, "UA"));
    // The seed holds both kinds, so neither branch above passed on nothing.
    expect(entries.filter((e) => e.category === "listed").map((e) => e.tail)).toEqual([
      "N777ZZ",
      "N779ZZ",
    ]);
  });

  test("an aircraft counted on the sheet alone is not announced as having Starlink", async () => {
    const db = seeded();
    const { entries } = await feed(db, UA_HOST);
    const e = entries.find((x) => x.tail === "N777ZZ") as Entry;
    expect(e.title).toBe(`United Airlines N777ZZ (Boeing 737-900) ${FEED_LISTED_TITLE}`);
    expect(e.summary).toContain(feedListedNote("united.com").replace("'", "&apos;"));
    expect(e.summary).toContain("joined this tracker&apos;s list on 2026-01-01");
  });

  test("the mark changes no count and no entry appears or disappears", async () => {
    const db = seeded();
    const log = getRecentInstalls(db, "UA", 50);
    const { entries } = await feed(db, UA_HOST);
    expect(entries.map((e) => e.tail)).toEqual(log.map((r) => r.TailNumber));
    expect(countStarlinkPlanes(db, "UA")).toBe(4);
    expect(entries.filter((e) => e.category === "listed").length).toBe(
      log.filter(listedNotYetVerified).length
    );
  });

  test("the subtitle explains the listed entries only while the feed holds one", async () => {
    const db = seeded();
    expect((await feed(db, UA_HOST)).subtitle).toContain(FEED_LISTED_TITLE);
    db.query("UPDATE united_fleet SET verified_wifi = 'Starlink' WHERE airline = 'UA'").run();
    const after = await feed(db, UA_HOST);
    expect(after.entries.map((e) => e.category)).not.toContain("listed");
    expect(after.subtitle).not.toContain("not yet verified");
  });

  test("an airline whose check reads no Wi-Fi says likely, under the id and date it had", async () => {
    const db = seeded();
    expect(tierOf(db, "N555AS", "AS")).toBe("listed");
    for (const host of [AS_HOST, HUB_HOST]) {
      const { entries, xml, subtitle } = await feed(db, host);
      const e = entries.find((x) => x.tail === "N555AS") as Entry;
      expect(e, host).toBeDefined();
      expectKind(e, host, false, true);
      expect(e.updated).toBe("2026-01-01T12:00:00Z");
      expect(subtitle).toContain(FEED_LIKELY_TITLE);
      if (host === AS_HOST) expect(xml).not.toContain("not yet verified");
    }
    expect((await feed(db, UA_HOST)).subtitle).not.toContain("likely");
  });

  test("a plane of a type that all has it keeps its plain entry", async () => {
    const db = makeSyntheticDb();
    addPlane(db, "N640QX", null, { airline: "AS", aircraft: "Embraer E175LR" });
    for (const host of [AS_HOST, HUB_HOST]) {
      const { entries, subtitle } = await feed(db, host);
      expect(entries).toHaveLength(1);
      expectKind(entries[0], host, false);
      expect(subtitle).not.toContain("likely");
    }
  });

  test("a likely plane's first flight is one since the listing", async () => {
    const db = seeded();
    db.query(
      `INSERT INTO first_flights (airline, tail_number, flight_number, origin, destination, departed_at, recorded_at)
       VALUES ('AS', 'N555AS', 'ASA100', 'SEA', 'SFO', ?1, ?1)`
    ).run(utc("2026-02-01T00:00:00Z"));
    const e = (await feed(db, AS_HOST)).entries.find((x) => x.tail === "N555AS") as Entry;
    expect(e.summary).toContain("First flight seen since the listing: AS100");
    expectKind(e, AS_HOST, false, true);
  });

  test("the hub's feed, read through the per-airline cap, carries the same kinds", async () => {
    const db = seeded();
    const { entries } = await feed(db, HUB_HOST);
    expect(entries.map((e) => e.tail).sort()).toEqual([
      "N12345",
      "N555AS",
      "N777ZZ",
      "N778ZZ",
      "N779ZZ",
    ]);
    for (const e of entries) {
      const airline = e.tail === "N555AS" ? "AS" : "UA";
      expectKind(e, HUB_HOST, unverified(db, e.tail, airline), listOnly(db, e.tail, airline));
    }
    expect(entries.filter((e) => e.category === "listed").length).toBe(3);
  });

  test("on the snapshot every entry's kind is the rule's", async () => {
    const db = openSnapshot();
    for (const host of [UA_HOST, HUB_HOST]) {
      const log = new Map(getRecentInstalls(db, undefined, 5000).map((r) => [r.TailNumber, r]));
      const { entries } = await feed(db, host);
      expect(entries.length).toBeGreaterThan(0);
      for (const e of entries.filter((x) => x.category !== "reported")) {
        const row = log.get(e.tail);
        expect(row, e.tail).toBeDefined();
        const airline = row?.airline ?? "UA";
        expectKind(e, host, unverified(db, e.tail, airline), listOnly(db, e.tail, airline));
      }
    }
  });
});

describe("/feed.xml: what a reader sees as our checks settle", () => {
  const TAIL = "N777ZZ";
  const fresh = () => {
    clock = T0;
    const db = makeFreshDb();
    listedTail(db, TAIL);
    db.query("UPDATE starlink_planes SET DateFound = '2026-10-30'").run();
    return db;
  };
  const entryOf = async (db: Database) =>
    (await feed(db, UA_HOST)).entries.filter((e) => e.tail === TAIL);

  test("listed, read once, then verified: two entries over its life, each under its own id", async () => {
    const db = fresh();
    setSystemTime(new Date(T0 * 1000));
    const [listed] = await entryOf(db);
    expectKind(listed, UA_HOST, true);

    read(db, TAIL, "Starlink");
    expect(tierOf(db, TAIL)).toBe("listed");
    const once = await entryOf(db);
    expect(once.length).toBe(1);
    expectKind(once[0], UA_HOST, true);
    // The same entry to a reader: same id, same date. Nothing new arrives.
    expect(once[0].id).toBe(listed.id);
    expect(once[0].updated).toBe(listed.updated);

    read(db, TAIL, "Starlink");
    expect(tierOf(db, TAIL)).toBe("verified");
    const settled = await entryOf(db);
    expect(settled.length).toBe(1);
    expectKind(settled[0], UA_HOST, false);
    // A second entry to a reader, once: a new id, and the listed one is gone.
    expect(settled[0].id).not.toBe(listed.id);
    expect(settled[0].link).toBe(listed.link);
    // Dated when our checks settled, the read just taken, not the found day:
    // it first reaches a reader then, so a reader sorting by date sees it new.
    expect(settled[0].updated).toBe(atom(clock));
    expect(settled[0].updated > listed.updated).toBe(true);
    expect(settled[0].summary).toContain(
      "joined this tracker&apos;s list of Starlink aircraft on 2026-10-30"
    );
    db.close();
  });

  test("the settled entry's date holds through later reads and the hourly sheet sync", async () => {
    const db = fresh();
    db.query("UPDATE starlink_planes SET sheet_gid = '100', sheet_type = 'B737'").run();
    read(db, TAIL, "Starlink");
    read(db, TAIL, "Starlink");
    const settledAt = atom(clock);
    expect((await entryOf(db))[0].updated).toBe(settledAt);

    read(db, TAIL, "Starlink");
    read(db, TAIL, "Starlink");
    const sheet = [
      {
        TailNumber: TAIL,
        Aircraft: "Boeing 737-900",
        WiFi: "Starlink",
        sheet_gid: "100",
        sheet_type: "B737",
        fleet: "mainline" as const,
        OperatedBy: "United Airlines",
      },
    ];
    const stats = {
      express: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
      mainline: { total: 100, starlink: 30, unverified: 0, percentage: 30 },
    };
    updateDatabase(db, 200, sheet, stats, "UA");
    const [after] = await entryOf(db);
    expectKind(after, UA_HOST, false);
    expect(after.updated).toBe(settledAt);
    db.close();
  });

  test("a read of another provider clears the date; a new settle sets a new one", async () => {
    const db = fresh();
    for (let i = 0; i < 2; i++) read(db, TAIL, "Starlink");
    const first = atom(clock);
    for (let i = 0; i < 4; i++) read(db, TAIL, "Viasat");
    expect(tierOf(db, TAIL)).toBe("listed");
    const stamp = () =>
      (
        db
          .query("SELECT starlink_settled_at AS at FROM starlink_planes WHERE TailNumber = ?")
          .get(TAIL) as { at: number | null }
      ).at;
    expect(stamp()).toBeNull();
    for (let i = 0; i < 4 && tierOf(db, TAIL) !== "verified"; i++) read(db, TAIL, "Starlink");
    expect(tierOf(db, TAIL)).toBe("verified");
    const [again] = await entryOf(db);
    expectKind(again, UA_HOST, false);
    expect(again.updated).toBe(atom(clock));
    expect(again.updated > first).toBe(true);
    db.close();
  });

  test("a confirmed tail unread for longer than the window keeps its tier and its date when it reads Starlink again", async () => {
    const db = fresh();
    for (let i = 0; i < 2; i++) read(db, TAIL, "Starlink");
    const settledAt = atom(clock);
    clock += 40 * DAY;
    // One read is too few to settle on, and the second settles again.
    for (const verdict of [null, "Starlink"]) {
      expect(read(db, TAIL, "Starlink")?.verdict).toBe(verdict);
      expect(tierOf(db, TAIL)).toBe("verified");
      const [entry] = await entryOf(db);
      expectKind(entry, UA_HOST, false);
      expect(entry.updated).toBe(settledAt);
    }
    db.close();
  });

  test("a confirmed tail unread for longer than the window is still corrected when it reads another provider", async () => {
    const db = fresh();
    for (let i = 0; i < 2; i++) read(db, TAIL, "Starlink");
    clock += 40 * DAY;
    read(db, TAIL, "Viasat");
    expect(tierOf(db, TAIL)).toBe("listed");
    read(db, TAIL, "Viasat");
    expect(countStarlinkPlanes(db, "UA")).toBe(0);
    db.close();
  });

  test("a listing settled before the stamp was kept keeps its found day", async () => {
    const db = fresh();
    for (let i = 0; i < 2; i++) read(db, TAIL, "Starlink");
    db.query("UPDATE starlink_planes SET starlink_settled_at = NULL").run();
    const [e] = await entryOf(db);
    expectKind(e, UA_HOST, false);
    expect(e.updated).toBe("2026-10-30T12:00:00Z");
    db.close();
  });

  test("the feed's own <updated> is its newest entry's, a settle included", async () => {
    const db = fresh();
    addPlane(db, "N12345", "Starlink");
    addFleet(db, "N12345", "confirmed", { verifiedWifi: "Starlink" });
    db.query(
      "UPDATE starlink_planes SET DateFound = '2026-11-01' WHERE TailNumber = 'N12345'"
    ).run();
    for (let i = 0; i < 2; i++) read(db, TAIL, "Starlink");
    const { xml, entries } = await feed(db, UA_HOST);
    const newest = entries
      .map((e) => e.updated)
      .sort()
      .at(-1);
    expect(newest).toBe(atom(clock));
    expect(xml.match(/<\/subtitle>[\s\S]*?<updated>([^<]*)<\/updated>/)?.[1]).toBe(newest);
    // Newest first: the settled tail, found earlier, now leads the feed.
    expect(entries[0].tail).toBe(TAIL);
    db.close();
  });

  test("a tail whose kind moves back and forth never shows a third id", async () => {
    const db = fresh();
    setSystemTime(new Date(T0 * 1000));
    const ids = new Set<string>();
    const note = async () => {
      for (const e of await entryOf(db)) ids.add(e.id);
    };
    await note();
    for (let i = 0; i < 3; i++) {
      db.query("UPDATE united_fleet SET verified_wifi = 'Starlink' WHERE tail_number = ?").run(
        TAIL
      );
      await note();
      db.query("UPDATE united_fleet SET verified_wifi = NULL WHERE tail_number = ?").run(TAIL);
      await note();
    }
    expect(ids.size).toBe(2);
    db.close();
  });
});

describe("the hub's home: its lists carry the mark", () => {
  const home = async (db: Database, host = HUB_HOST) => {
    const res = await createApp(db).dispatch(req("/", host));
    expect(res.status).toBe(200);
    return readableText(await res.text());
  };
  /** "Recent installs": each row's HTML up to the next row, by tail. */
  const recent = (html: string) => {
    const from = html.indexOf("Recent installs");
    expect(from).toBeGreaterThan(-1);
    const panel = html.slice(from, html.indexOf('id="answers"', from));
    return new Map(
      panel
        .split(/<a href="[^"]*(?:[?&]q=|\/fleet\/)/)
        .slice(1)
        .map((row) => [row.match(/^([A-Z0-9-]+)/)?.[1] ?? "", row] as const)
    );
  };
  /** The aircraft table's rows, by tail. */
  const table = (html: string) =>
    new Map(
      html
        .slice(0, html.indexOf('id="list-empty"'))
        .split("js-aircraft-row")
        .slice(1)
        .map((row) => [row.match(/data-tail="([^"]+)"/)?.[1]?.toUpperCase() ?? "", row] as const)
    );
  const airlineOf = (db: Database, tail: string) =>
    (
      db.query("SELECT airline FROM starlink_planes WHERE TailNumber = ?").get(tail) as {
        airline: string;
      }
    ).airline;

  test("Recent installs marks each row the rule calls listed, and no other", async () => {
    const db = seeded();
    const rows = recent(await home(db));
    expect([...rows.keys()].sort()).toEqual(["N12345", "N555AS", "N777ZZ", "N778ZZ", "N779ZZ"]);
    for (const [tail, row] of rows) {
      const want = unverified(db, tail, airlineOf(db, tail));
      expect(`${tail} ${row.includes(MARK)}`).toBe(`${tail} ${want}`);
    }
    expect([...rows].filter(([, row]) => row.includes(MARK)).map(([t]) => t)).toEqual([
      "N777ZZ",
      "N779ZZ",
    ]);
  });

  test("Recent installs opens each plane's own page where its airline's site has them", async () => {
    const db = seeded();
    const app = createApp(db);
    const html = await home(db);
    const panel = html.slice(html.indexOf("Recent installs"), html.indexOf('id="answers"'));
    const links = [...panel.matchAll(/<a href="(https:[^"]+)"/g)].map((m) => new URL(m[1]));
    expect(links.length).toBe(5);
    for (const { host, pathname, search } of links) {
      const paged = host === UA_HOST || host === AS_HOST;
      expect(`${host}${pathname}${search}`).toMatch(paged ? /\/fleet\/N\w+$/ : /\/\?.*q=/);
      expect((await app.dispatch(req(pathname + search, host))).status).toBe(200);
    }
  });

  test("the aircraft table marks each row the rule calls listed, and no other", async () => {
    const db = seeded();
    const rows = table(await home(db));
    expect([...rows.keys()].sort()).toEqual(["N12345", "N555AS", "N777ZZ", "N778ZZ", "N779ZZ"]);
    for (const [tail, row] of rows) {
      const want = unverified(db, tail, airlineOf(db, tail));
      expect(`${tail} ${row.includes(MARK)}`).toBe(`${tail} ${want}`);
    }
    expect(rows.get("N555AS")).not.toContain("not yet verified");
    const likely = [...rows].filter(([, row]) => row.includes(LIKELY_LABEL)).map(([t]) => t);
    expect(likely).toEqual(["N555AS"]);
  });

  test("on the snapshot both lists mark exactly the rows the rule calls listed", async () => {
    const db = openSnapshot();
    const html = await home(db);
    for (const rows of [recent(html), table(html)]) {
      expect(rows.size).toBeGreaterThan(0);
      for (const [tail, row] of rows) {
        const want = unverified(db, tail, airlineOf(db, tail));
        expect(`${tail} ${row.includes(MARK)}`).toBe(`${tail} ${want}`);
      }
    }
    for (const [tail, row] of table(html)) {
      const want = listOnly(db, tail, airlineOf(db, tail));
      expect(`${tail} ${row.includes(LIKELY_LABEL)}`).toBe(`${tail} ${want}`);
    }
  });

  test("Alaska's home says 'not yet verified' of no aircraft", async () => {
    const db = seeded();
    addPlane(db, "N640QX", null, { airline: "AS", aircraft: "Embraer E175LR" });
    const html = await home(db, AS_HOST);
    expect(html).not.toContain("not yet verified");
    const rows = table(html);
    expect(rows.get("N555AS")).toContain(LIKELY_LABEL);
    expect(rows.get("N640QX")).not.toContain(LIKELY_LABEL);
  });
});
