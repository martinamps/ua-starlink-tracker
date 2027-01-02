/**
 * A number with one leg in our schedule and another whose plane only a lookup
 * has named. UA2396 on 27 Dec 2026: the schedule held one leg, a lookup had
 * just found a Starlink plane on Newark-Orlando, and every answer made
 * without a lookup of its own still said it knew no plane for that leg.
 * Stored sightings are read leg by leg now: the schedule's row answers for a
 * leg it holds, and a sighting for one it doesn't.
 *
 * Seeded through the real writers on a fresh database with the clock pinned;
 * no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { plannerStoredNo } from "../src/api/check-flight-core";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { logResolvedAssignments } from "../src/database/assignment-log";
import { noteLookupCancellations } from "../src/database/cancelled-departures";
import { updateFlights, updateLastFlightCheck } from "../src/database/database";
import { noteLeftDepartures } from "../src/database/left-departures";
import { createReaderFactory } from "../src/database/reader";
import { planItinerary } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { toIata } from "../src/utils/airport-code";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, mcpTool, utc } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const NOW = utc("2026-12-26T12:32:00Z");
const DATE = "2026-12-27";

let db: Database;
let app: ReturnType<typeof createApp>;
let lookups = 0;

interface Leg {
  from: string;
  to: string;
  dep: string;
  hours?: number;
}
// Houston to Newark in the morning, on to Orlando in the afternoon.
const FIRST: Leg = { from: "IAH", to: "EWR", dep: "2026-12-27T14:00:00Z" };
const SECOND: Leg = { from: "EWR", to: "MCO", dep: "2026-12-27T20:00:00Z" };

const row = (fn: string, l: Leg) => ({
  flight_number: fn,
  departure_airport: l.from,
  arrival_airport: l.to,
  departure_time: utc(l.dep),
  arrival_time: utc(l.dep) + (l.hours ?? 3) * HOUR,
});

const clock = (at: number) => setSystemTime(new Date(at * 1000));

/** The flight updater reads `tail`'s own schedule. */
function polled(tail: string, at: number, ...legs: Array<[string, Leg]>) {
  clock(at);
  updateFlights(
    db,
    tail,
    legs.map(([fn, l]) => row(fn, l))
  );
  updateLastFlightCheck(db, tail, true);
  clock(NOW);
}

/** A lookup of `fn` names `tail` on the legs. */
function lookedUp(fn: string, tail: string, at: number, ...legs: Leg[]) {
  logResolvedAssignments(
    db,
    ["UA", "AS", "HA"],
    fn,
    legs.map((l) => ({
      tail_number: tail,
      origin: l.from,
      destination: l.to,
      departure_time: utc(l.dep),
      arrival_time: utc(l.dep) + (l.hours ?? 3) * HOUR,
    })),
    at
  );
}

function starlink(tail: string, airline = "UA") {
  addPlane(db, tail, "Starlink", { airline });
  addFleet(db, tail, "confirmed", { airline, verifiedWifi: "Starlink", verifiedAt: NOW - 86400 });
}

const get = (path: string, host = UA) => bodyOf(app, path, host);
/** What the calendar entry says of the flight, without its list of planes seen. */
const calendar = async (fn: string, date = DATE, host = UA) =>
  (await get(`/cal/${fn}/${date}.ics`, host)).text
    .replace(/\r\n /g, "")
    .split("Assignment history")[0];
/** The page's text from its heading down, less the card that tells a change of
 * plane, which names the one the flight had before. */
async function answer(path: string, host = UA) {
  const text = (await get(`/check-flight/${path}`, host)).text
    .replace(/<(style|script)[\s\S]*?<\/\1>/g, " ")
    .replace(/^[\s\S]*?<h1/, "<h1")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/Plane changed .*? had N\w+ first\./, "")
    .replace(/Both N\w+ and N\w+ have Starlink\./, "");
  return text.split(/Add this flight to your calendar|Assignment history/)[0];
}
const cancelledLeg = (l: Leg) => ({
  origin: l.from,
  destination: l.to,
  departure_time: utc(l.dep),
  arrival_time: utc(l.dep) + 3 * HOUR,
});

beforeEach(() => {
  clock(NOW);
  lookups = 0;
  setAssignmentFetcher(async () => {
    lookups++;
    return [];
  });
  // A number we hold no route of is looked up for one.
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  starlink("N66801");
  starlink("N66803");
  app = createApp(db);
});
afterEach(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

/** The planes each surface that makes no lookup of its own names for the
 * flight that day, by leg: the page, the all-airlines APIs and tool, and the
 * calendar. They must agree, so the test compares them all to one map. */
async function told(fn: string, date = DATE, host = UA) {
  const q = `flight_number=${fn}&date=${date}`;
  const legs = (rows: { tail_number: string; departure_airport: string }[] = []) =>
    Object.fromEntries(rows.map((r) => [toIata(r.departure_airport), r.tail_number]));
  const page = await answer(`${fn}/${date}`, host);
  const [check, any] = await Promise.all([
    jsonOf(app, `/api/check-flight?${q}`, HUB),
    jsonOf(app, `/api/check-any-flight?${q}`, HUB),
  ]);
  const tool = (await mcpTool(app, HUB, "check_flight", { flight_number: fn, date })).text;
  return { page, tool, check: legs(check.flights), any: legs(any.flights), body: any };
}

/** Every surface says the leg from each airport is on that Starlink plane. */
async function expectYes(fn: string, planes: Record<string, string>, date = DATE, host = UA) {
  const t = await told(fn, date, host);
  expect(t.check).toEqual(planes);
  expect(t.any).toEqual(planes);
  expect([t.body.hasStarlink, t.body.confidence]).toEqual([true, "verified"]);
  const ics = await calendar(fn, date, host);
  for (const tail of Object.values(planes)) {
    expect(t.page).toContain(tail);
    expect(t.tool).toContain(tail);
  }
  // The entry names one plane; the rest of its legs show in what it adds.
  expect(ics).toContain("Starlink ✅");
  expect(ics).toContain(Object.values(planes)[0]);
  expect(ics).not.toContain("Not the whole flight");
  expect(t.page).toContain(`Yes — ${fn}`);
  return t;
}

/** No surface says `tail` is on the flight. */
async function expectNever(fn: string, tail: string, date = DATE, host = UA) {
  const t = await told(fn, date, host);
  expect(Object.values(t.check)).not.toContain(tail);
  expect(Object.values(t.any)).not.toContain(tail);
  expect(t.page).not.toContain(tail);
  expect(t.tool).not.toContain(tail);
  expect(await calendar(fn, date, host)).not.toContain(tail);
  return t;
}

const scoped = (l: Leg, date = DATE) => `${date}?origin=${l.from}&destination=${l.to}`;

describe("one leg in the schedule, the other named by a lookup", () => {
  beforeEach(() => {
    polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
    polled("N66803", NOW - 3 * HOUR);
    lookedUp("UA2396", "N66803", NOW - 300, SECOND);
  });

  test("every answer names both planes, and asks nothing to do it", async () => {
    const { page } = await expectYes("UA2396", { IAH: "N66801", EWR: "N66803" });
    expect(page).toContain("IAH → EWR on N66801, EWR → MCO on N66803, verified");
    expect(page).not.toMatch(/no aircraft/i);
    expect(lookups).toBe(0);
  });

  test("the leg's own page, APIs and tool say yes", async () => {
    const page = await answer(`UA2396/${scoped(SECOND)}`);
    expect(page).toContain("Yes — UA2396");
    expect(page).toContain("N66803");
    const q = `flight_number=UA2396&date=${scoped(SECOND).replace("?", "&")}`;
    for (const api of ["check-flight", "check-any-flight"]) {
      const body = await jsonOf(app, `/api/${api}?${q}`, HUB);
      expect(body.hasStarlink).toBe(true);
      expect(body.leg.match).toBe("exact");
      expect(body.flights.map((f: { tail_number: string }) => f.tail_number)).toEqual(["N66803"]);
    }
    const args = { flight_number: "UA2396", date: DATE, origin: "EWR", destination: "MCO" };
    expect((await mcpTool(app, HUB, "check_flight", args)).text).toContain("N66803");
    expect(lookups).toBe(0);
  });

  // Both sites look the leg up live, and here find nothing (the fetcher above).
  test("an airline's own tool and API give the leg's stored plane when the lookup finds nothing", async () => {
    starlink("N801AK", "AS");
    starlink("N802AK", "AS");
    polled("N801AK", NOW - 2 * HOUR, ["AS396", FIRST]);
    polled("N802AK", NOW - 3 * HOUR);
    lookedUp("AS396", "N802AK", NOW - 300, SECOND);
    for (const [fn, tail, host, yes] of [
      ["UA2396", "N66803", UA, "Yes! Flight"],
      ["AS396", "N802AK", SITES.alaska.canonicalHost, "Likely yes —"],
    ]) {
      for (const leg of [
        { origin: "EWR", destination: "MCO" },
        { origin: "EWR" },
        { destination: "MCO" },
      ]) {
        const args = { flight_number: fn, date: DATE, ...leg };
        const { text } = await mcpTool(app, host, "check_flight", args);
        expect(text).toContain(`${yes} ${fn} EWR → MCO`);
        expect(text).toContain(tail);
        const q = new URLSearchParams(args);
        const body = await jsonOf(app, `/api/check-flight?${q}`, host);
        expect([body.hasStarlink, body.leg.match]).toEqual([true, "exact"]);
        expect(body.flights.map((f: { tail_number: string }) => f.tail_number)).toEqual([tail]);
      }
    }
    expect(lookups).toBeGreaterThan(0);
  });

  test("a lookup that finds another plane on the leg, or none, outranks the stored one", async () => {
    const args = { flight_number: "UA2396", date: DATE, origin: "EWR", destination: "MCO" };
    addFleet(db, "N66899", "negative", { verifiedWifi: "Viasat", verifiedAt: NOW - 86400 });
    for (const tail of ["N66899", null]) {
      lookedUp("UA2396", "N66803", NOW - 300, SECOND);
      setAssignmentFetcher(async () => [
        {
          tail_number: tail,
          aircraft_model: "Boeing 737-900",
          origin: SECOND.from,
          destination: SECOND.to,
          departure_time: utc(SECOND.dep),
          arrival_time: utc(SECOND.dep) + 3 * HOUR,
        },
      ]);
      const { text } = await mcpTool(app, UA, "check_flight", args);
      expect(text).not.toContain("N66803");
      expect(text).not.toContain("Yes!");
    }
  });

  test("a leg no lookup ever named stays unknown", async () => {
    const args = { flight_number: "UA2396", date: DATE, origin: "MCO", destination: "IAH" };
    const { text } = await mcpTool(app, UA, "check_flight", args);
    expect(text).toContain("We hold no MCO → IAH leg for UA2396");
    expect(text).not.toContain("Yes!");
  });

  test("the first leg's own page still answers from the schedule", async () => {
    const page = await answer(`UA2396/${scoped(FIRST)}`);
    expect(page).toContain("Yes — UA2396");
    expect(page).toContain("N66801");
  });

  test("United's own API and tools name both legs, with no more lookups", async () => {
    const q = `flight_number=UA2396&date=${DATE}`;
    const body = await jsonOf(app, `/api/check-flight?${q}`, UA);
    expect(body.flights.map((f: { tail_number: string }) => f.tail_number)).toEqual([
      "N66801",
      "N66803",
    ]);
    for (const tool of ["check_flight", "predict_flight_starlink"]) {
      const { text } = await mcpTool(app, UA, tool, { flight_number: "UA2396", date: DATE });
      expect(text).toContain("N66801");
      expect(text).toContain("N66803");
    }
    expect(lookups).toBe(0);
  });

  test("the planner confirms the looked-up leg as the flight check does", () => {
    // It offers a flight it has seen fly the leg before.
    starlink("N66805");
    polled("N66805", NOW - 40 * HOUR, ["UA2396", { ...SECOND, dep: "2026-12-25T20:00:00Z" }]);
    for (let day = 1; day <= 12; day++) {
      db.query(
        `INSERT INTO starlink_verification_log (tail_number, flight_number, source, checked_at, has_starlink, wifi_provider, tail_confirmed, airline)
         VALUES ('N66805', 'UA2396', 'united', ?, 1, 'Starlink', 1, 'UA')`
      ).run(NOW - day * 24 * HOUR);
    }
    const reader = createReaderFactory(db)("UA");
    const legs = planItinerary(reader, "EWR", "MCO", {
      maxItineraries: 12,
      maxStops: 0,
      targetDateUnix: utc(`${DATE}T12:00:00Z`),
      storedNo: plannerStoredNo(AIRLINES.UA, reader),
    })
      .flatMap((it) => it.legs)
      .filter((l) => l.flight_number === "UA2396");
    expect(legs.length).toBeGreaterThan(0);
    for (const l of legs) expect(l.confirmed).toBe(true);
  });
});

describe("the schedule and the look-ups each have a say", () => {
  test("both legs in look-ups only", async () => {
    lookedUp("UA2396", "N66801", NOW - 300, FIRST);
    lookedUp("UA2396", "N66803", NOW - 300, SECOND);
    await expectYes("UA2396", { IAH: "N66801", EWR: "N66803" });
  });

  test("a leg the schedule holds is the schedule's, look-up older or newer", async () => {
    starlink("N66805");
    for (const at of [NOW - 5 * HOUR, NOW - 300]) {
      lookedUp("UA2396", "N66805", at, FIRST);
      polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
      await expectNever("UA2396", "N66805");
    }
  });

  test("a sighting older than our read of the plane's own schedule is a swap's leftover", async () => {
    polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
    lookedUp("UA2396", "N66803", NOW - 5 * HOUR, SECOND);
    polled("N66803", NOW - HOUR, ["UA500", { ...SECOND, from: "ORD", to: "DEN" }]);
    await expectNever("UA2396", "N66803");
  });

  test("a later look-up that names another plane for the leg wins", async () => {
    polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
    lookedUp("UA2396", "N66803", NOW - 2 * HOUR, SECOND);
    addFleet(db, "N77001", "negative", { airline: "UA", verifiedWifi: "Viasat", verifiedAt: NOW });
    lookedUp("UA2396", "N77001", NOW - 300, SECOND);
    await expectNever("UA2396", "N66803");
  });

  test("a leg looked up as not Starlink does not undo the other's yes", async () => {
    addFleet(db, "N77001", "negative", { airline: "UA", verifiedWifi: "Viasat", verifiedAt: NOW });
    lookedUp("UA2396", "N77001", NOW - 300, FIRST);
    lookedUp("UA2396", "N66803", NOW - 300, SECOND);
    const { page, check } = await told("UA2396");
    expect(check).toEqual({ EWR: "N66803" });
    expect(page).toContain("N66803");
    const q = `flight_number=UA2396&date=${scoped(FIRST).replace("?", "&")}`;
    expect((await jsonOf(app, `/api/check-any-flight?${q}`, HUB)).hasStarlink).toBe(false);
  });

  test("a listed plane that is not confirmed is never a yes for its leg", async () => {
    addPlane(db, "N66807", null);
    addFleet(db, "N66807", "unknown");
    polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
    lookedUp("UA2396", "N66807", NOW - 300, SECOND);
    const q = `flight_number=UA2396&date=${scoped(SECOND).replace("?", "&")}`;
    const looked = await jsonOf(app, `/api/check-any-flight?${q}`, HUB);
    expect(looked.confidence).not.toBe("verified");
    const page = await answer(`UA2396/${scoped(SECOND)}`);
    expect(page).not.toContain("Yes — UA2396");
    // The same words as when the schedule holds the plane.
    polled("N66807", NOW - 200, ["UA2396", SECOND]);
    const held = await jsonOf(app, `/api/check-any-flight?${q}`, HUB);
    expect(looked.hasStarlink).toBe(held.hasStarlink);
    expect(looked.confidence).toBe(held.confidence);
  });
});

describe("the plane has been moved since", () => {
  const MOVED: Leg = { from: "ORD", to: "DEN", dep: "2026-12-27T20:30:00Z" };
  beforeEach(() => {
    polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
    lookedUp("UA2396", "N66803", NOW - HOUR, SECOND);
  });

  test("a later look-up of another flight at the same hour ends the yes", async () => {
    await expectYes("UA2396", { IAH: "N66801", EWR: "N66803" });
    lookedUp("UA500", "N66803", NOW - 300, MOVED);
    await expectNever("UA2396", "N66803");
    await expectYes("UA500", { ORD: "N66803" });
  });

  test("so it does where neither leg is in the schedule, and in the planner", async () => {
    lookedUp("UA2397", "N66803", NOW - HOUR, { ...SECOND, to: "TPA" });
    lookedUp("UA500", "N66803", NOW - 300, MOVED);
    await expectNever("UA2397", "N66803");
    const reader = createReaderFactory(db)("UA");
    const day = [utc(`${DATE}T00:00:00Z`), utc("2026-12-28T12:00:00Z")] as const;
    expect(reader.getListedSightingsBetween(...day).map((r) => r.flight_number)).toEqual(["UA500"]);
  });

  // It lands in Orlando at 23:00Z, and leaves Newark at 20:00Z.
  for (const [what, l, stays] of [
    [
      "the leg on from where it lands",
      { from: "MCO", to: "DEN", dep: "2026-12-28T00:00:00Z" },
      true,
    ],
    ["one that brings it in", { from: "DEN", to: "EWR", dep: "2026-12-27T15:30:00Z" }, true],
    ["one from elsewhere long after", { ...MOVED, dep: "2026-12-28T04:00:00Z" }, true],
    ["one from elsewhere an hour after", { ...MOVED, dep: "2026-12-28T00:00:00Z" }, false],
    ["one that ends elsewhere just before", { ...MOVED, dep: "2026-12-27T16:00:00Z" }, false],
  ] as const) {
    test(`${what} ${stays ? "leaves" : "ends"} the yes`, async () => {
      lookedUp("UA500", "N66803", NOW - 300, l);
      if (stays) await expectYes("UA2396", { IAH: "N66801", EWR: "N66803" });
      else await expectNever("UA2396", "N66803");
    });
  }

  test("a flight at the same hour whose arrival the feed didn't give ends it too", async () => {
    lookedUp("UA2397", "N66803", NOW - HOUR, { ...SECOND, to: "TPA" });
    db.query("UPDATE flight_assignment_log SET arrival_time = 0 WHERE flight_number = ?").run(
      "UA2397"
    );
    lookedUp("UA500", "N66803", NOW - 300, { ...MOVED, dep: SECOND.dep });
    await expectNever("UA2397", "N66803");
  });

  test("the same departure under a partner's number is not another flight", async () => {
    lookedUp("AS2396", "N66803", NOW - 300, SECOND);
    await expectYes("UA2396", { IAH: "N66801", EWR: "N66803" });
  });

  test("the same flight under a new time is not another flight", async () => {
    lookedUp("UA2396", "N66803", NOW - 300, { ...SECOND, dep: "2026-12-27T21:10:00Z" });
    await expectYes("UA2396", { IAH: "N66801", EWR: "N66803" });
  });
});

describe("awkward days", () => {
  test("a red-eye second leg past midnight belongs to its own local date", async () => {
    const evening: Leg = { from: "SFO", to: "DEN", dep: "2026-12-28T04:00:00Z" };
    const redEye: Leg = { from: "DEN", to: "EWR", dep: "2026-12-28T08:30:00Z" };
    polled("N66801", NOW - 2 * HOUR, ["UA2398", evening]);
    lookedUp("UA2398", "N66803", NOW - 300, redEye);
    const looked = await told("UA2398");
    const nextDay = await told("UA2398", "2026-12-28");
    polled("N66803", NOW - 200, ["UA2398", redEye]);
    const held = await told("UA2398");
    expect(looked.check).toEqual(held.check);
    expect(looked.any).toEqual(held.any);
    expect(nextDay.check).toEqual((await told("UA2398", "2026-12-28")).check);
    expect(Object.values(looked.check)).toContain("N66801");
  });

  test("a leg flown out of the same airport twice is not told twice", async () => {
    polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
    lookedUp("UA2396", "N66803", NOW - 300, SECOND, { ...SECOND, dep: "2026-12-27T20:20:00Z" });
    const { check } = await expectYes("UA2396", { IAH: "N66801", EWR: "N66803" });
    expect(Object.keys(check)).toHaveLength(2);
    const body = await jsonOf(app, `/api/check-flight?flight_number=UA2396&date=${DATE}`, HUB);
    expect(body.flights).toHaveLength(2);
  });

  test("a leg under the operator's spelling in the schedule is held", async () => {
    polled("N66801", NOW - 2 * HOUR, ["SKW5396", SECOND]);
    lookedUp("UA5396", "N66803", NOW - 300, SECOND);
    await expectNever("UA5396", "N66803");
  });

  test("a diverted leg goes by the airport it leaves, not where it is bound", async () => {
    polled("N66801", NOW - 2 * HOUR, ["UA2396", { ...SECOND, to: "TPA" }]);
    lookedUp("UA2396", "N66803", NOW - 300, SECOND);
    await expectNever("UA2396", "N66803");
  });

  describe("a second leg running late", () => {
    const LATE = utc(SECOND.dep) + 2 * HOUR;
    // The schedule still holds the leg after it, so the number has one there.
    const THIRD: Leg = { from: "MCO", to: "DEN", dep: "2026-12-28T01:00:00Z" };
    const legOf = async (l: Leg) => {
      const q = `flight_number=UA2396&date=${scoped(l).replace("?", "&")}`;
      return (await jsonOf(app, `/api/check-any-flight?${q}`, HUB)).hasStarlink;
    };
    beforeEach(() => {
      polled("N66801", NOW - 2 * HOUR, ["UA2396", THIRD]);
    });

    test("a plane looked up since it was due out is on it", async () => {
      lookedUp("UA2396", "N66803", LATE - 300, SECOND);
      clock(LATE);
      expect(await legOf(SECOND)).toBe(true);
      expect(await answer(`UA2396/${scoped(SECOND)}`)).toContain("Yes — UA2396");
    });

    test("one looked up before may have been swapped while it waited", async () => {
      lookedUp("UA2396", "N66803", NOW - 300, SECOND);
      clock(LATE);
      expect(await legOf(SECOND)).not.toBe(true);
    });

    test("once a read shows it gone, it left on that plane, as its page says", async () => {
      lookedUp("UA2396", "N66803", LATE - 300, SECOND);
      noteLeftDepartures(
        db,
        ["UA"],
        [{ ...row("UA2396", SECOND), departed_at: LATE - 600 }],
        LATE - 300,
        "N66803"
      );
      clock(LATE);
      expect(await legOf(SECOND)).toBe(true);
      expect(await answer(`UA2396/${scoped(SECOND)}`)).toMatch(/UA2396.{0,40} had Starlink/);
    });
  });

  test("a leg cancelled since it was looked up is told as cancelled", async () => {
    polled("N66801", NOW - 2 * HOUR, ["UA2396", FIRST]);
    lookedUp("UA2396", "N66803", NOW - HOUR, SECOND);
    noteLookupCancellations(
      db,
      ["UA"],
      "UA2396",
      [{ ...cancelledLeg(SECOND), tail_number: "N66803", cancelled: true }],
      NOW - 300
    );
    const page = await answer(`UA2396/${scoped(SECOND)}`);
    expect(page).toMatch(/cancell?ed/i);
    expect(page).not.toContain("Yes — UA2396");
  });
});

describe("the other airlines and the all-airlines site", () => {
  for (const [code, host, fn, tails, first, second] of [
    [
      "AS",
      SITES.alaska.canonicalHost,
      "AS311",
      ["N801AK", "N803AK"],
      { ...FIRST, from: "SEA", to: "SFO", dep: "2026-12-27T18:00:00Z" },
      { ...SECOND, from: "SFO", to: "SAN", dep: "2026-12-27T23:00:00Z" },
    ],
    [
      "HA",
      SITES.hawaiian.canonicalHost,
      "HA311",
      ["N801HA", "N803HA"],
      { ...FIRST, from: "HNL", to: "OGG", dep: "2026-12-27T18:00:00Z", hours: 1 },
      { ...SECOND, from: "OGG", to: "LAX", dep: "2026-12-27T21:00:00Z", hours: 5 },
    ],
  ] as const) {
    test(`${code}: the looked-up leg reads as it would from the schedule`, async () => {
      for (const t of tails) starlink(t, code);
      const read = async () => ({
        any: (await told(fn, DATE, host)).any,
        site: await answer(`${fn}/${DATE}`, host),
        hub: await answer(`${fn}/${DATE}`, HUB),
      });
      polled(tails[0], NOW - 2 * HOUR, [fn, first]);
      polled(tails[1], NOW - 3 * HOUR);
      lookedUp(fn, tails[1], NOW - 300, second);
      const looked = await read();
      expect(looked.any).toEqual({ [first.from]: tails[0], [second.from]: tails[1] });
      polled(tails[1], NOW - 200, [fn, second]);
      expect(looked).toEqual(await read());
      expect(lookups).toBe(0);
    });
  }
});
