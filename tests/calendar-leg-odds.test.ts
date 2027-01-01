/**
 * The calendar entry of a number that flies several legs in a day. Saved from
 * the number's own page, it gave one figure for them all, 49% where one leg
 * had 10%, under a page that gives each leg its own. The entry now gives the
 * page's rows, whether every plane is still to come or one is known.
 *
 * Every flight here is made up, the clock is pinned, and nothing is looked up.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { oddsBasis } from "../src/client/flight-answer";
import { departureLocalDate } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, makeFreshDb, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const TODAY = utc("2026-12-15T00:00:00Z");
const NOW = TODAY + 6 * HOUR;
const FN = "UA2205";
const NEO = ["N14501", "N14502", "N14503", "N14504"];
const TRIPLE = ["N204UA", "N206UA", "N209UA", "N210UA"];
const MAX8 = "N37502";

interface Leg {
  from: string;
  to: string;
  hour: number;
  tails: string[];
}
const ORF: Leg = { from: "ORF", to: "IAD", hour: 13, tails: NEO };
const IAD: Leg = { from: "IAD", to: "IAH", hour: 17, tails: TRIPLE };
const IAH: Leg = { from: "IAH", to: "LAS", hour: 22, tails: NEO };

let db: Database;
let lookups = 0;

const dateIn = (days: number) =>
  new Date((TODAY + days * DAY_SEC) * 1000).toISOString().slice(0, 10);

/** Flown daily for `days` days, on the leg's planes in turn. */
function flown(fn: string, legs: Leg[], days = 6) {
  for (const { from, to, hour, tails } of legs) {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 7200, ?, ?, 20)`
    ).run(fn, from, to, NOW - 30 * DAY_SEC, NOW - HOUR);
    for (let d = 1; d <= days; d++) {
      const dep = TODAY - d * DAY_SEC + hour * HOUR;
      db.query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      ).run(
        fn,
        departureLocalDate(from, dep),
        from,
        to,
        tails[d % tails.length],
        dep,
        dep + 2 * HOUR,
        dep,
        dep
      );
    }
  }
}

/** The plane's own schedule for tomorrow: these legs of the number. */
const down = (tail: string, legs: Leg[], more: { cancelled?: true } = {}) =>
  updateFlights(
    db,
    tail,
    legs.map(({ from, to, hour }) => {
      const departure_time = TODAY + DAY_SEC + hour * HOUR;
      return {
        flight_number: FN,
        departure_airport: from,
        arrival_airport: to,
        departure_time,
        arrival_time: departure_time + 2 * HOUR,
        ...more,
      };
    })
  );

/** On the community's list for eight days, and read as Viasat since. */
function listedAndReadOtherwise(tail: string) {
  addPlane(db, tail, null, { aircraft: "Boeing 737-900" });
  db.query(
    `UPDATE starlink_planes SET DateFound = ?, sheet_gid = '4', verified_wifi = 'Viasat',
       verified_at = ?, listed_at = ? WHERE TailNumber = ?`
  ).run(dateIn(-8), NOW - DAY_SEC, NOW - 8 * DAY_SEC, tail);
  addFleet(db, tail, "negative", {
    aircraftType: "Boeing 737-900",
    verifiedWifi: "Viasat",
    verifiedAt: NOW - DAY_SEC,
  });
  for (const ago of [2, 1]) {
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink,
         wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
       VALUES (?, 'united', ?, 0, 'Viasat', 'Boeing 737-900', 'UA100', 1, 'UA')`
    ).run(tail, NOW - ago * DAY_SEC);
  }
}

beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  lookups = 0;
  setAssignmentFetcher(async () => {
    lookups++;
    return [];
  });
  db = makeFreshDb();
  const plane = (tail: string, aircraft: string, starlink: boolean) => {
    if (starlink) addPlane(db, tail, "Starlink", { aircraft });
    addFleet(db, tail, starlink ? "confirmed" : "negative", {
      aircraftType: aircraft,
      verifiedWifi: starlink ? "Starlink" : "Panasonic",
      verifiedAt: NOW - DAY_SEC,
    });
  };
  for (const t of NEO) plane(t, "Airbus A321-271NX", true);
  for (const t of TRIPLE) plane(t, "Boeing 777-222", false);
  plane(MAX8, "Boeing 737 MAX 8", true);
  // One of each type the other way, so that neither reads 100% or 0%.
  plane("N14505", "Airbus A321-271NX", false);
  plane("N211UA", "Boeing 777-222", true);
});
afterEach(() => {
  expect(lookups).toBe(0);
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const get = async (path: string) => (await bodyOf(createApp(db), path, UA)).text;

async function entry(fn: string, date: string, query = "") {
  const lines = (await get(`/cal/${fn}/${date}.ics${query}`)).replace(/\r\n /g, "").split("\r\n");
  const prop = (name: string) =>
    lines
      .find((l) => l.startsWith(`${name}:`))
      ?.slice(name.length + 1)
      .replace(/\\([,;])/g, "$1") ?? "";
  return {
    title: prop("SUMMARY"),
    said: prop("DESCRIPTION").split("\\n"),
    uid: prop("UID"),
    version: prop("SEQUENCE"),
  };
}

/** The page's rows: "ORF → IAD" with the words at its end, "About 87% chance". */
async function pageRows(fn: string, date: string) {
  const top = (await get(`/check-flight/${fn}/${date}`)).match(/<div data-legs[\s\S]*?<\/ul>/)?.[0];
  return [
    ...(top ?? "").matchAll(/<li data-leg="(\w+)-(\w+)"[\s\S]*?<strong[^>]*>([\s\S]*?)<\/strong>/g),
  ].map(([, from, to, words]) => ({
    leg: `${from} → ${to}`,
    words: words
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  }));
}
const percent = (words: string) => words.match(/\d+%/)?.[0] ?? words;

describe("a number whose planes are all still to come", () => {
  beforeEach(() => flown(FN, [ORF, IAD, IAH]));

  test.each([0, 1, 2, 5, 40])("in %i days: the entry has the page's rows", async (days) => {
    const date = dateIn(days);
    const rows = await pageRows(FN, date);
    expect(rows.map((r) => r.leg)).toEqual(["ORF → IAD", "IAD → IAH", "IAH → LAS"]);
    const { title, said } = await entry(FN, date);
    const first = said.findIndex((l) => l.startsWith("ORF → IAD: "));
    expect(said.slice(first, first + 3)).toEqual(rows.map((r) => `${r.leg}: ${r.words}`));
    expect(said[first - 1]).toContain("UA2205 covers three flights. Starlink on ");
    expect(title).toBe(
      `UA2205 · Starlink chance: ${rows.map((r) => `${r.leg.replace(" → ", "→")} ${percent(r.words)}`).join(", ")}`
    );
  });

  test("the one figure, true of no leg, is gone, and its basis counts no flights of them all", async () => {
    const { probability } = predictLegOrFlight(createReaderFactory(db)("UA"), FN);
    const figure = `${Math.round(probability * 100)}%`;
    const { title, said } = await entry(FN, dateIn(1));
    expect([title, ...said].join("\n")).not.toContain(figure);
    const basis = "Based on the aircraft on recent UA2205 flights.";
    expect(said).toContain(basis);
    expect(await get(`/check-flight/${FN}/${dateIn(1)}`)).toContain(basis);
  });

  test("odds on very few flights say how few", async () => {
    flown("UA2203", [ORF, IAD], 2);
    expect(await pageRows("UA2203", dateIn(5))).toHaveLength(2);
    const basis = "Based on the aircraft on 4 recent UA2203 flights.";
    expect((await entry("UA2203", dateIn(5))).said).toContain(basis);
    expect(await get(`/check-flight/UA2203/${dateIn(5)}`)).toContain(basis);
  });

  test.each([
    [12, 0, "on recent UA1 flights"],
    [12, 2, "on recent and upcoming UA1 flights"],
    [6, 6, "assigned to upcoming UA1 flights"],
    [4, 1, "on 3 recent UA1 flights and 1 upcoming"],
    [1, 0, "on 1 recent UA1 flight"],
  ])("%i flights, %i of them to come: the aircraft %s", (n, planned, words) => {
    expect(oddsBasis(n, planned, "UA1", true)).toBe(`Based on the aircraft ${words}.`);
  });

  test("it is the entry a calendar already holds, not a second one", async () => {
    const before = await entry(FN, dateIn(1));
    expect(before).toMatchObject({ uid: `${FN}-${dateIn(1)}@${UA}`, version: "0" });
    down(NEO[0], [ORF]);
    const after = await entry(FN, dateIn(1));
    expect(after.uid).toBe(before.uid);
    expect(Number(after.version)).toBeGreaterThan(Number(before.version));
  });

  test("the entry of one leg keeps its one figure and its words", async () => {
    const row = (await pageRows(FN, dateIn(5))).find((r) => r.leg === "IAD → IAH");
    const { title, said } = await entry(FN, dateIn(5), "?origin=IAD&destination=IAH");
    const odds = percent(row?.words ?? "");
    expect(title).toBe(`UA2205 IAD→IAH · ${odds} chance of Starlink`);
    expect(said[0]).toBe(
      `No aircraft assigned yet. About ${odds} Starlink odds, weighted to recent UA2205 flights (6 tracked).`
    );
    expect(said[1]).toBe("");
  });
});

describe("a number that one figure fits", () => {
  test.each([
    ["two legs on planes alike", [ORF, IAH]],
    ["one leg", [ORF]],
  ])("%s: the entry is as it was", async (_name, legs) => {
    // Connected, or they would be other days' routes.
    const [a, b] = legs;
    flown("UA2202", b ? [a, { ...b, from: a.to }] : [a]);
    expect(await pageRows("UA2202", dateIn(5))).toEqual([]);
    const { title, said } = await entry("UA2202", dateIn(5));
    expect(title).toMatch(/^UA2202 · \d+% chance of Starlink$/);
    expect(said[0]).toMatch(
      /^No aircraft assigned yet\. About \d+% Starlink odds, weighted to recent UA2202 flights \(\d+ tracked\)\.$/
    );
    expect(said[1]).toBe("");
  });
});

describe("a number with a plane known on some of its legs", () => {
  beforeEach(() => flown(FN, [ORF, IAD, IAH]));
  const DATE = dateIn(1);

  test.each([
    ["Starlink", NEO[0], "Yes", "Starlink ✅"],
    ["Starlink on a type often swapped", MAX8, "Planned can change", "Starlink planned:"],
  ])("%s: the open legs have the page's odds beside it", async (_name, tail, word, mark) => {
    down(tail, [ORF]);
    const rows = await pageRows(FN, DATE);
    expect(rows[0]).toEqual({ leg: "ORF → IAD", words: word });
    const [iad, iah] = rows.slice(1).map((r) => percent(r.words));
    const { title, said } = await entry(FN, DATE);
    expect(title).toBe(
      `UA2205 · ${mark} ORF→IAD, IAD→IAH ${iad} chance if flown, IAH→LAS ${iah} chance if flown · ${tail}`
    );
    expect(said).toContain(
      `Chance of Starlink: about ${iad} on IAD → IAH, about ${iah} on IAH → LAS.`
    );
  });

  test("none, on one leg: the entry's no is that leg's, with the others' odds", async () => {
    down(TRIPLE[0], [IAD]);
    const [orf, iad, iah] = await pageRows(FN, DATE);
    expect(iad.words).toBe("No");
    const { title, said } = await entry(FN, DATE);
    expect(title).toStartWith("UA2205 · No Starlink on IAD→IAH");
    for (const r of [orf, iah]) {
      expect(said.join("\n")).toContain(`about ${percent(r.words)} chance of Starlink`);
    }
  });

  test("not confirmed, on one leg: said of that leg, with the others' odds", async () => {
    listedAndReadOtherwise("N501NC");
    down("N501NC", [ORF]);
    const [orf, ...open] = await pageRows(FN, DATE);
    expect(orf.words).toBe("Not confirmed");
    const { title, said } = await entry(FN, DATE);
    expect(title).toBe("UA2205 · Starlink not confirmed on ORF→IAD (N501NC)");
    for (const r of open) {
      expect(said.join("\n")).toContain(`about ${percent(r.words)} chance of Starlink`);
    }
    down(NEO[1], [IAH]);
    const iad = percent((await pageRows(FN, DATE))[1].words);
    const beside = await entry(FN, DATE);
    expect(beside.title).toBe(
      `UA2205 · Starlink ✅ IAH→LAS, ORF→IAD not confirmed, IAD→IAH ${iad} chance if flown · ${NEO[1]}`
    );
    expect(beside.said).toContain(`Chance of Starlink: about ${iad} on IAD → IAH.`);
  });

  test("a yes and a no: only the leg without a plane has odds", async () => {
    down(NEO[0], [ORF]);
    down(TRIPLE[0], [IAD]);
    const iah = percent((await pageRows(FN, DATE))[2].words);
    const { title, said } = await entry(FN, DATE);
    expect(title).toBe(
      `UA2205 · Starlink ✅ ORF→IAD, not IAD→IAH, IAH→LAS ${iah} chance if flown · ${NEO[0]}`
    );
    expect(said).toContain(`Chance of Starlink: about ${iah} on IAH → LAS.`);
  });
});
