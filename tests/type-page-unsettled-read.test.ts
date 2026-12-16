/**
 * #758 made a /fleet square for a plane our checks have read, but whose
 * reading hasn't settled, say what the check read. The type pages and the
 * /fleet type bars still called such a plane "not checked yet": the United
 * 737 MAX 9 page's opening lines and FAQ said "1 tail not checked yet." of
 * N17497, read once as Viasat on 15 Dec. They now word the "unknown" bucket
 * from the same reads the squares use. The bucket stays, so no count moves:
 * the type page's figures, the bar's figure and the equipped total are the
 * same with the checks logged as without them.
 *
 * Seeded on a fresh database, so each rule stands on rows the test wrote.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  type AircraftPageDef,
  aircraftPagesFor,
  aircraftTypeFaq,
  answerFor,
} from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { getAircraftTypePageData } from "../src/database/database";
import { programmeHeadline, programmeRoster } from "../src/database/roster";
import { createApp } from "../src/server/app";
import type { AircraftTypePageData, WifiProvider } from "../src/types";
import { addFleet, addPlane, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);
const SLUG = "737-900";

function addCheck(db: Database, tail: string, provider: string, daysAgo: number) {
  db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, aircraft_type, flight_number, error, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, 'Boeing 737-900', 'UA100', NULL, 1, 'UA')`
  ).run(tail, now - daysAgo * DAY, provider === "Starlink" ? 1 : 0, provider);
}

/** One 737-900 fleet; only `withChecks` logs the checks. `never` adds a plane
 * no check has read. */
function seed(withChecks: boolean, never = false): Database {
  const db = makeFreshDb();
  for (const tail of ["N1VER", "N2VER", "N3VER"]) {
    addPlane(db, tail, "Starlink");
    addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY });
  }
  for (const tail of ["N4VIA", "N4VIB"]) {
    addFleet(db, tail, "negative", { verifiedWifi: "Viasat", verifiedAt: now - 3 * DAY });
  }
  // One clean read of Viasat, nothing settled (N17497 on 15 Dec).
  addFleet(db, "N5ONE", "unknown", { verifiedAt: null });
  if (never) addFleet(db, "N5NEW", "unknown", { verifiedAt: null });
  if (withChecks) {
    for (const tail of ["N1VER", "N2VER", "N3VER"]) addCheck(db, tail, "Starlink", 1);
    for (const tail of ["N4VIA", "N4VIB"]) addCheck(db, tail, "Viasat", 3);
    addCheck(db, "N5ONE", "Viasat", 0.2);
  }
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  return db;
}

const page = async (db: Database, path: string) =>
  (
    await createApp(db).dispatch(
      req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
    )
  ).text();
const decode = (s: string) =>
  s
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
/** The type bar's own words for the 737-900 row on /fleet. */
const barLabel = (doc: string) => decode(doc.match(/aria-label="(737-900: [^"]*)"/)?.[1] ?? "");
/** The legend names the bucket, "Not checked yet, or checked but not
 * settled"; no plane is called unchecked there, so it is read apart. */
const withoutLegend = (s: string) =>
  s.replace(/not checked yet, or checked but not settled/gi, "LEGEND");

let checked: Database;
let bare: Database;
let mixed: Database;
let typeHtml: string;
let mixedHtml: string;
let fleetHtml: string;

beforeAll(async () => {
  checked = seed(true);
  bare = seed(false);
  mixed = seed(true, true);
  typeHtml = await page(checked, `/fleet/${SLUG}`);
  mixedHtml = await page(mixed, `/fleet/${SLUG}`);
  fleetHtml = await page(checked, "/fleet");
});

describe("a type page never calls a plane our checks have read not checked", () => {
  test("the page is served from the seeded rows", () => {
    const data = getAircraftTypePageData(checked, "UA", SLUG);
    expect(data).not.toBeNull();
    expect([data?.unchecked, data?.unsettled]).toEqual([1, 1]);
    expect(typeHtml).toContain("N5ONE");
  });

  test("its opening lines and FAQ say the plane was checked, not settled", () => {
    const text = decode(readableText(typeHtml));
    expect(text).toContain("1 tail checked but not settled.");
    expect(text).toContain("have Viasat. 1 checked but not settled.");
    expect(withoutLegend(decode(typeHtml))).not.toMatch(/not checked yet/i);
  });

  test("a plane never read is still not checked yet, named apart", () => {
    const text = decode(readableText(mixedHtml));
    expect(text).toContain("1 tail not checked yet, 1 checked but not settled.");
    expect(text).toContain("have Viasat. 1 not checked yet, 1 checked but not settled.");
  });

  test("the /fleet type bar names the read plane apart from the bucket", () => {
    expect(barLabel(fleetHtml)).toBe(
      "737-900: 3 of 6 with Starlink (50%). 3 Starlink, 2 Viasat, 1 Checked but not settled"
    );
    expect(decode(fleetHtml).replace(/<!-- -->/g, "")).toContain(
      "Empty track: no Wi-Fi or not checked yet, or checked but not settled"
    );
  });

  test("without a read plane the bar and the page keep their words", async () => {
    expect(barLabel(await page(bare, "/fleet"))).toBe(
      "737-900: 3 of 6 with Starlink (50%). 3 Starlink, 2 Viasat, 1 Not checked yet"
    );
    expect(decode(readableText(await page(bare, `/fleet/${SLUG}`)))).toContain(
      "1 tail not checked yet."
    );
  });
});

describe("the type page's words move no count", () => {
  const counts = (d: AircraftTypePageData | null) => {
    if (!d) throw new Error("no type page");
    const { total, starlink, equipped, providers, checked, knownOther, unchecked } = d;
    return {
      total,
      starlink,
      equipped,
      providers,
      checked,
      knownOther,
      unchecked,
      listed: d.listedAwaitingVerification,
      buckets: d.tails.map((t) => [t.tail, t.provider]),
    };
  };

  test("every count on the page's data is the same with the checks as without", () => {
    expect(counts(getAircraftTypePageData(checked, "UA", SLUG))).toEqual(
      counts(getAircraftTypePageData(bare, "UA", SLUG))
    );
  });

  test("the share the page and its bar give is the same", async () => {
    const bareHtml = await page(bare, `/fleet/${SLUG}`);
    const figure = (doc: string) => [
      doc.match(/data-equipped="(\d+)"/)?.[1],
      doc.match(/data-total="(\d+)"/)?.[1],
    ];
    expect(figure(typeHtml)).toEqual(figure(bareHtml));
    expect(figure(typeHtml)).toEqual(["3", "6"]);
    const bareFleet = await page(bare, "/fleet");
    const head = (s: string) => s.split(".")[0];
    expect(head(barLabel(fleetHtml))).toBe(head(barLabel(bareFleet)));
  });

  test("the equipped total is the same", () => {
    const equipped = (db: Database) =>
      programmeRoster(db, "UA")
        .filter((r) => r.equipped)
        .map((r) => r.tail_number)
        .sort();
    expect(equipped(checked)).toEqual(equipped(bare));
    expect(programmeHeadline(checked, "UA")).toEqual(programmeHeadline(bare, "UA"));
  });
});

describe("answerFor and the FAQ word the bucket from its reads", () => {
  const def = (slug: string) =>
    aircraftPagesFor("UA").find((d) => d.slug === slug) as AircraftPageDef;
  const input = (over: Partial<AircraftTypePageData>): AircraftTypePageData => ({
    airline: "UA",
    family: "B737-900",
    total: 10,
    starlink: 0,
    equipped: 0,
    providers: {
      starlink: 0,
      starlink_listed: 0,
      viasat: 0,
      panasonic: 0,
      thales: 0,
      none: 0,
      unknown: 0,
    } as Record<WifiProvider, number>,
    checked: 10,
    knownOther: 0,
    unchecked: 0,
    unsettled: 0,
    tails: [],
    starlinkTails: [],
    variants: null,
    listedAwaitingVerification: [],
    firstSeen: null,
    recentInstalls: [],
    pipeline: null,
    routes: [],
    routeTotals: { departures: 0, pairs: 0 },
    flightNumbers: [],
    flightNumbersScope: "all",
    dataClock: null,
    logClock: null,
    ...over,
  });

  test("a share: the read plane is checked but not settled, and the share is unchanged", () => {
    const over = { total: 194, starlink: 85, knownOther: 107, checked: 192, unchecked: 1 };
    const read = answerFor(input({ ...over, unsettled: 1 }), def("737-max-9"), null);
    const unread = answerFor(input(over), def("737-max-9"), null);
    expect(read.sentence).toBe("1 tail checked but not settled.");
    expect(unread.sentence).toBe("1 tail not checked yet.");
    expect([read.kind, read.headline, read.effective]).toEqual([
      unread.kind,
      unread.headline,
      unread.effective,
    ]);
  });

  test("no plane read is called not checked in the FAQ", () => {
    const data = input({
      total: 194,
      starlink: 85,
      knownOther: 107,
      checked: 192,
      unchecked: 1,
      unsettled: 1,
      providers: { starlink: 85, viasat: 107, unknown: 1 } as Record<WifiProvider, number>,
    });
    const faq = aircraftTypeFaq(data, def("737-max-9"), [], null);
    for (const item of faq) expect(item.a).not.toContain("not checked yet");
    expect(faq.map((i) => i.a).join(" ")).toContain("1 checked but not settled.");
  });

  test("every one checked: a read plane that isn't settled isn't called checked Starlink", () => {
    const over = { total: 10, starlink: 9, checked: 9, unchecked: 1 };
    expect(answerFor(input(over), def("e175"), null).kind).toBe("all_checked");
    const read = answerFor(input({ ...over, unsettled: 1 }), def("e175"), null);
    expect(read.kind).toBe("most");
    expect(read.headline).toBe("9 of 10 (90%).");
    expect(read.sentence).toBe("1 tail checked but not settled.");
    expect(read.shareLine ?? "").not.toContain("we've checked");
  });

  test("none settled: the page says checked, not settled, where a check read a plane", () => {
    const over = { total: 10, checked: 0, unchecked: 10 };
    const unread = answerFor(input(over), def("737-900"), null);
    expect([unread.kind, unread.headline]).toEqual(["unknown", "Not checked yet."]);
    const read = answerFor(input({ ...over, unsettled: 2 }), def("737-900"), null);
    expect(read.kind).toBe("unknown");
    expect(read.headline).toBe("Not settled yet.");
    expect(read.sentence).toBe(
      "None of United's 10 737-900s has a settled reading on united.com yet: 8 not checked yet, 2 checked but not settled."
    );
  });

  test("none with Starlink: the checked count keeps its read planes apart", () => {
    const over = { total: 10, checked: 7, knownOther: 7, unchecked: 3 };
    expect(answerFor(input(over), def("737-900"), null).sentence).toContain(
      "(7 checked on united.com, 3 not yet)"
    );
    expect(answerFor(input({ ...over, unsettled: 1 }), def("737-900"), null).sentence).toContain(
      "(7 checked on united.com, 1 checked but not settled, 2 not yet)"
    );
    expect(answerFor(input({ ...over, unsettled: 3 }), def("737-900"), null).sentence).toContain(
      "(7 checked on united.com, 3 checked but not settled)"
    );
  });
});
