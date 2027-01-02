/**
 * A page asked by flight number alone gave one answer. Where the number flies
 * one leg on a type that mostly has Starlink and another on one that mostly
 * hasn't, or one leg's plane is known and the other's isn't, that answer is
 * wrong for somebody, so the page opens on each leg with its own. The titles,
 * the odds, the APIs and the assistant tools don't change.
 *
 * Every flight here is made up.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  foundLeg,
  renderFlightAnswer,
  routeNextLine,
} from "../src/client/flight-answer";
import { type LegOdds, usualLegOdds } from "../src/client/leg-odds";
import { LegAnswers, undatedLegs } from "../src/components/check-flight/leg-answers";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { legsFlownNow, predictLeg, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";
const NEO = ["N14501", "N14502", "N14503", "N14504"];
const TRIPLE = ["N204UA", "N206UA", "N209UA", "N210UA"];
const LIST = /<div data-legs[\s\S]*?<\/ul><\/div>/g;
/** Each leg's row, as a reader sees it, and where it leads. */
const rowsIn = (html: string) =>
  [...(html.match(LIST)?.[0] ?? "").matchAll(/<li[\s\S]*?<\/li>/g)].map(([li]) => {
    const text = li
      .replace(/<[^>]+>/g, " ")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">")
      .replace(/\s+/g, " ")
      .trim();
    return {
      leg: text.match(/[A-Z]{3} → [A-Z]{3}/)?.[0],
      text,
      odds: text.match(/(?:<1|>99|\d+)%|Unlikely/)?.[0],
      href: li.match(/href="([^"]+)"/)?.[1].replaceAll("&amp;", "&") ?? "",
    };
  });

describe("a number whose legs have odds far apart (synthetic)", () => {
  // Not the real day: a leg last flown in Christmas week keeps its place on the page.
  const now = Date.parse("2026-12-15T12:00:00Z") / 1000;
  const today = Math.floor(now / DAY_SEC) * DAY_SEC;
  const inDays = (n: number) => new Date((today + n * DAY_SEC) * 1000).toISOString().slice(0, 10);
  let db: Database;
  let app: ReturnType<typeof createApp>;

  /** One departure a day on each of `days` (days ago), on `tails` in turn. */
  const flown = (
    fn: string,
    from: string,
    to: string,
    hourZ: number,
    tails: string[],
    days = [1, 2, 3, 4, 5, 6]
  ) => {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 14400, ?, ?, 20)`
    ).run(fn, from, to, now - 30 * DAY_SEC, now - 3600);
    for (const d of days) {
      const dep = today - d * DAY_SEC + hourZ * 3600;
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
        tails[Math.abs(d) % 4],
        dep,
        dep + 14400,
        dep,
        dep
      );
    }
  };

  beforeAll(() => {
    setSystemTime(new Date(now * 1000));
    setAssignmentFetcher(async () => []);
    setRouteFetcher(async () => []);
    db = makeFreshDb();
    for (const t of NEO) {
      addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
      addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX", verifiedWifi: "Starlink" });
    }
    for (const t of TRIPLE)
      addFleet(db, t, "negative", { aircraftType: "Boeing 777-222", verifiedWifi: "Panasonic" });
    // One of each type the other way, so neither type reads 100% or 0%.
    addFleet(db, "N14505", "negative", {
      aircraftType: "Airbus A321-271NX",
      verifiedWifi: "Viasat",
    });
    addPlane(db, "N211UA", "Starlink", { aircraft: "Boeing 777-222" });
    addFleet(db, "N211UA", "confirmed", {
      aircraftType: "Boeing 777-222",
      verifiedWifi: "Starlink",
    });

    flown("UA2201", "SFO", "EWR", 20, TRIPLE);
    flown("UA2201", "ORD", "SFO", 12, NEO);
    // Both legs on the same type.
    flown("UA2202", "ORD", "SFO", 12, NEO);
    flown("UA2202", "SFO", "EWR", 20, NEO);
    // One leg.
    flown("UA2203", "SFO", "EWR", 20, TRIPLE);
    // A long-haul leg logged once, beside its number's daily short one.
    flown("UA2204", "NRT", "KHH", 9, NEO);
    flown("UA2204", "SFO", "NRT", 20, TRIPLE, [2]);
    // Three legs.
    flown("UA2205", "ORF", "IAD", 11, NEO);
    flown("UA2205", "IAD", "IAH", 15, TRIPLE);
    flown("UA2205", "IAH", "LAS", 21, NEO);
    // A diversion on one day, off the leg it flies every other day.
    flown("UA2206", "ORD", "SFO", 12, NEO, [1, 2, 3, 5, 6]);
    flown("UA2206", "ORD", "DEN", 12, TRIPLE, [4]);
    // Another route since three days ago.
    flown("UA2207", "ORD", "SFO", 12, NEO, [4, 5, 6]);
    flown("UA2207", "IAD", "LAX", 12, TRIPLE, [1, 2, 3]);
    // Days off the log's week: flown on one leg now.
    flown("UA2208", "ORD", "SFO", 12, NEO);
    flown("UA2208", "SFO", "EWR", 20, TRIPLE, [100, 101, 102]);
    // Replaced as UA2207's was, but down to fly tomorrow again.
    flown("UA2210", "ORD", "SFO", 12, NEO, [4, 5, 6]);
    flown("UA2210", "IAD", "LAX", 12, TRIPLE, [1, 2, 3, -1]);
    flown("UA2211", "ORD", "SFO", 12, NEO, [-1, 4, 5, 6]);
    flown("UA2211", "IAD", "LAX", 12, TRIPLE, [1, 2, 3]);
    // Tomorrow's plane is known.
    // The same legs under a number that partners fly too.
    flown("UA6401", "SFO", "EWR", 20, TRIPLE);
    flown("UA6401", "ORD", "SFO", 12, NEO);
    // Out and back, the later half on record first.
    flown("UA2212", "DEN", "ORD", 20, TRIPLE);
    flown("UA2212", "ORD", "DEN", 14, NEO, [1, 2, 3, 4, 5]);
    flown("UA2212", "ORD", "COS", 14, NEO, [6]);
    // Flown on to Newark each day until last week, then no further than San
    // Francisco. Only the sweep, still up at that hour, says that it stopped.
    flown("UA2213", "ORD", "SFO", 12, NEO);
    flown("UA2213", "SFO", "EWR", 20, TRIPLE, [8, 9, 10, 11, 12, 13]);
    for (let d = 1; d <= 14; d++) {
      const dep = today - d * DAY_SEC + 20 * 3600;
      const draw = db.query(
        `INSERT INTO adsb_flight_draws
           (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`
      );
      draw.run("UA2299", TRIPLE[0], dep, dep + 14000, "DEN", "EWR");
      if (d >= 8) draw.run("UA2213", TRIPLE[1], dep, dep + 14000, "SFO", "EWR");
    }
    flown("UA2209", "SFO", "EWR", 20, TRIPLE);
    flown("UA2209", "ORD", "SFO", 12, NEO);
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N14501', 'UA2209', 'ORD', 'SFO', ?, ?, ?, 'UA')`
    ).run(today + DAY_SEC + 18 * 3600, today + DAY_SEC + 22 * 3600, now);
    app = createApp(db);
  });
  afterAll(() => {
    setSystemTime();
    setAssignmentFetcher(null);
    setRouteFetcher(null);
    db.close();
  });

  const reader = () => createReaderFactory(db)("UA");
  const get = async (path: string, accept = "text/html", host = UA) => {
    const r = await app.dispatch(
      req(path, host, { headers: { Accept: accept, "x-forwarded-for": "127.0.0.1" } })
    );
    expect(r.status, path).toBe(200);
    return r.text();
  };
  const rowsOf = (page: string) => {
    expect((page.match(LIST) ?? []).length).toBeLessThanOrEqual(1);
    return rowsIn(page);
  };
  /** The one figure of a page, dated or not. */
  const figure = (page: string) =>
    page.match(/bout ((?:\d+|&lt;1|&gt;99)%)(?: chance UA| Starlink odds|\.| on recent)/)?.[1];

  test("the page lists each leg in travel order, with the figure of the leg's own page", async () => {
    for (const [fn, legs] of [
      ["UA2201", ["ORD → SFO", "SFO → EWR"]],
      ["UA2204", ["SFO → NRT", "NRT → KHH"]],
      ["UA2205", ["ORF → IAD", "IAD → IAH", "IAH → LAS"]],
    ] as const) {
      for (const date of ["", `/${inDays(2)}`, `/${inDays(6)}`, `/${inDays(30)}`]) {
        const path = `/check-flight/${fn}${date}`;
        const rows = rowsOf(await get(path));
        expect(
          rows.map((r) => r.leg),
          path
        ).toEqual([...legs]);
        for (const row of rows) {
          expect(row.href).toStartWith(`${path}?origin=`);
          const own = await get(row.href);
          expect(row.odds, row.href).toBe(figure(own));
          expect(rowsOf(own), row.href).toEqual([]);
        }
      }
    }
    const bare = await get("/check-flight/UA2204");
    expect(rowsOf(bare)[0].text).toStartWith("San Francisco → Tokyo SFO → NRT About ");
    expect(bare.replace(/<[^>]+>/g, "")).toContain("UA2204 covers two flights. Starlink on each:");
  });

  test("they stand first, where one answer for the number stood", async () => {
    const dated = await get(`/check-flight/UA2201/${inDays(6)}`);
    const card = dated.split('id="flight-answer"')[1].split("</section>")[0];
    expect(card).toMatch(/^[^>]*><div [^>]*data-tone="[a-z]+"><div data-legs/);
    expect(card).not.toMatch(/chance UA2201|role="meter"/);
    const bare = await get("/check-flight/UA2201");
    expect(
      bare
        .split("</h1>")[1]
        .replace(/<[^>]+>/g, "")
        .trim()
    ).toStartWith("UA2201 covers two");
  });

  test("the number's one figure, true of neither, is on the page no more", async () => {
    const r = reader();
    const neo = predictLeg(r, "UA2201", "ORD", "SFO")?.probability ?? 0;
    const triple = predictLeg(r, "UA2201", "SFO", "EWR")?.probability ?? 1;
    const bare = predictLegOrFlight(r, "UA2201").probability;
    expect(bare).toBeLessThan(neo);
    expect(bare).toBeGreaterThan(triple);
    const share = `${Math.round(bare * 100)}%`;
    const opening = (html: string) =>
      html
        .split("</h1>")[1]
        .split("<form")[0]
        .replace(/<[^>]+>/g, "");
    const undated = opening(await get("/check-flight/UA2201"));
    expect(undated).not.toContain(share);
    expect(undated).toMatch(/The chances weigh recent UA2201 flights, as of \w+ \d+, \d{4}\./);
    expect(opening(await get(`/check-flight/UA2201/${inDays(1)}`))).not.toContain(share);
  });

  test("a leg on a type often swapped is planned, and one beside it a yes, as on their pages", async () => {
    // What each page says of the plane it names; both are down to fly tomorrow.
    const flights = [
      ["N1OFT", "737 MAX 8", "SFO", "NRT"],
      ["N1NOW", "737-800", "NRT", "KHH"],
    ].map(([tail_number, aircraft_type, departure_airport, arrival_airport], i) => ({
      tail_number,
      aircraft_type: `Boeing ${aircraft_type}`,
      departure_airport,
      arrival_airport,
      departure_time: Date.parse("2026-12-26T17:00:00Z") / 1000 + i * 6 * 3600,
    }));
    const ctx = {
      flightNumber: "UA837",
      date: "2026-12-26",
      daysOut: 1,
      nowSec: Date.parse("2026-12-25T06:00:00Z") / 1000,
      aheadShares: "UA",
      zoneFor: () => "UTC",
      cities: { SFO: "San Francisco", NRT: "Tokyo", KHH: "Kaohsiung", TPE: "Taipei" },
    } as unknown as AnswerContext;
    const alone = flights.map(
      (f) =>
        renderFlightAnswer({ hasStarlink: true, confidence: "verified", flights: [f] }, ctx)
          .headline
    );
    expect(alone[0]).toContain("planned");
    expect(alone[1]).toStartWith("Yes");
    const legs = [
      ...flights.map((f) => ({
        origin: f.departure_airport,
        destination: f.arrival_airport,
        scheduled: true,
        departure_time: f.departure_time,
        tail_number: f.tail_number,
        hasStarlink: true,
      })),
      {
        origin: "KHH",
        destination: "TPE",
        scheduled: false,
        departure_time: null,
        tail_number: null,
        hasStarlink: null,
      },
    ] as CheckFlightBody["legs"];
    const { html } = renderFlightAnswer(
      { hasStarlink: true, confidence: "verified", flights, legs },
      ctx
    );
    const said = rowsIn(html).map((r) => r.text);
    expect(said[0]).toEndWith("Planned can change");
    expect(said[1]).toEndWith("Yes");
  });

  test("no list for one leg, for legs alike, or once an airport is asked", async () => {
    const date = inDays(6);
    for (const path of [
      "/check-flight/UA2202",
      `/check-flight/UA2202/${date}`,
      "/check-flight/UA2203",
      `/check-flight/UA2203/${date}`,
      `/check-flight/UA2201/${date}?origin=SFO&destination=EWR`,
      "/check-flight/UA2201?origin=ORD",
    ])
      expect(rowsOf(await get(path)), path).toEqual([]);
  });

  test("a leg flown once in another's place, replaced or long gone is not offered", async () => {
    const r = reader();
    const legs = (fn: string) => legsFlownNow(r, fn).map((l) => `${l.origin}-${l.destination}`);
    expect(legs("UA2206")).toEqual(["ORD-SFO"]);
    expect(legs("UA2207")).toEqual(["IAD-LAX"]);
    expect(legs("UA2210")).toEqual(["IAD-LAX"]);
    expect(legs("UA2211").sort()).toEqual(["IAD-LAX", "ORD-SFO"]);
    expect(legs("UA2208")).toEqual(["ORD-SFO"]);
    expect(legs("UA2213")).toEqual(["ORD-SFO"]);
    expect(legs("UA2204").sort()).toEqual(["NRT-KHH", "SFO-NRT"]);
    for (const fn of ["UA2206", "UA2207", "UA2208"])
      expect(rowsOf(await get(`/check-flight/${fn}/${inDays(6)}`)), fn).toEqual([]);
  });

  test("a number that partners share says whose planes the odds are for", async () => {
    for (const path of ["/check-flight/UA6401", `/check-flight/UA6401/${inDays(6)}`]) {
      const html = await get(path);
      expect(rowsOf(html), path).toHaveLength(2);
      const opening = html.slice(html.indexOf("</h1>"), html.indexOf("<form"));
      expect(opening, path).toMatch(/These odds are only for United[^ ]+s own planes\./);
    }
  });

  test("an out-and-back number is listed as it is flown", async () => {
    for (const path of ["/check-flight/UA2212", `/check-flight/UA2212/${inDays(6)}`])
      expect(
        rowsOf(await get(path)).map((r) => r.leg),
        path
      ).toEqual(["ORD → DEN", "DEN → ORD"]);
  });

  test("beside one leg's known plane the other keeps its own odds, dated or not", async () => {
    const path = `/check-flight/UA2209/${inDays(1)}`;
    const dated = await get(path);
    expect(dated).toContain("N14501");
    const [first, second] = rowsOf(dated);
    expect(first.text).toMatch(/^Chicago → San Francisco ORD → SFO · \d+:00 [AP]M C[SD]T Yes$/);
    expect(second.text).toMatch(
      /^San Francisco → Newark SFO → EWR · no schedule or plane yet About \d+% chance$/
    );
    expect(second.odds).toBe(figure(await get(second.href)));
    // Said once: not again as a leg "on some days", nor as the headline's.
    expect(dated).not.toMatch(/also flies|<h2[^>]*>UA2209 on/);
    expect(dated).toContain('"lookUpLegs":[{"origin":"SFO","destination":"EWR"}]');

    const undated = await get("/check-flight/UA2209");
    expect(undated).not.toMatch(/On other dates|Starlink odds, weighted to recent[^"]*<\//);
    const bare = rowsOf(undated);
    expect(bare.map((r) => r.leg)).toEqual(["ORD → SFO", "SFO → EWR"]);
    expect(bare[0].text).toMatch(/ : Yes(, as planned now)? .*Other dates : About \d+% chance$/);
    expect(bare[1].text).toMatch(
      /SFO → EWR .* : About \d+% chance Check .*Other dates : About \d+% chance$/
    );
    // Each day's line says what the page it leads to says.
    const row = undated.split('data-leg="SFO-EWR"')[1].split("</li>")[0];
    const lines = [...row.matchAll(/<strong[^>]*>([^<]*)<\/strong> <a href="([^"]+)"/g)];
    expect(lines.length).toBeGreaterThan(0);
    for (const [, word, href] of lines)
      expect(figure(await get(href.replaceAll("&amp;", "&"))), href).toBe(
        word.match(/bout (.*%)/)?.[1]
      );
  });

  test("a date that has passed gets no odds", async () => {
    expect(rowsOf(await get(`/check-flight/UA2201/${inDays(-3)}`))).toEqual([]);
  });

  test("the title and description for search don't mention the legs", async () => {
    for (const path of ["/check-flight/UA2201", `/check-flight/UA2201/${inDays(6)}`]) {
      const head = (await get(path)).split("</head>")[0];
      expect(head, path).not.toMatch(/covers two|both flights/);
    }
    // The preview keeps the headline that the card no longer prints.
    const known = await get(`/check-flight/UA2209/${inDays(1)}`);
    expect(known.split("</head>")[0]).toMatch(/UA2209 on \w+ \d+.* has Starlink on ORD → SFO/);
  });

  test("the APIs and the assistant tools answer as before", async () => {
    const date = inDays(6);
    const said = /legOdds|leg_odds|by leg/;
    for (const [path, host] of [
      ["/api/check-flight", UA],
      ["/api/predict-flight", UA],
      ["/api/check-any-flight", HUB],
    ])
      expect(
        await get(`${path}?flight_number=UA2201&date=${date}`, "application/json", host),
        path
      ).not.toMatch(said);
    for (const tool of ["check_flight", "predict_flight_starlink"]) {
      const answer = await mcpTool(app, UA, tool, { flight_number: "UA2201", date });
      expect(answer.text, tool).not.toMatch(said);
    }
  });
});

describe("tomorrow, with the planes' schedules read (synthetic)", () => {
  const NOW = Date.parse("2026-12-23T14:00:00Z") / 1000;
  const DATE = "2026-12-24";
  const at = (day: number, hour: number) =>
    Date.parse("2026-12-23T00:00:00Z") / 1000 + day * DAY_SEC + hour * 3600;
  const LEGS = [
    { from: "ORD", to: "SFO", hour: 16, tails: ["N111UA"] },
    { from: "SFO", to: "EWR", hour: 22, tails: ["N900UA"] },
    { from: "EWR", to: "DEN", hour: 28, tails: ["N111UA", "N900UA"] },
  ];
  // Far apart as a rule, and close once lowered for want of a planned plane.
  const A319 = "N900UA";
  const CLOSE = [
    { from: "ORD", to: "SFO", hour: 16, tails: ["N900UA", "N111UA"] },
    { from: "SFO", to: "EWR", hour: 22, tails: ["N902UA", "N902UA", ...Array(7).fill(A319)] },
  ];
  let db: Database;

  const log = (fn: string, from: string, to: string, dep: number, tail: string) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        fn,
        departureLocalDate(from, dep),
        from,
        to,
        tail,
        tail.startsWith("N90") ? 0 : 1,
        dep,
        dep + 7200,
        NOW - DAY_SEC,
        NOW - 3600
      );

  beforeAll(() => {
    setSystemTime(new Date(NOW * 1000));
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    for (const [t, type] of [
      ["N111UA", "Boeing 737-900"],
      ["N333UA", "Embraer E175LR"],
    ]) {
      addPlane(db, t, "Starlink", { aircraft: type });
      addFleet(db, t, "confirmed", { aircraftType: type });
    }
    addFleet(db, "N900UA", "negative", { aircraftType: "Airbus A319-131", verifiedWifi: "None" });
    // Of the Starlink plane's own type, so that a leg with both doesn't read "Unlikely".
    addFleet(db, "N902UA", "negative", { aircraftType: "Boeing 737-900", verifiedWifi: "None" });
    for (const [fn, legs] of Object.entries({ UA1003: LEGS, UA1004: CLOSE }))
      for (const { from, to } of legs)
        db.query(
          `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
         VALUES (?, ?, ?, 7200, ?, ?, 20)`
        ).run(fn, from, to, NOW - 30 * DAY_SEC, NOW - 3600);
    for (const [fn, legs] of Object.entries({ UA1003: LEGS, UA1004: CLOSE }))
      for (const { from, to, hour, tails } of legs)
        for (let d = -10; d <= -2; d++)
          log(fn, from, to, at(d, hour), tails[(d + 10) % tails.length]);
    // The Starlink planes' own schedules, read through tomorrow, without UA1003.
    for (let d = -8; d <= 2; d++)
      for (let n = 0; n < 144; n++) log(`UA${3000 + n}`, "GRB", "ORD", at(d, n / 6), "N333UA");
  });
  afterAll(() => {
    setAssignmentFetcher(null);
    setSystemTime();
    db.close();
  });

  const page = async (path: string) =>
    (await createApp(db).dispatch(req(path, UA, { headers: { Accept: "text/html" } }))).text();
  const listed = (html: string) =>
    rowsIn(html).map(({ leg = "", odds }) => {
      const [from, to] = leg.split(" → ");
      return { from, to, odds };
    });
  const sent = (html: string) =>
    JSON.parse(html.match(/id="check-flight-config"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "{}") as {
      legOdds?: LegOdds[];
    };
  const own = async (from: string, to: string) =>
    (await page(`/check-flight/UA1003/${DATE}?origin=${from}&destination=${to}`)).match(
      />(?:About )?((?:\d+|&lt;1|&gt;99)%(?= chance)|Unlikely(?= that))/
    )?.[1];

  test("odds lowered for want of a planned plane are lowered on the list too", async () => {
    const html = await page(`/check-flight/UA1003/${DATE}`);
    const rows = listed(html);
    expect(rows).toHaveLength(3);
    // A leg that only ever gets an A319 is on it as well.
    expect(rows.map((r) => r.odds)).toContain("Unlikely");
    for (const { from, to, odds } of rows) expect(odds, from).toBe(await own(from, to));
    // The page hands its re-check the usual figure, for a plane we can't place.
    const lowered = sent(html).legOdds?.filter((l) => l.usual !== undefined) ?? [];
    expect(lowered.length).toBeGreaterThan(0);
    for (const l of lowered) {
      const usual = predictLeg(
        createReaderFactory(db)("UA"),
        "UA1003",
        l.origin,
        l.destination
      )?.probability;
      expect(l.usual).toBeCloseTo(usual ?? -1, 6);
      expect(l.probability).toBeLessThan(usual ?? 0);
    }
  });

  test("legs that lowered odds bring close go unlisted, and to the re-check", async () => {
    const html = await page(`/check-flight/UA1004/${DATE}`);
    expect(listed(html)).toEqual([]);
    const { legOdds = [] } = sent(html);
    expect(legOdds).toHaveLength(2);
    expect(legOdds[0].probability).toBeLessThan(0.2);
    expect(legOdds[0].usual).toBeGreaterThan(0.2);
  });

  test("beside a yes, a no that may turn and a leg that gets A319s read as on their own pages", async () => {
    addFleet(db, "N901UA", "negative", { aircraftType: "Boeing 737-824", verifiedWifi: "Viasat" });
    const down = (fn: string, from: string, to: string, hour: number, tail: string) =>
      db
        .query(
          `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
        )
        .run(tail, fn, from, to, at(1, hour), at(1, hour + 2), NOW - 600);
    down("UA1006", "ORD", "SFO", 16, "N111UA");
    log("UA1006", "SFO", "EWR", at(1, 22), "N901UA");
    down("UA1008", "ORD", "SFO", 16, "N111UA");
    for (const fn of ["UA1006", "UA1008"])
      for (let d = -8; d <= -1; d++) {
        log(fn, "ORD", "SFO", at(d, 16), "N111UA");
        log(fn, "SFO", "EWR", at(d, 22), "N900UA");
      }
    const card = async (fn: string) => {
      const [, second] = rowsIn(await page(`/check-flight/${fn}/${DATE}`));
      expect(second.leg).toBe("SFO → EWR");
      const html = await page(second.href);
      return {
        row: second.text,
        own: html.match(/id="flight-answer"[\s\S]*?<h2[^>]*>(.*?)<\/h2>/)?.[1],
      };
    };
    const no = await card("UA1006");
    expect(no.own).toContain("planned so far");
    expect(no.row).toEndWith("Not so far can change");
    const none = await card("UA1008");
    expect(none.own).toStartWith("Unlikely that UA1008");
    expect(none.row).toEndWith("Unlikely");
  });

  test("a date that opens on a cancelled leg gets no list", async () => {
    const dep = at(1, 22);
    const flight = {
      flight_number: "UA1003",
      departure_airport: "SFO",
      arrival_airport: "EWR",
      departure_time: dep,
      arrival_time: dep + 7200,
      tail_number: null,
      aircraft_model: null,
      origin: "SFO",
      destination: "EWR",
      cancelled: true,
    };
    setAssignmentFetcher((async () => [flight]) as unknown as Parameters<
      typeof setAssignmentFetcher
    >[0]);
    const app = createApp(db);
    await app.dispatch(
      req(`/api/check-flight?flight_number=UA1003&date=${DATE}&origin=SFO&destination=EWR`, UA)
    );
    setAssignmentFetcher(async () => []);
    const html = await page(`/check-flight/UA1003/${DATE}`);
    expect(html).toContain("SFO → EWR on Dec 24 is listed as cancelled");
    expect(listed(html)).toEqual([]);
  });
});

const DAY = "2100-01-01";
const context = (more: Partial<AnswerContext> = {}) =>
  ({
    flightNumber: "UA837",
    date: DAY,
    daysOut: 1,
    nowSec: Date.parse("2099-12-31T12:00:00Z") / 1000,
    zoneFor: (code: string) =>
      ({ SFO: "America/Los_Angeles", NRT: "Asia/Tokyo", KHH: "Asia/Taipei" })[code],
    cities: { SFO: "San Francisco", NRT: "Tokyo", KHH: "Kaohsiung" },
    ...more,
  }) as unknown as AnswerContext;

describe("a forecast's card", () => {
  const legs: LegOdds[] = [
    { origin: "SFO", destination: "NRT", probability: 0.02, n_observations: 9, usual: 0.06 },
    { origin: "NRT", destination: "KHH", probability: 0.5, n_observations: 9 },
  ];
  const card = (figure: number, more: Partial<CheckFlightBody> = {}, legOdds = legs) =>
    renderFlightAnswer(
      {
        hasStarlink: null,
        confidence: "predicted",
        prediction: { probability: figure, n_observations: 18 },
        ...more,
      },
      context({ legOdds })
    ).html;

  test("a live lookup that names a plane we can't place brings a leg's usual odds back", () => {
    expect(usualLegOdds(legs).map((l) => l.probability)).toEqual([0.06, 0.5]);
    expect(rowsIn(card(0.3, {}, usualLegOdds(legs)))[0].text).toEndWith("About 6% chance");
  });

  test("opens on them where they, or one and its own figure, are far apart", () => {
    expect(card(0.3)).toContain("data-legs");
    const alike = legs.map((l) => ({ ...l, probability: 0.5 }));
    expect(card(0.5, {}, alike)).not.toContain("data-legs");
    expect(card(0.25, {}, alike)).toContain("data-legs");
    expect(card(0.3, {}, [])).not.toContain("data-legs");
  });

  test("gives a cancelled leg no odds, and one we can't price none", () => {
    const off = card(0.3, {
      cancelled_legs: [{ origin: "NRT", destination: "KHH", confirmed: true }],
    });
    expect(rowsIn(off).map((r) => r.text)).toEqual([
      "San Francisco → Tokyo SFO → NRT About 2% chance",
      "Tokyo → Kaohsiung NRT → KHH Cancelled",
    ]);
    const unpriced = [legs[0], { ...legs[1], probability: null }];
    expect(rowsIn(card(0.3, {}, unpriced))[1].text).toEndWith("NRT → KHH Not known");
  });

  test("the line to better flights on a leg's route goes by that leg's odds", () => {
    const flight = (p: number) => ({ p }) as never;
    const ctx = context({
      routePlannerEnabled: true,
      routeNext: [
        {
          origin: "NRT",
          destination: "KHH",
          date: DAY,
          lead: true,
          flights: [flight(0.4), flight(0.7)],
        },
      ],
    });
    expect(routeNextLine(ctx, { odds: 0.3 })).toContain("See 2 NRT → KHH flights with better");
    expect(routeNextLine({ ...ctx, legOdds: legs }, { odds: 0.3 })).toContain(
      "See the NRT → KHH flight with better"
    );
  });
});

describe("a yes or no for some of the date's legs", () => {
  const time = (iso: string) => Date.parse(iso) / 1000;
  const KHH = {
    origin: "NRT",
    destination: "KHH",
    scheduled: true,
    departure_time: time("2100-01-01T09:00:00Z"),
    tail_number: "N1YES",
    hasStarlink: true,
  };
  const TOKYO = {
    origin: "SFO",
    destination: "NRT",
    scheduled: false,
    departure_time: null,
    tail_number: null,
    hasStarlink: null,
    probability: 0.07,
    n_observations: 9,
  };
  const yes = (tokyo: object = TOKYO): CheckFlightBody => ({
    hasStarlink: true,
    confidence: "verified",
    flights: [
      {
        tail_number: "N1YES",
        aircraft_type: "Boeing 737 MAX 8",
        departure_airport: "NRT",
        arrival_airport: "KHH",
        departure_time: KHH.departure_time,
      },
    ],
    legs: [KHH, tokyo] as CheckFlightBody["legs"],
  });
  const texts = (body: CheckFlightBody, more?: Partial<AnswerContext>) =>
    rowsIn(renderFlightAnswer(body, context(more)).html).map((r) => r.text);

  test("opens on each in the order the number flies them, not by the clock", () => {
    // The evening flight from Tokyo leaves before that day's from San Francisco.
    const no = {
      ...TOKYO,
      scheduled: true,
      departure_time: time("2100-01-01T19:00:00Z"),
      tail_number: "N1NOT",
      hasStarlink: false,
    };
    expect(texts(yes(no))).toEqual([
      "San Francisco → Tokyo SFO → NRT · 11:00 AM PST No",
      "Tokyo → Kaohsiung NRT → KHH · 6:00 PM GMT+9 Yes",
    ]);
    expect(texts(yes())[0]).toBe(
      "San Francisco → Tokyo SFO → NRT · no schedule or plane yet About 7% chance"
    );
  });

  test("words a leg that left, one cancelled and one whose plane we can't answer for", () => {
    const row = (leg: object) => texts(yes({ ...TOKYO, ...leg }))[0].split("NRT ")[1];
    expect(row({ left: true })).toBe("Has left");
    expect(row({ cancelled: true })).toBe("Cancelled");
    expect(row({ possibly_cancelled: true })).toBe("May be cancelled");
    expect(row({ scheduled: true, tail_number: "N1NEW" })).toBe("Not checked");
    expect(row({ scheduled: true, probability: undefined })).toBe("· no plane yet Not known");
  });

  test("hours ahead, a no is worded by its own plane's type, or may change where none is known", () => {
    const row = (more: Partial<AnswerContext>) =>
      texts(
        yes({
          ...TOKYO,
          scheduled: true,
          departure_time: time("2100-01-01T19:00:00Z"),
          tail_number: "N1NOT",
          hasStarlink: false,
        }),
        { aheadShares: "UA", ...more }
      )[0].split("PST ")[1];
    expect(row({ planeTypes: { N1NOT: "Boeing 737-824" } })).toBe("Not so far can change");
    expect(row({ planeTypes: { N1NOT: "Boeing 777-222" } })).toBe("No");
    expect(row({})).toBe("No can change");
    expect(row({ nowSec: time("2100-01-01T12:00:00Z") })).toBe("No");
  });

  test("a leg whose date is over where it leaves is not waited for or looked up", () => {
    // Nine in the morning in San Francisco, where it is still the day asked.
    const nowSec = time("2100-01-01T17:00:00Z");
    const no: CheckFlightBody = {
      hasStarlink: false,
      message: "UA837 SFO → NRT is assigned to tail N1NOT, verified as Viasat WiFi.",
      legs: [
        { ...TOKYO, scheduled: true, tail_number: "N1NOT", hasStarlink: false },
        { ...KHH, tail_number: null, hasStarlink: null, probability: 0.5, n_observations: 9 },
      ] as CheckFlightBody["legs"],
    };
    expect(texts(no, { nowSec })[1]).toEndWith("no plane on record Not known");
    expect(renderFlightAnswer(no, context({ nowSec })).unknownLegs).toBeUndefined();
    expect(renderFlightAnswer(no, context()).unknownLegs).toHaveLength(1);
  });

  test("names the legs worth a look-up, and none where a plane is known", () => {
    const asks = (tokyo: object) => renderFlightAnswer(yes(tokyo), context()).unknownLegs;
    expect(asks(TOKYO)).toEqual([{ origin: "SFO", destination: "NRT" }]);
    expect(asks({ ...TOKYO, tail_number: "N1NOT", hasStarlink: false })).toBeUndefined();
    expect(asks({ ...TOKYO, cancelled: true })).toBeUndefined();
    expect(asks({ ...TOKYO, left: true })).toBeUndefined();
  });

  test("keeps its one headline where one answer holds for all, or a page has no cities", () => {
    const whole = { ...yes(), legs: undefined };
    expect(renderFlightAnswer(whole, context()).html).toContain("Yes — UA837 on");
    const without = renderFlightAnswer(yes(), context({ cities: undefined }));
    expect(without.html).toContain("has Starlink on NRT → KHH (N1YES, verified)</h2>");
    // Both kinds of page keep the headline for the title and the preview.
    expect(renderFlightAnswer(yes(), context()).headline).toBe(without.headline);
  });

  test("a no with another leg unknown opens on both", () => {
    const no: CheckFlightBody = {
      hasStarlink: false,
      message: "UA837 SFO → NRT is assigned to tail N1NOT, verified as Viasat WiFi.",
      legs: [
        { ...TOKYO, scheduled: true, tail_number: "N1NOT", hasStarlink: false },
        { ...KHH, tail_number: null, hasStarlink: null, probability: 0.5, n_observations: 9 },
      ] as CheckFlightBody["legs"],
    };
    expect(texts(no)[0]).toEndWith("SFO → NRT No");
    expect(texts(no)[1]).toEndWith("no plane yet About 50% chance");
  });

  test("the plane's details stand under its own flight's cities", () => {
    const named = { origin: "SFO", destination: "NRT", tail_number: "N1NOT", hasStarlink: false };
    const no: CheckFlightBody = {
      hasStarlink: false,
      fallback: { segments: [named] },
      legs: [
        { ...TOKYO, ...named },
        { ...KHH, tail_number: null, hasStarlink: null },
      ] as CheckFlightBody["legs"],
    };
    const headings = (body: CheckFlightBody) =>
      [...renderFlightAnswer(body, context()).html.matchAll(/<h3[^>]*>([^<]*)</g)].map((m) => m[1]);
    expect(headings(no)).toEqual(["San Francisco → Tokyo"]);
    expect(headings(yes())).toEqual(["Tokyo → Kaohsiung"]);
  });

  test("a leg's own look-up is worded as its row", () => {
    const leg = { origin: "SFO", destination: "NRT" };
    const said = (body: CheckFlightBody) => foundLeg(body, leg, context());
    expect(
      said({
        hasStarlink: false,
        fallback: {
          segments: [
            {
              tail_number: "N1NOT",
              aircraft_model: "Boeing 777-222",
              origin: "SFO",
              destination: "NRT",
              departure_time: time("2100-01-01T19:00:00Z"),
              hasStarlink: false,
            },
          ],
        },
      })
    ).toMatchObject({ ...leg, word: "No", detail: "11:00 AM PST, 777" });
    expect(
      said({
        hasStarlink: null,
        confidence: "predicted",
        prediction: { probability: 0.07, n_observations: 9 },
      })
    ).toMatchObject({ word: "About 7%", note: "chance" });
    expect(said({ hasStarlink: null, cancelled: true })).toMatchObject({ word: "Cancelled" });
    expect(said({ hasStarlink: null })).toBeNull();
    // Answered for the whole number, since the leg asked for wasn't found.
    const whole = { hasStarlink: null, prediction: { probability: 0.6, n_observations: 9 } };
    expect(said({ ...whole, leg: { match: "matched" } })).not.toBeNull();
    expect(said({ ...whole, leg: { match: "unscoped" } })).toBeNull();
  });

  test("a city's name is escaped", () => {
    const cities = { SFO: "<b>", NRT: "Tokyo", KHH: "Kaohsiung" };
    expect(renderFlightAnswer(yes(), context({ cities })).html).toContain("&lt;b&gt; → Tokyo");
  });
});

describe("the undated page's legs", () => {
  test("a leg we know nothing of says so", () => {
    const leg = (origin: string, destination: string) => ({
      origin,
      destination,
      probability: null,
      n_observations: 0,
    });
    const html = renderToString(
      createElement(LegAnswers, {
        flightNumber: "UA837",
        legs: [leg("SFO", "NRT"), leg("NRT", "KHH")],
        days: [],
        cities: {},
      })
    );
    expect(html.match(/>Not known<\/strong>/g)).toHaveLength(2);
  });

  const nowSec = Date.parse("2026-12-27T12:00:00Z") / 1000;
  const odds = (a: number, b: number): LegOdds[] => [
    { origin: "SFO", destination: "NRT", probability: a, n_observations: 9 },
    { origin: "NRT", destination: "KHH", probability: b, n_observations: 9 },
  ];
  const up = (from: string, to: string, hours: number, more: object = {}) => ({
    departure_airport: from,
    arrival_airport: to,
    departure_time: nowSec + hours * 3600,
    departure_tz: "Asia/Tokyo",
    tail_number: "N1YES",
    aircraft_type: null,
    airline: "UA",
    starlink: true,
    wifiLabel: "Starlink",
    ...more,
  });
  const NO = { starlink: false, wifiLabel: "No Starlink", aircraft_type: "Boeing 777-222" };
  const legs = (upcoming: object[], o = odds(0.5, 0.5), more: object = {}) =>
    undatedLegs({ upcoming, prediction: { probability: 0.5 }, ...more } as never, o, nowSec);

  test("are named where one's next answer is not the other's, or their odds are far apart", () => {
    expect(legs([])).toBeNull();
    expect(legs([up("NRT", "KHH", 2)])?.map((l) => l.next?.word)).toEqual([undefined, "Yes"]);
    expect(legs([up("NRT", "KHH", 2), up("SFO", "NRT", 5)])).toBeNull();
    const no = up("SFO", "NRT", 5, NO);
    expect(legs([up("NRT", "KHH", 2), no])?.map((l) => l.next?.word)).toEqual(["No", "Yes"]);
    expect(legs([], odds(0.1, 0.6))).toHaveLength(2);
    expect(legs([], odds(0.1, 0.6).slice(1))).toBeNull();
  });

  test("stand back where the plane we know is on a leg not flown before", () => {
    const next = (origin: string, destination: string) => ({
      nextAssigned: {
        origin,
        destination,
        departure: nowSec + 7200,
        hasStarlink: true,
        tail: "N1",
      },
    });
    expect(legs([], odds(0.1, 0.6), next("NRT", "KHH"))).toHaveLength(2);
    expect(legs([], odds(0.1, 0.6), next("KHH", "TPE"))).toBeNull();
  });

  test("keep the words of a plane not confirmed, and of a departure we hold no plane for", () => {
    const open = up("SFO", "NRT", 5, { starlink: false, wifiLabel: "Not confirmed" });
    expect(legs([open])?.[0].next?.word).toBe("Not confirmed");
    // A plane of no type we know is on no list of ours.
    expect(legs([up("SFO", "NRT", 5, { ...NO, aircraft_type: null })])).toBeNull();
    // A no from an earlier look-up is stored without its airline.
    const early = { ...NO, aircraft_type: "Boeing 737-800" };
    for (const airline of ["UA", undefined]) {
      const far = legs([up("SFO", "NRT", 39, { ...early, airline })]);
      expect(far?.[0].next?.word, airline).toBe("No Starlink plane so far");
    }
    const unheld = { origin: "SFO", destination: "NRT", expected: nowSec + 3600 };
    const [first, second] = legs([up("SFO", "NRT", 30)], undefined, { unheld: [unheld] }) ?? [];
    expect(first).toMatchObject({ unheld, next: { word: "Yes, as planned now" } });
    expect(second).not.toHaveProperty("next");
  });

  test("tell a leg's known day after the page's two, not its odds for other dates", () => {
    // The page's days start with the other leg's departure, late on the 26th.
    const zone = "America/Los_Angeles";
    const days = ["2026-12-26", "2026-12-27"].map((date) => ({ date, zone, departures: [] }));
    const at = (origin: string, destination: string, iso: string) => ({
      at: Date.parse(iso) / 1000,
      origin,
      destination,
    });
    const answer = { hasStarlink: true, verified: true, tail: "N1YES", aircraft: null, wifi: null };
    const told = (upcoming: object[]) => {
      const rows = legs(upcoming, odds(0.1, 0.6)) ?? [];
      const html = renderToString(
        createElement(LegAnswers, {
          flightNumber: "UA837",
          legs: rows,
          days: [
            { ...days[0], departures: [at("SFO", "NRT", "2026-12-27T07:30:00Z")] },
            {
              ...days[1],
              departures: [{ ...at("NRT", "KHH", "2026-12-27T14:00:00Z"), answer }],
            },
          ] as never,
          cities: {},
        })
      );
      const row = html.split("<li data-leg=")[2];
      return [...row.matchAll(/data-day="([^"]+)"[\s\S]*?<strong[^>]*>([^<]*)</g)].map(
        ([, day, word]) => `${day} ${word}`
      );
    };
    const today = up("NRT", "KHH", 2);
    expect(told([today])).toEqual(["2026-12-27 Yes"]);
    expect(told([today, up("NRT", "KHH", 26)])).toEqual([
      "2026-12-27 Yes",
      expect.stringMatching(/^2026-12-28 Yes/),
    ]);
    // Two planes on record for that day, one without: its answer isn't known.
    const other = up("NRT", "KHH", 26, NO);
    expect(told([today, up("NRT", "KHH", 26), other])).toEqual(["2026-12-27 Yes"]);
  });
});
