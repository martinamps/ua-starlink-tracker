/**
 * A page asked by flight number alone prints one figure. Where the number
 * flies one leg on a type that mostly has Starlink and another on one that
 * mostly hasn't, that figure is wrong for both, so the page lists each leg's
 * own under it. The figure, the APIs and the assistant tools don't change.
 *
 * Every flight here is made up.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
  routeNextLine,
} from "../src/client/flight-answer";
import { type LegOdds, afterLookup, legOddsHtml } from "../src/client/leg-odds";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { legsFlownNow, predictLeg, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpTool, req } from "./helpers";

const UA = "unitedstarlinktracker.com";
const HUB = "airlinestarlinktracker.com";
const NEO = ["N14501", "N14502", "N14503", "N14504"];
const TRIPLE = ["N204UA", "N206UA", "N209UA", "N210UA"];
const LIST = /<div data-leg-odds[\s\S]*?<\/ul><\/div>/g;

describe("a number whose legs have odds far apart (synthetic)", () => {
  const now = unixNow();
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
    flown("UA2209", "SFO", "EWR", 20, TRIPLE);
    flown("UA2209", "ORD", "SFO", 12, NEO);
    db.query(
      `INSERT INTO upcoming_flights (tail_number, flight_number, departure_airport, arrival_airport, departure_time, arrival_time, last_updated, airline)
       VALUES ('N14501', 'UA2209', 'ORD', 'SFO', ?, ?, ?, 'UA')`
    ).run(today + DAY_SEC + 18 * 3600, today + DAY_SEC + 22 * 3600, now);
    app = createApp(db);
  });
  afterAll(() => {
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
  /** The list's rows: the leg, its places, its figure and its link. */
  const rowsOf = (page: string) => {
    const lists = page.match(LIST) ?? [];
    expect(lists.length).toBeLessThanOrEqual(1);
    return [...(lists[0] ?? "").matchAll(/<li[\s\S]*?<\/li>/g)].map(([li]) => ({
      leg: li.match(/[A-Z]{3} → [A-Z]{3}/)?.[0],
      places: li.match(/block text-secondary">([^<]+)</)?.[1],
      odds: li.match(/>About ([^<]+)<\/span><\/li>/)?.[1],
      href: li.match(/href="([^"]+)"/)?.[1].replaceAll("&amp;", "&") ?? "",
    }));
  };
  /** The figure a page opens with, dated or not. */
  const figure = (page: string) =>
    page.match(/bout ((?:\d+|&lt;1|&gt;99)%) (?:chance UA|Starlink odds)/)?.[1];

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
    expect(rowsOf(await get("/check-flight/UA2204"))[0].places).toBe(
      "San Francisco to Tokyo Narita"
    );
  });

  test("the number's one figure stays, between its legs'", async () => {
    const r = reader();
    const neo = predictLeg(r, "UA2201", "ORD", "SFO")?.probability ?? 0;
    const triple = predictLeg(r, "UA2201", "SFO", "EWR")?.probability ?? 1;
    const bare = predictLegOrFlight(r, "UA2201").probability;
    expect(bare).toBeLessThan(neo);
    expect(bare).toBeGreaterThan(triple);
    expect(figure(await get("/check-flight/UA2201"))).toBe(`${Math.round(bare * 100)}%`);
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
    expect(legs("UA2204").sort()).toEqual(["NRT-KHH", "SFO-NRT"]);
    for (const fn of ["UA2206", "UA2207", "UA2208"])
      expect(rowsOf(await get(`/check-flight/${fn}/${inDays(6)}`)), fn).toEqual([]);
  });

  test("a date with a known plane answers from it, and only the other dates have odds by leg", async () => {
    const dated = await get(`/check-flight/UA2209/${inDays(1)}`);
    expect(dated).toContain("N14501");
    expect(rowsOf(dated)).toEqual([]);
    expect(dated).not.toContain("legOdds");

    const bare = await get("/check-flight/UA2209");
    expect(bare).toContain("On other dates: about");
    expect(bare).toContain("so on other dates the odds differ by leg:");
    expect(rowsOf(bare)).toHaveLength(2);
  });

  test("a date that has passed gets no odds", async () => {
    expect(rowsOf(await get(`/check-flight/UA2201/${inDays(-3)}`))).toEqual([]);
  });

  test("the title and description for search don't mention the legs", async () => {
    for (const path of ["/check-flight/UA2201", `/check-flight/UA2201/${inDays(6)}`]) {
      const head = (await get(path)).split("</head>")[0];
      expect(head, path).not.toMatch(/by leg|a different plane/);
    }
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
  const CLOSE = [
    { from: "ORD", to: "SFO", hour: 16, tails: ["N900UA", "N111UA", "N900UA"] },
    { from: "SFO", to: "EWR", hour: 22, tails: ["N900UA"] },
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
        tail === "N900UA" ? 0 : 1,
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
    [
      ...(html.match(LIST)?.[0] ?? "").matchAll(
        /([A-Z]{3}) → ([A-Z]{3})[\s\S]*?whitespace-nowrap[^>]*>(?:About )?([^<]+)</g
      ),
    ].map(([, from, to, odds]) => ({ from, to, odds }));
  const sent = (html: string) =>
    JSON.parse(html.match(/id="check-flight-config"[^>]*>([\s\S]*?)<\/script>/)?.[1] ?? "{}") as {
      legOdds?: LegOdds[];
    };
  const own = async (from: string, to: string) =>
    (await page(`/check-flight/UA1003/${DATE}?origin=${from}&destination=${to}`)).match(
      />(?:About )?((?:\d+|&lt;1|&gt;99)%) chance/
    )?.[1];

  test("odds lowered for want of a planned plane are lowered on the list too", async () => {
    const html = await page(`/check-flight/UA1003/${DATE}`);
    const rows = listed(html);
    expect(rows).toHaveLength(3);
    // A leg no Starlink plane ever flew is on it as well.
    expect(rows.map((r) => r.odds)).toContain("0%");
    for (const { from, to, odds } of rows) expect(odds, from).toBe(await own(from, to));
    // The page hands its re-check the usual figure, for after a live lookup.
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

  test("legs that lowered odds bring close are left to the re-check to list", async () => {
    const html = await page(`/check-flight/UA1004/${DATE}`);
    expect(listed(html)).toEqual([]);
    const { legOdds = [] } = sent(html);
    expect(legOdds).toHaveLength(2);
    expect(legOdds[0].probability).toBeLessThan(0.2);
    expect(legOdds[0].usual).toBeGreaterThan(0.2);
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

describe("the list itself", () => {
  const legs: LegOdds[] = [
    {
      origin: "SFO",
      destination: "NRT",
      places: "San Francisco to <b>",
      probability: 0.02,
      n_observations: 9,
      usual: 0.06,
    },
    { origin: "NRT", destination: "KHH", places: null, probability: 0.5, n_observations: 9 },
  ];

  test("a live lookup that found no plane brings back the odds a leg's page then gives", () => {
    expect(afterLookup(legs).map((l) => l.probability)).toEqual([0.06, 0.5]);
    expect(legOddsHtml("UA837", "2026-12-31", afterLookup(legs))).toContain(">About 6%<");
  });

  const card = (figure: number, more: Partial<CheckFlightBody> = {}, legOdds = legs) =>
    renderFlightAnswer(
      {
        hasStarlink: null,
        confidence: "predicted",
        prediction: { probability: figure, n_observations: 18 },
        ...more,
      },
      { flightNumber: "UA837", date: "2100-01-01", legOdds } as unknown as AnswerContext
    ).html;

  test("a card lists them where they, or one and its own figure, are far apart", () => {
    expect(card(0.3)).toContain("data-leg-odds");
    const alike = legs.map((l) => ({ ...l, probability: 0.5 }));
    expect(card(0.5, {}, alike)).not.toContain("data-leg-odds");
    expect(card(0.25, {}, alike)).toContain("data-leg-odds");
    expect(card(0.3, {}, [])).not.toContain("data-leg-odds");
  });

  test("a card that says a leg is cancelled lists the odds of the other alone", () => {
    const off = card(0.3, {
      cancelled_legs: [{ origin: "NRT", destination: "KHH", confirmed: true }],
    });
    const list = off.match(LIST)?.[0] ?? "";
    expect(list).toContain("SFO → NRT");
    expect(list).not.toContain("NRT → KHH");
    expect(off).toContain("NRT → KHH");
  });

  test("the line to better flights on a leg's route goes by that leg's odds", () => {
    const flight = (p: number) => ({ p }) as never;
    const ctx = {
      flightNumber: "UA837",
      date: "2100-01-01",
      routePlannerEnabled: true,
      routeNext: [
        {
          origin: "NRT",
          destination: "KHH",
          date: "2100-01-01",
          lead: true,
          flights: [flight(0.4), flight(0.7)],
        },
      ],
    } as unknown as AnswerContext;
    expect(routeNextLine(ctx, { odds: 0.3 })).toContain("See 2 NRT → KHH flights with better");
    expect(routeNextLine({ ...ctx, legOdds: legs }, { odds: 0.3 })).toContain(
      "See the NRT → KHH flight with better"
    );
  });

  test("text is escaped, and no legs draw nothing", () => {
    const html = legOddsHtml("UA837", null, legs);
    expect(html).toContain("San Francisco to &lt;b&gt;");
    expect(html).toContain('href="/check-flight/UA837?origin=SFO&amp;destination=NRT"');
    expect(legOddsHtml("UA837", null, [])).toBe("");
    expect(legOddsHtml("UA837", null, undefined)).toBe("");
  });
});
