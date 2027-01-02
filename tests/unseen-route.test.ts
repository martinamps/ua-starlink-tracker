/**
 * A route asked about that its flight number hasn't been seen on for a while.
 * Shaped on UA575 of 1 Jan 2027: last seen LaGuardia-Houston on 30 November,
 * it flew Charlotte-Houston and Houston-Las Vegas, and its page for 5 January
 * still read "About 56% chance" on the old route.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { type RouteFlightRow, hasLeft } from "../src/api/route-flights";
import { numbersLeft, unseenRoute } from "../src/api/unseen-route";
import { type AnswerContext, renderFlightAnswer } from "../src/client/flight-answer";
import { checkAnyHtml } from "../src/client/flight-search";
import { unseenRouteRest } from "../src/components/check-flight/unseen";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  cardHeadline,
  jsonIsland,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = utc("2027-01-01T18:00:00Z");
const ago = (days: number) => NOW - days * DAY;
const date = (days: number) => new Date((NOW + days * DAY) * 1000).toISOString().slice(0, 10);

const FN = "UA575";
const OLD = { origin: "LGA", destination: "IAH" };
const ON_OLD = "origin=LGA&destination=IAH";
const LEAD = "We haven't seen UA575 fly LGA → IAH since Nov 30, 2026";
const NOW_FLIES = "Our latest records have it on CLT → IAH and IAH → LAS";

let db: Database;

function cached(fn: string, from: string, to: string, last: number, times = 30) {
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(fn, from, to, 3 * HOUR, last - 60 * DAY, last, times);
}

function log(from: string, to: string, dep: number, tail = "N111UA", fn = FN) {
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(from, dep),
    from,
    to,
    tail,
    dep,
    dep + 3 * HOUR,
    dep - DAY,
    Math.min(dep, NOW)
  );
}

/** United's number, last seen on the old route `days` ago, flying two others since. */
function seed(days = 32) {
  cached(FN, "LGA", "IAH", ago(days), 200);
  for (const [from, to, hour] of [
    ["CLT", "IAH", -4],
    ["IAH", "LAS", 0],
  ] as const) {
    cached(FN, from, to, ago(1));
    for (let d = 1; d <= 6; d++) log(from, to, ago(d) + hour * HOUR, d % 2 ? "N111UA" : "N222UA");
  }
}

const json = async (host: string, path: string) =>
  JSON.parse((await bodyOf(createApp(db), path, host)).text);
const check = (query = ON_OLD, day = 4) =>
  json(UA, `/api/check-flight?flight_number=${FN}&date=${date(day)}&${query}`);
const found = (day: number | null = 4, leg: { origin: string; destination: string } = OLD) =>
  unseenRoute(
    AIRLINES.UA,
    createReaderFactory(db)("UA"),
    FN,
    leg,
    day === null ? null : date(day),
    NOW
  );

beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  setSystemTime(new Date(NOW * 1000));
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  addPlane(db, "N111UA", "Starlink", { aircraft: "Boeing 737-824" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Boeing 737-824" });
  addFleet(db, "N222UA", "negative", { aircraftType: "Boeing 757-224" });
});
afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

describe("a route the number was last seen on a month ago", () => {
  beforeEach(() => seed());

  test("its page for tomorrow says so in place of odds, and where the number flies", async () => {
    const { text } = await bodyOf(createApp(db), `/check-flight/${FN}/${date(1)}?${ON_OLD}`, UA);
    expect(cardHeadline(text)).toBe(LEAD);
    const said = readableText(text);
    expect(said).toContain(`${NOW_FLIES}, so we give no Starlink odds for LGA → IAH.`);
    expect(said).toContain("check that your booking shows LGA → IAH.");
    expect(said).not.toMatch(/\d% chance|Starlink odds, weighted|chance of Starlink/);
    expect(said).not.toContain("Add this flight to your calendar");
    expect(text).toMatch(
      /name="description" content="We haven(&#39;|&#x27;|')t seen UA575 fly LGA/
    );
    // The list of its routes dates it the same.
    expect(said.replaceAll("<!-- -->", "")).toContain("Last seen Nov 30, 2026");
  });

  test("for a later date, when it may have the route back, its odds follow the check", async () => {
    const { text } = await bodyOf(createApp(db), `/check-flight/${FN}/${date(2)}?${ON_OLD}`, UA);
    expect(cardHeadline(text)).toBe(LEAD);
    const said = readableText(text);
    expect(said).toMatch(
      /have it on CLT → IAH and IAH → LAS\. Flight numbers often move to other routes, so check that your booking shows LGA → IAH\. If it does, we put the chance of Starlink at about \d+%, from the number's other flights\./
    );
    expect(said).toContain("Add this flight to your calendar");
  });

  test("its page for no date opens with it too", async () => {
    const { text } = await bodyOf(createApp(db), `/check-flight/${FN}?${ON_OLD}`, UA);
    const said = readableText(text);
    expect(said).toContain(`${LEAD}. ${NOW_FLIES}`);
    expect(said).not.toMatch(/\d% Starlink odds/);
    expect(said).not.toMatch(/Based on \d+/);
  });

  test("its calendar entry says it, with odds only for a later date", async () => {
    const entryOn = async (day: number) =>
      (await bodyOf(createApp(db), `/cal/${FN}/${date(day)}.ics?${ON_OLD}`, UA)).text.replace(
        /\r?\n[ \t]/g,
        ""
      );
    const entry = await entryOn(1);
    expect(entry).toContain("SUMMARY:UA575 LGA→IAH · not seen since Nov 30\\, 2026");
    expect(entry).toContain(LEAD.replace(",", "\\,"));
    expect(entry).not.toMatch(/\d%/);
    const later = await entryOn(4);
    expect(later).toContain("SUMMARY:UA575 LGA→IAH · not seen since Nov 30\\, 2026");
    expect(later).toMatch(/If it does\\, we put the chance of Starlink at about \d+%/);
    expect(later).not.toContain("this estimate is for");
  });

  test("the assistants' answer says it, and names the tool for the route", async () => {
    const said = async (day: number) =>
      JSON.stringify(
        await mcpTool(createApp(db), UA, "check_flight", {
          flight_number: FN,
          date: date(day),
          ...OLD,
        })
      );
    const text = await said(1);
    expect(text).toContain(`${LEAD}. ${NOW_FLIES}`);
    expect(text).toContain("predict_route_starlink");
    expect(text).not.toMatch(/\d%/);
    const later = await said(4);
    expect(later).toContain(`${LEAD}. ${NOW_FLIES}`);
    expect(later).toMatch(/If it does, we put the chance of Starlink at about \d+%/);
  });

  test("the API adds two keys to `leg` and changes nothing else", async () => {
    const body = await check();
    expect(body.leg.not_seen_since).toBe("2026-11-30");
    expect(body.leg.flies_now).toEqual([
      { origin: "CLT", destination: "IAH" },
      { origin: "IAH", destination: "LAS" },
    ]);
    expect(Object.keys(body)).toEqual([
      "hasStarlink",
      "confidence",
      "prediction",
      "message",
      "leg",
      "flights",
    ]);
    expect(body.hasStarlink).toBeNull();
    // Without the leg it answers as it did, and the odds beside one are the number's.
    const bare = await check("");
    expect(bare.leg).toBeUndefined();
    expect(body.prediction).toEqual((await check("origin=LGA&destination=JFK")).prediction);
  });

  test("the hub's answer, and the line its box prints", async () => {
    const body = await json(
      HUB,
      `/api/check-any-flight?flight_number=${FN}&date=${date(4)}&${ON_OLD}`
    );
    expect(body.leg.not_seen_since).toBe("2026-11-30");
    expect(typeof body.probability).toBe("number");
    const line = (day: number) => checkAnyHtml(body, false, [], false, date(day));
    for (const day of [1, 4]) {
      expect(line(day)).toContain("Not sure yet");
      expect(line(day)).toContain("LGA → IAH since Nov 30, 2026");
    }
    expect(line(1)).not.toMatch(/\d%/);
    expect(line(4)).toMatch(/If it does, we put the chance of Starlink at about \d+%/);
  });

  test("the browser's second look prints what the page did", async () => {
    const { text } = await bodyOf(createApp(db), `/check-flight/${FN}/${date(1)}?${ON_OLD}`, UA);
    const config = jsonIsland<AnswerContext>(text, "check-flight-config");
    const again = renderFlightAnswer(await check(ON_OLD, 1), {
      ...config,
      nowSec: NOW,
      zoneFor: () => undefined,
    });
    expect(again.headline).toBe(LEAD);
    expect(text).toContain(again.html.match(/<p[^>]*>Our latest records[^<]*<\/p>/)?.[0] ?? "none");
  });
});

/** Every third of 330 numbers flies another route from `day` days ahead on. */
function moveOfMany(day: number, until = day) {
  const pairs = ["DEN-SFO", "ORD-BOS", "EWR-MIA", "IAD-LAX"];
  db.transaction(() => {
    for (let d = -6; d <= until; d++)
      for (let n = 0; n < 330; n++) {
        const moved = d >= day && n % 3 === 0;
        const [from, to] = pairs[(n + (moved ? 1 : 0)) % pairs.length].split("-");
        log(from, to, ago(-d), "N222UA", `UA${3300 + n}`);
      }
  })();
}

test("before a move of many numbers, for dates past the next two days alone", () => {
  seed();
  moveOfMany(1);
  expect(found(0)).not.toBeNull();
  expect(found(1)).toBeNull();
  expect(found(2)).toBeNull();
  expect(found(3)).not.toBeNull();
});

test("on the day of a move, past the next two days alone until the number is seen again", () => {
  seed();
  moveOfMany(0);
  expect(found(0)).toBeNull();
  expect(found(2)).toBeNull();
  expect(found(3)).not.toBeNull();
  log("CLT", "IAH", NOW - 2 * HOUR);
  expect(found(1)).not.toBeNull();
});

describe("silent", () => {
  test("for a route not seen for a week alone, as one flown on Saturdays", () => {
    seed(9);
    expect(found()).toBeNull();
  });

  test("for a route the number never flew, or flies", () => {
    seed();
    expect(found(4, { origin: "JFK", destination: "SEA" })).toBeNull();
    expect(found(4, { origin: "CLT", destination: "IAH" })).toBeNull();
  });

  // Our sightings never name Houston, so nothing re-stamps the cached route.
  test("while planes of the number are seen leaving its origin, not landing", () => {
    seed();
    const seen = (from: string | null, to: string | null, left: number) =>
      db
        .query("INSERT INTO adsb_flight_draws VALUES (?, 'N222UA', ?, ?, ?, ?, ?)")
        .run(FN, left, left + 3 * HOUR, from, to, left + 3 * HOUR);
    seen("CLT", null, ago(2));
    seen("LGA", null, ago(20));
    expect(found()).not.toBeNull();
    seen("LGA", null, ago(3));
    expect(found()).toBeNull();
  });

  test("after a move, while planes of the number are seen leaving its origin since", () => {
    moveOfMany(-2, 1);
    cached(FN, "BOS", "IAH", ago(95));
    for (let d = 3; d <= 6; d++) log("BNA", "TPA", ago(d));
    for (let d = 0; d <= 1; d++) log("DEN", "LAX", ago(d) - 4 * HOUR);
    const asked = { origin: "BOS", destination: "IAH" };
    const left = (t: number) =>
      db
        .query("INSERT INTO adsb_flight_draws VALUES (?, 'N222UA', ?, ?, 'BOS', NULL, NULL)")
        .run(FN, t, t + 3 * HOUR);
    left(ago(4));
    expect(found(1, asked)).not.toBeNull();
    left(ago(0) - HOUR);
    expect(found(1, asked)).toBeNull();
  });

  test("once a plane is down to fly it there", () => {
    seed();
    expect(found()).not.toBeNull();
    log("LGA", "IAH", NOW + 2 * DAY);
    expect(found()).toBeNull();
  });

  test("where we haven't seen the number anywhere in the past week", () => {
    cached(FN, "LGA", "IAH", ago(32));
    cached(FN, "CLT", "IAH", ago(20));
    expect(found()).toBeNull();
  });

  test("for a date already over", () => {
    seed();
    expect(found(-3)).toBeNull();
    expect(found(null)).not.toBeNull();
  });
});

test("other flights on a route are those seen there lately", async () => {
  seed();
  cached("UA811", "CLT", "IAH", ago(2), 20);
  cached("UA812", "CLT", "IAH", ago(40), 90);
  addFlight(db, "N111UA", "UA813", "CLT", NOW + 5 * HOUR, { arrivalAirport: "IAH" });
  const { text } = await bodyOf(
    createApp(db),
    `/check-flight/${FN}?origin=CLT&destination=IAH`,
    UA
  );
  const list = /Other CLT → IAH flights[\s\S]*?<\/section>/.exec(text)?.[0] ?? "";
  for (const fn of ["UA811", "UA813"]) expect(list).toContain(fn);
  expect(list).not.toContain("UA812");
});

test("a charter's number names three of its routes", () => {
  const flies = ["DEN-SMF", "SMF-LAX", "LAX-TUS", "TUS-DEN"].map((p) => {
    const [origin, destination] = p.split("-");
    return { origin, destination };
  });
  expect(unseenRouteRest({ ...OLD, lastSeen: "2026-11-30", flies }, null)).toContain(
    "have it on DEN → SMF, SMF → LAX and LAX → TUS, among others, so"
  );
});

describe("the route page's list of numbers", () => {
  const listOf = (body: string) => body.match(/id="flight-numbers"[\s\S]*?<\/section>/)?.[0] ?? "";
  const linked = (html: string) =>
    [...html.matchAll(/href="\/check-flight\/([^"]+)"/g)].map((m) => m[1]);
  const split = async () => {
    const { text } = await bodyOf(createApp(db), "/route-planner/LGA/IAH", UA);
    const [open, folded] = listOf(text).split("<details");
    return { text, open, folded: folded && `<details${folded}` };
  };
  const words = (html: string) =>
    readableText(html.replace(/^id[^>]*>|<[^>]*>/g, ""))
      .replace(/\s+/g, " ")
      .trim();

  test("sets a number that left the route apart, under the month it was last seen", async () => {
    seed();
    cached("UA700", "LGA", "IAH", ago(1), 90);
    cached("UA900", "LGA", "IAH", ago(70), 40);
    for (let d = 1; d <= 6; d++) {
      log("LGA", "IAH", ago(d), "N222UA", "UA700");
      log("DEN", "SFO", ago(d), "N222UA", "UA900");
    }
    const { text, open, folded } = await split();
    expect(linked(open)).toEqual(["UA700"]);
    expect(linked(folded)).toEqual([FN, "UA900"]);
    expect(words(folded)).toMatch(
      /^Show 2 more we no longer see here .* Nov 2026 UA575 Oct 2026 UA900$/
    );
    // What search engines read names them all, in the order it had.
    const ld = [...text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
      .flatMap((m) => JSON.parse(m[1]))
      .find((j) => j["@type"] === "ItemList");
    expect(ld.itemListElement.map((i: { name: string }) => i.name.split(" ").pop())).toEqual([
      FN,
      "UA700",
      "UA900",
    ]);
  });

  test("a route that lost them all says so, with the dates in view", async () => {
    seed();
    const { text, open, folded } = await split();
    expect(folded).toBeUndefined();
    expect(linked(open)).toEqual([FN]);
    expect(words(open)).toContain("We no longer see this number on this route.");
    expect(words(open)).toEndWith("Nov 2026 UA575");
    expect(text).toMatch(/name="description" content="United has flown [^"]* as UA575\. /);
  });

  test("in the week after a move it folds the numbers its board says went elsewhere", async () => {
    moveOfMany(-2, 1);
    const { text } = await bodyOf(createApp(db), "/route-planner/DEN/SFO", UA);
    const board = readableText(text.split('id="flight-numbers"')[0]);
    const [open, folded] = listOf(text).split("<details");
    const gone = linked(folded);
    expect(gone.length).toBeGreaterThan(0);
    expect(linked(open).length).toBeGreaterThan(0);
    const row = (fn: string) =>
      board
        .slice(board.indexOf(`>${fn}</a>`))
        .split("</tr>")[0]
        .includes("on another route since");
    expect(gone.every(row)).toBe(true);
    expect(linked(open).some(row)).toBe(false);
  });

  test("one that its board says may only be pausing, or goes elsewhere later, stays in view", () => {
    const row = (departure_label: string, on_another_route_since?: string) =>
      hasLeft(
        {
          not_seen_since: "2026-12-23",
          departure_label,
          on_another_route_since,
        } as RouteFlightRow,
        "2027-01-01"
      );
    expect(row("not seen since Dec 23")).toBe(true);
    expect(row("last seen Dec 23")).toBe(false);
    expect(row("on another route since Jan 1", "2027-01-01")).toBe(true);
    expect(row("on another route from Jan 3", "2027-01-03")).toBe(false);
  });

  test("a number we haven't seen anywhere lately stays as it was: we may have missed it", async () => {
    cached(FN, "LGA", "IAH", ago(32), 200);
    const { open, folded } = await split();
    expect(folded).toBeUndefined();
    expect(words(open)).toBe("All flight numbers on this route UA575");
  });

  test("on other airlines nothing is set apart", () => {
    seed();
    const reader = createReaderFactory(db)("UA");
    expect(numbersLeft(AIRLINES.UA, reader, [FN], { ...OLD, flights: [] }, NOW).size).toBe(1);
    expect(numbersLeft(AIRLINES.AS, reader, [FN], { ...OLD, flights: [] }, NOW).size).toBe(0);
  });
});
