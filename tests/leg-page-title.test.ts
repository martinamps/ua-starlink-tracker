/**
 * The title of a flight page opened for one leg (?origin=&destination=), and
 * all that is named after it: the link preview, the structured data and the
 * share picture. UA837 is San Francisco to Tokyo, then Tokyo to Kaohsiung.
 * Opened for the first, its page was titled "UA837 (NRT → KHH)", since the
 * route cache follows the Starlink planes and held the second flight alone.
 *
 * A page opened for no leg keeps the title it had, to the byte.
 *
 * Made-up numbers on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { flightSharePicture } from "../src/api/share-picture";
import type { FlightFacts } from "../src/components/check-flight/types";
import { monthDay, shortDate } from "../src/components/ui/format";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { DAY_SEC, isoDateDaysAgo } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, bodyOf, makeFreshDb, readableText, sectionOf } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const NOW_MS = Date.now();
const now = Math.floor(NOW_MS / 1000);
const today = Math.floor(now / DAY_SEC) * DAY_SEC;
const FAR = isoDateDaysAgo(-20, now);
const ON = "N111UA";
const OFF = "N222UA";

type Pair = [from: string, to: string];

let db: Database;
let app: ReturnType<typeof createApp>;

const ISLANDS: Pair[] = [
  ["TKK", "GUM"],
  ["PNI", "TKK"],
  ["KSA", "PNI"],
  ["MAJ", "KWA"],
  ["KWA", "KSA"],
  ["HNL", "MAJ"],
];

const BEHIND = [
  { fn: "UA734", cached: 1, read: 3, held: [1, 2, 3, 4, 5, 6], seen: null },
  { fn: "UA735", cached: 2, read: 0, held: [1, 2, 3, 4, 5, 6], seen: null },
  { fn: "UA736", cached: 6, read: 0, held: [1, 2, 3, 4, 5, 6], seen: "Seen 6 times" },
  { fn: "UA737", cached: 7, read: 3, held: [1, 2, 3, 4, 5, 6], seen: "Seen 7 times" },
  { fn: "UA738", cached: 8, read: 0, held: [5, 6], seen: "Seen 8 times" },
];

const departed = (hourZ: number, ago: number) => today - ago * DAY_SEC + hourZ * 3600;

/** Departed at `hourZ` on each of the days `ago`, on `tail`. */
function fly(fn: string, [from, to]: Pair, hourZ: number, ago: number[], tail = OFF, by = "UA") {
  for (const d of ago) {
    const dep = departed(hourZ, d);
    db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
    ).run(
      by,
      fn,
      departureLocalDate(from, dep),
      from,
      to,
      tail,
      dep,
      dep + 5 * 3600,
      dep - DAY_SEC,
      dep
    );
  }
}

/** On the route cache; last seen `daysAgo`. */
function route(fn: string, [from, to]: Pair, daysAgo = 0, times = 20) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 18000, ?, ?, ?)`
  ).run(fn, from, to, now - 90 * DAY_SEC, now - 3600 - daysAgo * DAY_SEC, times);
}

/** Seen by radio alone, on the ground at both airports. */
function sighted(fn: string, [from, to]: Pair, hourZ: number, ago: number[]) {
  for (const d of ago) {
    const off = departed(hourZ, d);
    db.query(
      `INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(fn, OFF, off, off + 4 * 3600, from, to, off + 4 * 3600);
  }
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

beforeAll(() => {
  setSystemTime(new Date(NOW_MS));
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  addPlane(db, ON, "Starlink", { aircraft: "Boeing 737 MAX 8" });
  addFleet(db, ON, "confirmed", {
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY_SEC,
    aircraftType: "Boeing 737 MAX 8",
  });
  addFleet(db, OFF, "negative", { aircraftType: "Boeing 777-222" });

  // UA720: UA837's case, the first of two flights missing from the cache.
  // UA5720: the same on a regional number, logged by the operator's spelling.
  for (const [fn, logged] of [
    ["UA720", "UA720"],
    ["UA5720", "SKW5720"],
  ]) {
    fly(logged, ["SFO", "NRT"], 18, range(1, 6));
    fly(logged, ["NRT", "KHH"], 1, range(1, 6), ON);
    route(fn, ["NRT", "KHH"]);
  }
  // Another number on the first flight's route.
  fly("UA721", ["SFO", "NRT"], 20, range(1, 6));
  route("UA721", ["SFO", "NRT"]);
  // UA722: moved from one route to another five days ago; both are cached.
  fly("UA722", ["SAN", "SFO"], 15, [6, 7]);
  fly("UA722", ["LAX", "LIH"], 18, range(1, 4), ON);
  route("UA722", ["SAN", "SFO"], 5);
  route("UA722", ["LAX", "LIH"]);
  // UA723: two flights out of one airport.
  fly("UA723", ["ORD", "DEN"], 14, range(1, 6), ON);
  fly("UA723", ["DEN", "ORD"], 18, range(1, 6), ON);
  fly("UA723", ["ORD", "IAD"], 22, range(1, 6));
  for (const leg of [
    ["ORD", "DEN"],
    ["DEN", "ORD"],
  ] as Pair[])
    route("UA723", leg);
  // UA724: one flight, a second planned for tomorrow and not flown yet.
  fly("UA724", ["SFO", "ORD"], 14, range(1, 6), ON);
  route("UA724", ["SFO", "ORD"]);
  const tomorrow = now + DAY_SEC;
  updateFlights(db, ON, [
    {
      flight_number: "UA724",
      departure_airport: "ORD",
      arrival_airport: "BOS",
      departure_time: tomorrow,
      arrival_time: tomorrow + 2 * 3600,
    },
  ]);
  // UA725: a second flight that only the radio sightings hold.
  fly("UA725", ["EWR", "ORD"], 17, range(1, 6), ON);
  route("UA725", ["EWR", "ORD"]);
  sighted("UA725", ["ORD", "SRQ"], 23, range(1, 6));
  // UA726: one flight, and a one-off beside it. UA728: the same, both cached.
  for (const fn of ["UA726", "UA728"]) {
    fly(fn, ["ORD", "EYW"], 14, [1, 2, 3, 5, 6], ON);
    fly(fn, ["ORD", "MIA"], 14, [4]);
    route(fn, ["ORD", "EYW"]);
  }
  route("UA728", ["ORD", "MIA"], 4);
  // UA727: every plane logged for its first flight was taken off it again.
  fly("UA727", ["SFO", "NRT"], 18, [2, 3, 4]);
  db.run(
    "UPDATE flight_assignment_log SET withdrawn_at = first_seen WHERE flight_number = 'UA727'"
  );
  fly("UA727", ["NRT", "KHH"], 1, range(1, 6), ON);
  route("UA727", ["NRT", "KHH"]);

  // UA729: UA154's case, six flights in a row, all cached; the page reads four.
  // Its last leaves in the evening and lands the next day by either clock.
  ISLANDS.forEach((leg, i) => {
    fly("UA729", leg, i === 5 ? 5 : 15 + i, range(1, 6), i % 2 ? ON : OFF);
    route("UA729", leg, 1, 60 - i);
  });
  db.query(
    "UPDATE flight_routes SET last_seen_at = ? WHERE flight_number = 'UA729' AND origin = 'HNL'"
  ).run(departed(11, 1));
  // UA730: the evening flight out of San Francisco, dated a day on by UTC.
  fly("UA730", ["SFO", "NRT"], 4, range(1, 6));
  fly("UA730", ["NRT", "KHH"], 18, range(1, 6), ON);
  route("UA730", ["NRT", "KHH"]);

  // UA732: the same six, flown days ago, and read on a schedule at 13:00 UTC
  // yesterday, when Majuro already had today.
  ISLANDS.forEach((leg, i) => {
    fly("UA732", leg, 15 + i, range(4, 6), ON);
    route("UA732", leg, 1, 60 - i);
  });
  db.query("UPDATE flight_routes SET last_seen_at = ? WHERE flight_number = 'UA732'").run(
    departed(13, 1)
  );

  // UA733: UA820's case, cached once in the summer on a Starlink plane and
  // flown on others since, but for the one flight that the cache has too.
  fly("UA733", ["LAX", "HKG"], 5, range(1, 5));
  route("UA733", ["LAX", "HKG"], 140, 1);
  route("UA733", ["HKG", "LAX"], 140, 1);
  // UA548's case, one state after the other: `cached` schedule reads, the last
  // `read` days ago, beside the departures held of the days `held`.
  for (const { fn, cached, read, held } of BEHIND) {
    fly(fn, ["FLL", "EWR"], 14, range(1, 6), ON);
    route(fn, ["FLL", "EWR"]);
    fly(fn, ["EWR", "SFO"], 19, held);
    route(fn, ["EWR", "SFO"], read, cached);
  }

  addPlane(db, "N620QX", "Starlink", { airline: "AS", aircraft: "E175" });
  addFleet(db, "N620QX", "confirmed", { airline: "AS", aircraftType: "E175" });
  fly("AS2730", ["SEA", "BOI"], 14, range(1, 6), "N620QX", "AS");
  fly("AS2730", ["BOI", "GEG"], 20, range(1, 6), "N620QX", "AS");
  route("AS2730", ["BOI", "GEG"]);
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

async function named(path: string, host = UA) {
  const { status, text } = await bodyOf(app, `/check-flight/${path}`, host);
  expect(status, path).toBe(200);
  const html = text.replace(/<!-- -->/g, "");
  const meta = (name: string) =>
    html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`))?.[1] ?? "";
  const title = html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
  expect(meta("og:title"), path).toBe(title);
  return {
    html,
    title,
    leg: title.match(/ \(([^)]*)\)/)?.[1] ?? null,
    ogDescription: meta("og:description"),
    canonical: html.match(/<link rel="canonical" href="([^"]+)"/)?.[1],
    flights: [
      ...html.matchAll(
        /"@type":"Flight".*?"iataCode":"(\w{3})"\},"arrivalAirport":\{"@type":"Airport","iataCode":"(\w{3})"/g
      ),
    ].map(([, from, to]) => `${from} → ${to}`),
  };
}

const listed = (html: string, fn: string) =>
  [
    ...sectionOf(readableText(html), `Routes ${fn} flies`).matchAll(
      /<li .*?([A-Z]{3}) → ([A-Z]{3})(.*?)<\/li>/gs
    ),
  ].map(([, from, to, rest]) => ({
    leg: `${from} → ${to}`,
    seen: rest.match(/Seen \d+ times?/)?.[0] ?? null,
  }));

/** The row of one route in that list, as read. */
const rowOf = (html: string, fn: string, [from, to]: Pair) =>
  sectionOf(readableText(html), `Routes ${fn} flies`)
    .split("<li")
    .find((li) => li.includes(`${from} → ${to}`)) ?? "";

const SFO_NRT = "?origin=SFO&destination=NRT";

describe("a page opened for one flight is named after it", () => {
  for (const fn of ["UA720", "UA5720"]) {
    test(`${fn}: the flight the route cache lacks`, async () => {
      const page = await named(`${fn}${SFO_NRT}`);
      expect(page.title).toBe(`Does ${fn} (SFO → NRT) Have Starlink Wi-Fi?`);
      expect(page.ogDescription).toContain(`${fn} (SFO → NRT)`);
      expect(page.flights).toEqual(["SFO → NRT"]);
      expect(page.canonical).toBe(`https://${UA}/check-flight/${fn}`);
      const dated = await named(`${fn}/${FAR}${SFO_NRT}`);
      expect(dated.leg).toBe("SFO → NRT");
      expect(dated.flights).toEqual(["SFO → NRT"]);
      expect((await named(`${fn}?origin=NRT&destination=KHH`)).leg).toBe("NRT → KHH");
    });
  }

  test("its other flights are those of that route", async () => {
    const { html } = await named(`UA720${SFO_NRT}`);
    expect(sectionOf(html, "Other SFO → NRT flights")).toContain("/check-flight/UA721");
    expect(html).not.toContain("Other NRT → KHH flights");
  });

  test("its share picture says that route", () => {
    const facts = {
      flightNumber: "UA720",
      routes: [{ departure_airport: "NRT", arrival_airport: "KHH" }],
      prediction: { probability: 0.5, n_observations: 20, confidence: "high", method: "" },
      aircraftTypes: [],
      typeRule: null,
    } as unknown as FlightFacts;
    const context = (askedLeg?: FlightFacts["askedLeg"]) =>
      flightSharePicture(SITES.united, { ...facts, askedLeg }, undefined).answer.context;
    expect(context()).toBe("NRT to KHH");
    expect(context({ origin: "SFO", destination: "NRT" })).toBe("SFO to NRT");
    expect(context(null)).toBeNull();
  });

  test("a flight planned and not flown yet, and one only the radio sightings hold", async () => {
    expect((await named("UA724?origin=ORD&destination=BOS")).leg).toBe("ORD → BOS");
    expect((await named("UA725?origin=ORD&destination=SRQ")).leg).toBe("ORD → SRQ");
    expect((await named(`UA725/${FAR}?origin=ORD&destination=SRQ`)).leg).toBe("ORD → SRQ");
  });

  test("a one-off still on record", async () => {
    expect((await named("UA726?origin=ORD&destination=MIA")).leg).toBe("ORD → MIA");
  });

  test("asked by one airport: the one flight it settles on, or that airport", async () => {
    expect((await named("UA720?origin=SFO")).leg).toBe("SFO → NRT");
    expect((await named("UA720?destination=KHH")).leg).toBe("NRT → KHH");
    const several = await named("UA723?origin=ORD");
    expect(several.title).toBe("Does UA723 (from ORD) Have Starlink Wi-Fi?");
    expect(several.flights).toEqual([]);
  });

  test("Alaska's page", async () => {
    const page = await named("AS2730?origin=SEA&destination=BOI", AS_HOST);
    expect(page.title).toBe("Does AS2730 (SEA → BOI) Have Starlink Wi-Fi?");
    expect(page.flights).toEqual(["SEA → BOI"]);
  });
});

describe("a flight the number isn't seen to fly is never claimed", () => {
  for (const [why, fn, q] of [
    ["never flown", "UA720", "?origin=LHR&destination=CDG"],
    ["never flown that way", "UA720", "?origin=NRT&destination=SFO"],
    ["an airport it never leaves", "UA720", "?origin=LHR"],
    ["left for another route", "UA722", "?origin=SAN&destination=SFO"],
  ]) {
    test(why, async () => {
      const page = await named(`${fn}${q}`);
      expect(page.title).toBe(`Does ${fn} Have Starlink Wi-Fi?`);
      expect(page.flights).toEqual([]);
      expect(page.canonical).toBe(`https://${UA}/check-flight/${fn}`);
      const dated = await named(`${fn}/${FAR}${q}`);
      expect(dated.title).toMatch(new RegExp(`^Does ${fn} on [^()]+ Have Starlink Wi-Fi\\?$`));
      expect(dated.flights).toEqual([]);
    });
  }

  test("the route it moved to is named", async () => {
    expect((await named("UA722?origin=LAX&destination=LIH")).leg).toBe("LAX → LIH");
  });
});

test("a page opened for no flight is named by the number's first cached route", async () => {
  for (const [fn, leg] of [
    ["UA720", "NRT → KHH"],
    ["UA5720", "NRT → KHH"],
    ["UA725", "EWR → ORD"],
  ]) {
    const page = await named(fn);
    expect(page.title).toBe(`Does ${fn} (${leg}) Have Starlink Wi-Fi?`);
    expect(page.flights).toEqual([leg]);
    expect((await named(`${fn}/${FAR}`)).title).not.toContain("(");
  }
});

describe("the list of routes holds every flight the number covers now", () => {
  test("the one the cache lacks follows the cached one, and leads its own page", async () => {
    const first = { leg: "SFO → NRT", seen: null };
    const second = { leg: "NRT → KHH", seen: "Seen 20 times" };
    for (const path of ["UA720", `UA720/${FAR}`, "UA720?origin=NRT&destination=KHH"])
      expect(listed((await named(path)).html, "UA720"), path).toEqual([second, first]);
    expect(listed((await named(`UA720${SFO_NRT}`)).html, "UA720")).toEqual([first, second]);
  });

  test("one past the four the page reads keeps the count and duration it is stored with", async () => {
    const all = ISLANDS.map(([from, to], i) => ({
      leg: `${from} → ${to}`,
      seen: `Seen ${60 - i} times`,
    }));
    const { html } = await named("UA729");
    const rows = listed(html, "UA729");
    expect(rows.slice(0, 4)).toEqual(all.slice(0, 4));
    expect(rows.slice(4).sort((a, b) => b.leg.localeCompare(a.leg))).toEqual(all.slice(4));
    for (const leg of ISLANDS) expect(rowOf(html, "UA729", leg), leg.join()).toContain("· 5h");
    const asked = await named("UA729?origin=HNL&destination=MAJ");
    expect(listed(asked.html, "UA729")[0]).toEqual(all[5]);
  });

  test("one it adds was last seen on the day its newest departure is listed under", async () => {
    // Never cached, and cached with the hour that flight landed.
    for (const [fn, leg, hourZ] of [
      ["UA730", ["SFO", "NRT"], 4],
      ["UA729", ["HNL", "MAJ"], 5],
    ] as [string, Pair, number][]) {
      const { html } = await named(`${fn}?origin=${leg[0]}&destination=${leg[1]}`);
      const newest = departed(hourZ, 1);
      const day = departureLocalDate(leg[0], newest);
      expect(day, fn).not.toBe(new Date(newest * 1000).toISOString().slice(0, 10));
      const latest = readableText(sectionOf(html, `Latest ${fn} flights`));
      expect(latest.match(/<li.*?\w{3}, (\w{3} \d+)/s)?.[1], fn).toBe(monthDay(day));
      expect(rowOf(html, fn, leg), fn).toMatch(new RegExp(`last seen ${shortDate(day)}`, "i"));
    }
  });

  test("one it adds whose schedule was read since has the day of its neighbours", async () => {
    const { html } = await named("UA732");
    const day = shortDate(departed(13, 1));
    for (const leg of ISLANDS)
      expect(rowOf(html, "UA732", leg), leg.join()).toContain(`last seen ${day}`);
  });

  test("a flight the cache has lost sight of has the day of the newest departure, and no count", async () => {
    const { html } = await named("UA733");
    const day = departureLocalDate("LAX", departed(5, 1));
    expect(rowOf(html, "UA733", ["LAX", "HKG"])).toContain(`Last seen ${shortDate(day)}`);
    expect(rowOf(html, "UA733", ["LAX", "HKG"])).not.toContain("Seen 1 time");
    // Not flown since: as it is stored.
    expect(rowOf(html, "UA733", ["HKG", "LAX"])).toContain("Seen 1 time ");
  });

  test("a count is the stored one, or none while it is below the departures we hold", async () => {
    for (const { fn, seen } of BEHIND) {
      const { html } = await named(fn);
      expect(listed(html, fn), fn).toEqual([
        { leg: "FLL → EWR", seen: "Seen 20 times" },
        { leg: "EWR → SFO", seen },
      ]);
      expect(rowOf(html, fn, ["EWR", "SFO"]), fn).toMatch(
        seen ? `${seen} · last seen ` : "Last seen "
      );
    }
  });

  test("a flight we hold no departure of is listed without a count", async () => {
    expect(listed((await named("UA727")).html, "UA727")).toEqual([
      { leg: "NRT → KHH", seen: "Seen 20 times" },
      { leg: "SFO → NRT", seen: null },
    ]);
  });

  test("a one-off is not", async () => {
    expect(listed((await named("UA726")).html, "UA726").map((r) => r.leg)).toEqual(["ORD → EYW"]);
  });
});

test("one regular flight and a one-off: the count is the regular one's, by name", async () => {
  const list = sectionOf(readableText((await named("UA728")).html), "Latest UA728 flights");
  expect(list).toContain(
    "5 of the last 5 UA728 ORD → EYW departures we saw were on a plane that has Starlink now."
  );
  // The one-off keeps its row, with its route.
  expect(list).toContain("ORD → MIA");
  expect(list).not.toContain("last 6");
});
