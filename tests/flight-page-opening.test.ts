/**
 * The undated flight page's opening sentence, the one an assistant fetches
 * the page for and quotes alone. Where the page's answer is the number's own
 * odds, the sentence names the airline, the flight and the day the odds were
 * given, and keeps the one figure the rest of the page quotes. An assigned
 * departure's lead, and the odds under it, read as before.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { storedNoOn } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import type { FlightFacts } from "../src/components/check-flight/types";
import { undatedOpening, usualAnswer } from "../src/components/check-flight/usual";
import { flightShare, longDate } from "../src/components/ui/format";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { predictFlight, predictLeg } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addFlight, addPlane, legRows, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);
const dayStart = Math.floor(now / DAY_SEC) * DAY_SEC;
const at = (offsetDays: number, hourZ = 14) => dayStart + offsetDays * DAY_SEC + hourZ * 3600;

let db: Database;
let app: ReturnType<typeof createApp>;

function log(fn: string, tail: string, dep: number, [from, to] = ["SFO", "ORD"]) {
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
    tail,
    dep,
    dep + 4 * 3600,
    dep - DAY_SEC,
    dep - 3600
  );
}

/**
 * What look-ups named for tomorrow's SFO-DEN flight, each number's own: the
 * plane, the hours since, and whether a later look-up took it off. N222UA and
 * N444UA have no Starlink, N333UA has.
 */
const EARLIER_LOOKUPS: Record<string, [tail: string, hoursAgo: number, withdrawn?: true][]> = {
  UA720: [["N222UA", 2]],
  // Close to a day old, and past one.
  UA721: [["N222UA", 23.5]],
  UA726: [["N222UA", 24.5]],
  // Swapped since: the schedule holds N333UA (seeded below).
  UA722: [["N222UA", 2]],
  // Swapped since, as a newer look-up says.
  UA723: [
    ["N222UA", 5],
    ["N333UA", 1],
  ],
  UA724: [
    ["N222UA", 5],
    ["N444UA", 1],
  ],
  UA725: [["N222UA", 2, true]],
};

function addRoute(fn: string, [from, to] = ["SFO", "ORD"]) {
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 14400, ?, ?, 10)`
  ).run(fn, from, to, now - 90 * DAY_SEC, now - 3600);
}

const html = async (path: string) =>
  readableText(
    await (
      await app.dispatch(
        req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } })
      )
    ).text()
  );

/** UA700's whole-number odds as the page words them: predictFlight's figure,
 * what a page priced from no leg quotes. */
function predictFlightFigure(): string {
  const p = predictFlight(createReaderFactory(db)("UA"), "UA700").probability;
  return flightShare(p, "UA700").split(" Starlink odds")[0];
}

/** The page's first paragraph after its heading: the dek. */
function opening(page: string): string {
  const h1 = page.indexOf("<h1");
  const p = page.indexOf("<p", h1);
  const end = page.indexOf("</p>", p);
  return page
    .slice(page.indexOf(">", p) + 1, end)
    .replace(/<[^>]+>/g, "")
    .replace(/ /g, " ");
}

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  addPlane(db, "N111UA", "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, "N111UA", "confirmed", {
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY_SEC,
    aircraftType: "Airbus A321-271NX",
  });
  addFleet(db, "N222UA", "negative", { aircraftType: "Boeing 757-224" });
  addFleet(db, "N444UA", "negative", { aircraftType: "Boeing 757-224" });
  // One 757 has it, so that a leg on the others still opens with its odds.
  addPlane(db, "N555UA", "Starlink", { aircraft: "Boeing 757-224" });
  addFleet(db, "N555UA", "confirmed", { aircraftType: "Boeing 757-224" });
  addPlane(db, "N333UA", "Starlink", { aircraft: "Airbus A321-271NX" });
  addFleet(db, "N333UA", "confirmed", {
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY_SEC,
    aircraftType: "Airbus A321-271NX",
  });
  // UA600: ten flown days, no departure assigned ahead, so its odds open the page.
  for (let d = -10; d <= -1; d++) log("UA600", d >= -3 ? "N111UA" : "N222UA", at(d, 12));
  // UA650: the same days, and tomorrow's departure assigned, which leads.
  for (let d = -10; d <= -1; d++) log("UA650", d >= -3 ? "N111UA" : "N222UA", at(d, 17));
  addFlight(db, "N111UA", "UA650", "SFO", now + 20 * 3600, {
    arrivalAirport: "ORD",
    lastUpdated: now - 600,
  });
  // UA700: a through flight, SFO-DEN on the Starlink plane every day, then
  // DEN-ORD on the other one: the DEN-ORD page's odds are that leg's alone.
  for (let d = -10; d <= -1; d++) {
    log("UA700", "N111UA", at(d, 13), ["SFO", "DEN"]);
    log("UA700", "N222UA", at(d, 19), ["DEN", "ORD"]);
  }
  // United.com checks of the planes on UA700: what its whole-number odds
  // (predictFlight) are priced from, where no leg prices them.
  for (const [d, tail, on] of [
    [-6, "N222UA", 0],
    [-4, "N111UA", 1],
    [-2, "N222UA", 0],
    [-1, "N111UA", 1],
  ] as const) {
    db.query(
      `INSERT INTO starlink_verification_log
         (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, error,
          tail_confirmed, airline)
       VALUES (?, 'united', ?, ?, ?, 'UA700', NULL, 1, 'UA')`
    ).run(tail, at(d, 20), on, on ? "Starlink" : "Viasat");
  }
  // UA710: SFO-DEN ten days, DEN-ORD two: too few for that leg's own rate, so
  // it is priced from the share of the leg's types, still that leg's figure.
  for (let d = -10; d <= -1; d++) log("UA710", "N111UA", at(d, 14), ["SFO", "DEN"]);
  for (const d of [-2, -1]) log("UA710", "N222UA", at(d, 20), ["DEN", "ORD"]);
  for (const [fn, seen] of Object.entries(EARLIER_LOOKUPS)) {
    for (let d = -10; d <= -1; d++) {
      log(fn, d >= -6 ? "N111UA" : "N222UA", at(d, 13), ["SFO", "DEN"]);
      log(fn, "N111UA", at(d, 19), ["DEN", "ORD"]);
    }
    for (const [tail, hoursAgo, withdrawn] of seen) {
      log(fn, tail, at(1, 16), ["SFO", "DEN"]);
      db.query(
        `UPDATE flight_assignment_log SET first_seen = ?1, last_seen = ?1, withdrawn_at = ?2
          WHERE flight_number = ?3 AND tail_number = ?4 AND departure_time = ?5`
      ).run(now - hoursAgo * 3600, withdrawn ? now - 600 : null, fn, tail, at(1, 16));
    }
    // The schedule holds the number's other flight that day, on a Starlink plane.
    addFlight(db, "N111UA", fn, "DEN", at(1, 20), {
      arrivalAirport: "ORD",
      lastUpdated: now - 600,
    });
    addRoute(fn, ["SFO", "DEN"]);
    addRoute(fn, ["DEN", "ORD"]);
  }
  addFlight(db, "N333UA", "UA722", "SFO", at(1, 16), {
    arrivalAirport: "DEN",
    lastUpdated: now - 600,
  });
  addRoute("UA600");
  addRoute("UA650");
  addRoute("UA700", ["SFO", "DEN"]);
  addRoute("UA700", ["DEN", "ORD"]);
  addRoute("UA710", ["SFO", "DEN"]);
  addRoute("UA710", ["DEN", "ORD"]);
  app = createApp(db);
});

describe("an undated page that opens on the number's odds", () => {
  test("says whose odds they are and on what day, in one sentence", async () => {
    const lead = opening(await html("/check-flight/UA600"));
    const day = longDate(now);
    expect(lead).toMatch(
      /^As of [A-Z][a-z]+ \d{1,2}, \d{4}, United Airlines flight UA600 has (about \d{1,3}%|over 99%|under 1%) Starlink odds, weighted to recent UA600 flights\. /
    );
    expect(lead.startsWith(`As of ${day}, `)).toBe(true);
    // Then when a firm answer comes, as before.
    expect(lead).toContain("once the aircraft is assigned.");
  });

  test("quotes the same figure as the rest of the page", async () => {
    const page = await html("/check-flight/UA600");
    const figures = [
      ...page.matchAll(
        /((?:about \d{1,3}|over 99|under 1)%) Starlink odds, weighted to recent UA600/gi
      ),
    ].map((m) => m[1].toLowerCase());
    expect(figures.length).toBeGreaterThan(0);
    expect(new Set(figures).size).toBe(1);
  });
});

describe("an undated page asked about one leg", () => {
  const ODDS = /has ((?:about \d{1,3}|over 99|under 1)%|100%|0%) Starlink odds/;

  test("names the leg its odds are priced for", async () => {
    const lead = opening(await html("/check-flight/UA700?origin=DEN&destination=ORD"));
    expect(lead).toMatch(
      /^As of [A-Z][a-z]+ \d{1,2}, \d{4}, United Airlines flight UA700 from DEN to ORD has /
    );
    expect(lead).toMatch(ODDS);
  });

  test("a leg too thin for its own rate, priced from its types, is named too", () => {
    expect(predictLeg(createReaderFactory(db)("UA"), "UA710", "DEN", "ORD", now)?.basis).toBe(
      "leg_type_share"
    );
  });

  test("a leg priced from its types names the leg", async () => {
    const lead = opening(await html("/check-flight/UA710?origin=DEN&destination=ORD"));
    expect(lead).toMatch(/United Airlines flight UA710 from DEN to ORD has /);
  });

  // One end on one leg the number flies is that leg: the opening names it and
  // reads the pair's figure, as the pair's own page does.
  for (const [what, query, pair] of [
    ["only a destination", "?destination=ORD", "DEN to ORD"],
    ["only the second leg's origin", "?origin=DEN", "DEN to ORD"],
    ["only an origin", "?origin=SFO", "SFO to DEN"],
  ] as const) {
    test(`${what} names the one leg it is on, with that leg's figure`, async () => {
      const [o, , d] = pair.split(" ");
      const lead = opening(await html(`/check-flight/UA700${query}`));
      const pairLead = opening(await html(`/check-flight/UA700?origin=${o}&destination=${d}`));
      expect(lead).toMatch(
        new RegExp(
          `^As of [A-Z][a-z]+ \\d{1,2}, \\d{4}, United Airlines flight UA700 from ${pair} has `
        )
      );
      expect(lead.match(ODDS)?.[1]).toBe(pairLead.match(ODDS)?.[1]);
    });
  }

  test("one end of a number's only leg reads the bare page's figure", async () => {
    const whole = opening(await html("/check-flight/UA600"));
    for (const query of ["?origin=SFO", "?destination=ORD"]) {
      const lead = opening(await html(`/check-flight/UA600${query}`));
      expect(lead, query).toMatch(/United Airlines flight UA600 from SFO to ORD has /);
      expect(lead.match(ODDS)?.[1], query).toBe(whole.match(ODDS)?.[1]);
    }
  });

  // An end the number flies no leg from or to narrows nothing: the opening
  // names no leg, over the figure for all of them.
  for (const query of ["?origin=LAX", "?destination=LAX"]) {
    test(`an end on none of its legs (${query}) keeps the whole number's figure`, async () => {
      const lead = opening(await html(`/check-flight/UA700${query}`));
      expect(lead).toMatch(/^As of [A-Z][a-z]+ \d{1,2}, \d{4}, United Airlines flight UA700 has /);
      // The bare page keeps it in its search description alone.
      const bare = await html("/check-flight/UA700");
      const described = bare.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "";
      expect(lead.match(ODDS)?.[1]).toBe(described.match(ODDS)?.[1] ?? "none");
    });
  }

  // Both ends on a pair the number doesn't fly: priced from the whole
  // number's history, as the planner prices a route-cache pair never logged.
  test("a pair the number doesn't fly names no leg over the whole number's odds", async () => {
    const lead = opening(await html("/check-flight/UA700?origin=LAX&destination=JFK"));
    expect(lead).toMatch(/^As of [A-Z][a-z]+ \d{1,2}, \d{4}, United Airlines flight UA700 has /);
    expect(lead).not.toMatch(/ (from|to) [A-Z]{3} has /);
    expect(lead.match(ODDS)?.[1]).toBe(predictFlightFigure());
  });

  test("the same number unscoped names both legs, each with its own figure", async () => {
    const whole = await html("/check-flight/UA700");
    const leg = opening(await html("/check-flight/UA700?origin=DEN&destination=ORD"));
    expect(whole).toContain("UA700 covers two flights.");
    expect(leg.match(ODDS)?.[1]).not.toBe(predictFlightFigure());
    expect(legRows(whole)[1].toLowerCase()).toEndWith(` ${leg.match(ODDS)?.[1]} chance`);
    expect(whole).toMatch(/The chances weigh recent UA700 flights, as of [A-Z][a-z]+ \d{1,2}, /);
  });
});

describe("an undated page that opens on an assigned departure", () => {
  test("keeps the departure's dated lead, and the other dates' odds undated", async () => {
    const page = await html("/check-flight/UA650");
    const lead = opening(page);
    expect(lead).toMatch(/^Yes: as of /);
    expect(lead).not.toContain("Starlink odds");
    expect(page).toMatch(/On other dates: (about \d{1,3}%|over 99%|under 1%) Starlink odds/);
  });
});

describe("a page opened for one flight of a number whose other one is on a Starlink plane", () => {
  const day = departureLocalDate("SFO", at(1, 16));
  const lead = async (fn: string) =>
    opening(await html(`/check-flight/${fn}?origin=SFO&destination=DEN`));

  test("opens with the plane an earlier look-up named, as the route page and the dated page do", async () => {
    const board = buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(db)("UA"), "SFO", "DEN");
    const row = board.flights.find((f) => f.flight_number === "UA720");
    expect(row?.assignment).toMatchObject({ date: day, tail_number: "N222UA", starlink: "none" });
    expect(await lead("UA720")).toContain("is assigned N222UA, ");
    expect(await lead("UA720")).not.toContain("Starlink odds");
    const dated = await html(`/check-flight/UA720/${day}?origin=SFO&destination=DEN`);
    expect(dated).toContain("N222UA");
    expect(dated).toContain("doesn't have Starlink");
  });

  test("a look-up close to a day old still names the plane, with the hour it was seen", async () => {
    const seen = new Date((now - 23.5 * 3600) * 1000);
    const day = seen.toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });
    const said = await lead("UA721");
    expect(said).toContain("is assigned N222UA, ");
    expect(said).toContain(`as of ${day}, ${seen.toISOString().slice(11, 16)} UTC`);
  });

  test("a look-up more than a day old names no plane", async () => {
    expect(await lead("UA726")).not.toContain("N222UA");
    expect(await lead("UA726")).toContain("Starlink odds");
  });

  test("a plane swapped since gives way to the schedule's", async () => {
    expect(await lead("UA722")).toContain("is assigned N333UA, ");
    expect(await lead("UA722")).not.toContain("N222UA");
  });

  test("a plane swapped since gives way to a newer look-up's, with Starlink or without", async () => {
    expect(await lead("UA723")).toContain("is assigned N333UA, ");
    expect(await lead("UA724")).toContain("is assigned N444UA, ");
    for (const fn of ["UA723", "UA724"]) expect(await lead(fn), fn).not.toContain("N222UA");
  });

  test("a plane that a later look-up took off the flight is not named", async () => {
    expect(await lead("UA725")).not.toContain("N222UA");
  });

  test("only the page for that flight reads it: the whole number opens on the schedule's", async () => {
    const no = (leg?: { origin: string; destination: string }) =>
      storedNoOn(AIRLINES.UA, createReaderFactory(db)("UA"), "UA720", day, now, leg);
    expect(no({ origin: "SFO", destination: "DEN" })?.segments.map((s) => s.tail_number)).toEqual([
      "N222UA",
    ]);
    expect(no({ origin: "DEN", destination: "ORD" })).toBeNull();
    expect(no()).toBeNull();
    const other = opening(await html("/check-flight/UA720?origin=DEN&destination=ORD"));
    expect(other).toContain("is assigned N111UA, ");
  });
});

describe("undatedOpening", () => {
  const base = {
    flightNumber: "UA1",
    airlineName: "United Airlines",
    observedStarlink: 0,
    observedTotal: 0,
  };

  test("dates only the number's own odds; other answers keep their sentence", () => {
    const odds = {
      ...base,
      prediction: { probability: 0.04, n_observations: 8 },
    } as unknown as FlightFacts;
    expect(undatedOpening(odds, now)).toBe(
      `As of ${longDate(now)}, United Airlines flight UA1 has ${usualAnswer(odds)
        .sentence.charAt(0)
        .toLowerCase()}${usualAnswer(odds).sentence.slice(1)}`
    );

    const scoped = { ...odds, oddsLeg: { origin: "DEN", destination: "ORD" } } as FlightFacts;
    expect(undatedOpening(scoped, now)).toStartWith(
      `As of ${longDate(now)}, United Airlines flight UA1 from DEN to ORD has `
    );

    const none = { ...base } as unknown as FlightFacts;
    expect(undatedOpening(none, now)).toBe(usualAnswer(none).sentence);
  });
});
