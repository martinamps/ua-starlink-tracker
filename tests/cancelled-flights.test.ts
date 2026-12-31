/**
 * A flight the feed lists as cancelled leaves the stored schedule and is said
 * to be cancelled wherever it is looked up: no plane, no odds. Every other
 * answer of the feed, an empty or failed one included, changes nothing.
 *
 * Seeded on fresh databases with the clock pinned; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { startFlightUpdater } from "../src/api/flight-updater";
import { lookupFlightTailVerdict, setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type FR24ListFlight,
  FlightRadar24API,
  Fr24UnavailableError,
  isCancelled,
  parseUpcomingFlights,
  resetFr24SlotClock,
} from "../src/api/flightradar24-api";
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { noteCancelledLegs, updateFlights } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { placeSiteAircraft } from "../src/database/site-swap";
import { COUNTERS, metrics, normalizeFlightStatus } from "../src/observability/metrics";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = "airlinestarlinktracker.com";
const HOUR = 3600;
const DAY = 86400;
const NOW = utc("2026-12-24T20:00:00Z");
const DATE = "2026-12-24";
const NEXT = "2026-12-25";
const PLANE = "N773YX";
const OTHER = "N746YX";
/** UA3519 EWR-IND, 6:44 PM EST on the 24th. */
const DEP = utc("2026-12-24T23:44:00Z");

const clock = (at: number) => setSystemTime(new Date(at * 1000));

type Leg = Parameters<typeof updateFlights>[2][number];
const leg = (over: Partial<Leg> = {}): Leg => {
  const departure_time = over.departure_time ?? DEP;
  return {
    flight_number: "UA3519",
    departure_airport: "EWR",
    arrival_airport: "IND",
    departure_time,
    arrival_time: departure_time + 2 * HOUR,
    ...over,
  };
};
const off = (over: Partial<Leg> = {}): Leg => leg({ ...over, cancelled: true });

/** A looked-up leg, as the feed's answer to a flight number reads. */
const looked = (over: { [k: string]: unknown } = {}) => {
  const departure_time = (over.departure_time as number | undefined) ?? DEP;
  return {
    origin: "EWR",
    destination: "IND",
    departure_time,
    arrival_time: departure_time + 2 * HOUR,
    tail_number: null,
    aircraft_model: null,
    ...over,
  };
};
type Fetcher = NonNullable<Parameters<typeof setAssignmentFetcher>[0]>;
const answers = (legs: ReturnType<typeof looked>[]) =>
  setAssignmentFetcher((async () => legs) as unknown as Fetcher);

let db: Database;
beforeEach(() => {
  clock(NOW);
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  for (const tail of [PLANE, OTHER]) {
    addPlane(db, tail, "Starlink", { aircraft: "Embraer E175LR" });
    addFleet(db, tail, "confirmed", { aircraftType: "Embraer E175LR", verifiedWifi: "Starlink" });
  }
});
afterEach(() => {
  setAssignmentFetcher(null);
  setSystemTime();
  db.close();
});

const check = (fn = "UA3519", date = DATE, more = "") =>
  jsonOf(createApp(db), `/api/check-flight?flight_number=${fn}&date=${date}${more}`, UA);
const page = async (fn = "UA3519", date = DATE, more = "") =>
  readableText((await bodyOf(createApp(db), `/check-flight/${fn}/${date}${more}`, UA)).text);
const calendar = async (fn = "UA3519", date = DATE) =>
  (await bodyOf(createApp(db), `/cal/${fn}/${date}.ics`, UA)).text.replace(/\r\n /g, "");
const ask = async (name: string, args: Record<string, unknown>) =>
  (await mcpTool(createApp(db), UA, name, args)).text;
const stored = (fn = "UA3519") =>
  db.query("SELECT tail_number FROM upcoming_flights WHERE flight_number = ?").all(fn);

const SAID = "UA3519 EWR → IND on 2026-12-24 is listed as cancelled. Check with United.";

const DOUBT =
  "UA3519 EWR → IND on 2026-12-24 may be cancelled. One plane's schedule says so, but another plane may fly it. Check with United.";

/** Only the plane's own list says so: no plane and no odds, and no firm word either. */
function expectMaybe(body: Record<string, unknown>): void {
  expect(body).toMatchObject({
    hasStarlink: null,
    possibly_cancelled: true,
    cancelled_legs: [{ origin: "EWR", destination: "IND", confirmed: false }],
    flights: [],
    message: DOUBT,
  });
  expect("cancelled" in body).toBe(false);
  expect(JSON.stringify(body)).not.toMatch(/N\d{3}[A-Z]{2}|probability|prediction/);
}

/** Cancelled: said so, and neither a plane nor odds anywhere in the answer. */
function expectCancelled(body: Record<string, unknown>): void {
  expect(body).toMatchObject({ hasStarlink: null, cancelled: true, flights: [], message: SAID });
  const text = JSON.stringify(body);
  expect(text).not.toMatch(/N\d{3}[A-Z]{2}|probability|prediction/);
}

describe("the feed's word", () => {
  const listed = (status: unknown, over: { dep?: number } = {}): FR24ListFlight =>
    ({
      identification: { id: null, row: 1, number: { default: "UA3519" }, callsign: "UA3519" },
      airport: {
        origin: { code: { iata: "EWR", icao: "KEWR" } },
        destination: { code: { iata: "IND", icao: "KIND" } },
      },
      time: {
        scheduled: {
          departure: over.dep ?? DEP,
          arrival: (over.dep ?? DEP) + 2 * HOUR,
        },
        estimated: { departure: null, arrival: null },
        real: { departure: null, arrival: null },
      },
      ...(status === undefined ? {} : { status }),
    }) as unknown as FR24ListFlight;

  test("is read from the bare word or the label, in any case", () => {
    expect(isCancelled({ status: { text: "Canceled" } })).toBe(true);
    expect(isCancelled({ status: { generic: { status: { text: "canceled" } } } })).toBe(true);
    expect(
      isCancelled({ status: { text: "Canceled", generic: { status: { text: "scheduled" } } } })
    ).toBe(true);
  });

  test("anything else, or nothing, is a flight that flies", () => {
    for (const text of [
      "Scheduled",
      "Estimated dep 18:44",
      "Delayed 20:10",
      "Diverted to CMH",
      "diverted",
      "Landed 21:02",
      "Unknown",
      "not canceled",
      "",
      null,
      7,
      {},
    ]) {
      expect(isCancelled({ status: { text } })).toBe(false);
      expect(isCancelled({ status: { generic: { status: { text } } } })).toBe(false);
    }
    expect(isCancelled({})).toBe(false);
    expect(isCancelled({ status: {} })).toBe(false);
  });

  test("a cancelled leg is left out of a plane's list, and marked for the caller that asks", () => {
    const list = [
      listed({ text: "Canceled" }),
      listed({ text: "Scheduled" }, { dep: DEP + DAY }),
      listed({ text: "Diverted" }, { dep: DEP + 2 * DAY }),
      listed(undefined, { dep: DEP + 3 * DAY }),
    ];
    const times = (rows: ReturnType<typeof parseUpcomingFlights>) =>
      rows.map((r) => [(r.departure_time - DEP) / DAY, r.cancelled ?? false]);
    expect(times(parseUpcomingFlights(list, NOW))).toEqual([
      [1, false],
      [2, false],
      [3, false],
    ]);
    expect(times(parseUpcomingFlights(list, NOW, 25, { withCancelled: true }))).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [0, true],
    ]);
  });

  test("each answer counts its words through the normalizer", async () => {
    resetFr24SlotClock();
    const counted: Array<[string, unknown, unknown]> = [];
    const real = metrics.increment;
    metrics.increment = ((name: string, tags: { word?: unknown; type?: unknown }, by = 1) => {
      if (name === COUNTERS.FR24_FLIGHT_STATUS) counted.push([String(tags.word), tags.type, by]);
    }) as typeof real;
    try {
      const api = new FlightRadar24API(async () => ({
        status: 200,
        ok: true,
        body: JSON.stringify({
          result: {
            response: {
              data: [
                // Another day's: beside a running entry of its own it would say nothing.
                listed({ text: "Canceled" }, { dep: DEP - 20 * HOUR }),
                listed({ text: "Estimated dep 18:44" }),
                listed({ text: "Estimated dep 19:44" }),
                listed({ text: "Annulé" }),
                // The two places differ: the word that matters may stand in either.
                listed({
                  text: "Flight annulled 18:44",
                  generic: { status: { text: "scheduled" } },
                }),
                listed(undefined),
              ],
            },
          },
        }),
      }));
      const legs = await api.getFlightAssignments("UA3519", DEP);
      expect(legs.map((l) => l.cancelled ?? false)).toEqual([
        true,
        false,
        false,
        false,
        false,
        false,
      ]);
    } finally {
      metrics.increment = real;
    }
    expect(counted.sort()).toEqual([
      ["canceled", "assignments", 1],
      ["estimated", "assignments", 2],
      ["missing", "assignments", 1],
      ["other", "assignments", 2],
      ["scheduled", "assignments", 1],
    ]);
  });

  test("the metric's words are a closed list", () => {
    expect(normalizeFlightStatus("Canceled")).toBe("canceled");
    expect(normalizeFlightStatus("cancelled")).toBe("cancelled");
    expect(normalizeFlightStatus("surprise")).toBe("other");
    expect(normalizeFlightStatus(null)).toBe("missing");
  });
});

describe("a plane's own list", () => {
  test("a planned flight that is then listed as cancelled is out of the schedule", async () => {
    updateFlights(db, PLANE, [leg()]);
    expect((await check()).hasStarlink).toBe(true);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off(), leg({ flight_number: "UA3600", departure_time: DEP + DAY })]);
    expect(stored()).toEqual([]);
    expectMaybe(await check());
  });

  test("every surface says cancelled, and none offers it or names its plane", async () => {
    updateFlights(db, PLANE, [leg()]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off()]);
    answers([looked({ cancelled: true })]);
    expectCancelled(await check());

    const html = await page();
    expect(html).toContain("listed as cancelled");
    expect(html).toContain("Check with United");
    expect(html).not.toMatch(/Yes, has Starlink|chance of Starlink/);
    expect(html).not.toContain(PLANE);

    const ics = await calendar();
    expect(ics).toMatch(/SUMMARY[^:]*:UA3519 EWR→IND · Listed as cancelled/);
    expect(ics).not.toContain(PLANE);

    const said = await ask("check_flight", { flight_number: "UA3519", date: DATE });
    expect(said).toContain(SAID);
    expect(said).not.toMatch(/N773YX|\d%/);
    const odds = await ask("predict_flight_starlink", { flight_number: "UA3519", date: DATE });
    expect(odds).toContain("listed as cancelled");
    expect(odds).not.toMatch(/N773YX|\d%/);
    expect(await ask("search_starlink_flights", { origin: "EWR" })).not.toContain("UA3519");

    const hub = await jsonOf(
      createApp(db),
      `/api/check-any-flight?flight_number=UA3519&date=${DATE}`,
      HUB
    );
    expect(hub).toMatchObject({ hasStarlink: null, cancelled: true, flights: [], reason: SAID });
    expect(JSON.stringify(hub)).not.toMatch(/N773YX/);
  });

  test("until a lookup settles it, every surface says only that it may be, with no plane", async () => {
    updateFlights(db, PLANE, [leg()]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off()]);
    const hub = await jsonOf(
      createApp(db),
      `/api/check-any-flight?flight_number=UA3519&date=${DATE}`,
      HUB
    );
    expect(hub).toMatchObject({ hasStarlink: null, possibly_cancelled: true, reason: DOUBT });
    expect("cancelled" in hub).toBe(false);
    const html = await page();
    expect(html).toContain("UA3519 EWR → IND on Dec 24 may be cancelled");
    const ics = await calendar();
    expect(ics).toMatch(/SUMMARY[^:]*:UA3519 EWR→IND · May be cancelled/);
    const said = await ask("check_flight", { flight_number: "UA3519", date: DATE });
    expect(said).toContain(DOUBT);
    const odds = await ask("predict_flight_starlink", { flight_number: "UA3519", date: DATE });
    expect(odds).toContain("may be cancelled");
    const shown = html.replace(/<style[\s\S]*?<\/style>/g, "");
    for (const text of [JSON.stringify(hub), shown, ics, said, odds]) {
      expect(text).not.toMatch(/listed as cancelled|N773YX|has Starlink \(|chance of|\d% /i);
    }
    clock(DEP + 3 * DAY);
    expect(await page()).toContain("UA3519 EWR → IND on Dec 24 may have been cancelled");
    expect(await calendar()).toContain("May be cancelled");
  });

  test("a list that is cancelled legs alone empties the plane's schedule", async () => {
    const back = leg({
      flight_number: "UA3520",
      departure_airport: "IND",
      arrival_airport: "EWR",
      departure_time: DEP + 3 * HOUR,
    });
    updateFlights(db, PLANE, [leg(), back]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off(), { ...back, cancelled: true }]);
    expect(db.query("SELECT * FROM upcoming_flights").all()).toEqual([]);
    expectMaybe(await check());
    expect((await check("UA3520")).possibly_cancelled).toBe(true);
  });

  test("a leg cancelled on one date still flies the next", async () => {
    updateFlights(db, PLANE, [leg(), leg({ departure_time: DEP + DAY })]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off(), leg({ departure_time: DEP + DAY })]);
    expectMaybe(await check());
    const next = await check("UA3519", NEXT);
    expect(next.hasStarlink).toBe(true);
    expect("cancelled" in next || "cancelled_legs" in next).toBe(false);
  });

  test("reinstated, it comes back with its plane", async () => {
    updateFlights(db, PLANE, [leg()]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off()]);
    clock(NOW + 2 * HOUR);
    updateFlights(db, PLANE, [leg()]);
    const body = await check();
    expect(body.hasStarlink).toBe(true);
    expect(body.flights[0].tail_number).toBe(PLANE);
    expect("cancelled" in body).toBe(false);
    expect(await calendar()).toContain(PLANE);
  });

  test("listed as cancelled and as flying in one answer, it flies", async () => {
    updateFlights(db, PLANE, [off(), leg()]);
    expect((await check()).hasStarlink).toBe(true);
  });

  test("moved to another plane since, the old plane's cancelled entry says nothing", async () => {
    updateFlights(db, PLANE, [leg()]);
    clock(NOW + HOUR);
    updateFlights(db, OTHER, [leg()]);
    clock(NOW + 2 * HOUR);
    updateFlights(db, PLANE, [off()]);
    const body = await check();
    expect(body.hasStarlink).toBe(true);
    expect(body.flights.map((f: { tail_number: string }) => f.tail_number)).toEqual([OTHER]);
  });

  test("one stored under the operator's callsign is the same flight", async () => {
    updateFlights(db, PLANE, [leg({ flight_number: "RPA3519" })]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off({ flight_number: "UA3519" })]);
    expect(stored("RPA3519")).toEqual([]);
    expectMaybe(await check());
  });

  test("an empty list, or none, is no cancellation", async () => {
    updateFlights(db, PLANE, [leg()]);
    clock(NOW + HOUR);
    noteCancelledLegs(db, PLANE, []);
    updateFlights(db, PLANE, []);
    expect("cancelled" in (await check())).toBe(false);
    expect(db.query("SELECT * FROM cancelled_departures").all()).toEqual([]);
  });

  test("a flight stored and logged as flown before is taken back once its past leg reads cancelled", async () => {
    updateFlights(db, PLANE, [leg()]);
    clock(DEP + 3 * HOUR);
    // Before the change the time alone counted it: the next read archived it.
    updateFlights(db, PLANE, [leg({ flight_number: "UA3600", departure_time: DEP + DAY })]);
    const flown = () => db.query("SELECT * FROM departure_log WHERE airport = 'EWR'").all().length;
    expect(flown()).toBe(1);
    noteCancelledLegs(db, PLANE, [off()]);
    expect(flown()).toBe(0);
    expect((await check()).possibly_cancelled).toBe(true);
  });
});

describe("the updater", () => {
  const listed = (dep: number, text: string) => ({
    identification: { id: null, row: 1, number: { default: "UA3519" }, callsign: "UA3519" },
    airport: {
      origin: { code: { iata: "EWR", icao: "KEWR" } },
      destination: { code: { iata: "IND", icao: "KIND" } },
    },
    time: {
      scheduled: { departure: dep, arrival: dep + 2 * HOUR },
      estimated: { departure: null, arrival: null },
      real: { departure: null, arrival: null },
    },
    status: { text },
  });
  /** One tick, the vendor's list standing in; the answer goes through the real parse. */
  async function poll(list: ReturnType<typeof listed>[] | Error) {
    db.run("UPDATE starlink_planes SET last_flight_check = 0 WHERE TailNumber = ?", [PLANE]);
    db.run("UPDATE starlink_planes SET last_flight_check = 9e9 WHERE TailNumber <> ?", [PLANE]);
    resetFr24SlotClock();
    const real = new FlightRadar24API(async () => ({
      status: 200,
      ok: true,
      body: JSON.stringify({ result: { response: { data: list } } }),
    }));
    const handle = startFlightUpdater(db, {
      api: {
        getUpcomingFlights: async (tail: string, opts: object) => {
          if (list instanceof Error) throw list;
          return real.getUpcomingFlights(tail, opts);
        },
      } as Pick<FlightRadar24API, "getUpcomingFlights">,
    });
    try {
      await handle?.tick();
    } finally {
      handle?.stop();
    }
  }

  test("takes a cancelled flight out from the feed's own answer", async () => {
    await poll([listed(DEP, "Scheduled")]);
    expect((await check()).hasStarlink).toBe(true);
    clock(NOW + HOUR);
    await poll([listed(DEP, "Canceled")]);
    expectMaybe(await check());
  });

  test("an empty answer and a failed one leave the flight as it was", async () => {
    await poll([listed(DEP, "Scheduled")]);
    for (const answer of [[], new Error("FlightRadar24 API error: 500")]) {
      clock(NOW + HOUR);
      await poll(answer);
      const body = await check();
      expect(body.hasStarlink).toBe(true);
      expect("cancelled" in body).toBe(false);
    }
  });

  test("a flight cancelled yesterday does not empty today's schedule", async () => {
    await poll([listed(DEP, "Scheduled"), listed(DEP + DAY, "Scheduled")]);
    clock(DEP + 6 * HOUR);
    await poll([listed(DEP, "Canceled")]);
    expect((await check()).possibly_cancelled).toBe(true);
    expect((await check("UA3519", NEXT)).hasStarlink).toBe(true);
  });
});

describe("a lookup of the flight number", () => {
  test("marks a flight we hold no plane for, and lifts the mark when it flies again", async () => {
    answers([looked({ cancelled: true })]);
    expectCancelled(await check());
    clock(NOW + 2 * HOUR);
    answers([looked({ tail_number: "N77296", aircraft_model: "Boeing 737-800" })]);
    const body = await check();
    expect("cancelled" in body).toBe(false);
    expect(body.message ?? "").not.toContain("cancelled");
  });

  test("no answer, a failed one and a short one lift and set nothing", async () => {
    answers([looked({ cancelled: true })]);
    await check();
    clock(NOW + 2 * HOUR);
    answers([]);
    expectCancelled(await check());
    setAssignmentFetcher(async () => {
      throw new Fr24UnavailableError("FR24 assignments error: 429");
    });
    expectCancelled(await check());

    expect("cancelled" in (await check("UA3521"))).toBe(false);
  });

  test("beside a flying entry of the same departure, a cancelled one is no cancellation", async () => {
    answers([looked({ cancelled: true }), looked({ tail_number: "N77296" })]);
    expect("cancelled" in (await check())).toBe(false);
  });
});

describe("moved past midnight, then cancelled, before its plane is read again", () => {
  const LATE = utc("2026-12-25T04:30:00Z");
  /** 11:30 PM on the 24th by the plane's list; 12:30 AM on the 25th and off by a lookup. */
  beforeEach(async () => {
    updateFlights(db, PLANE, [leg({ departure_time: LATE })]);
    expect((await check()).hasStarlink).toBe(true);
    clock(NOW + HOUR);
    answers([looked({ departure_time: LATE + HOUR, cancelled: true })]);
    await check("UA3519", NEXT);
  });

  test("no surface still promises the plane on either date", async () => {
    expect(stored()).toEqual([]);
    for (const date of [DATE, NEXT]) {
      const body = await check("UA3519", date);
      expect(body.hasStarlink, date).not.toBe(true);
      expect(JSON.stringify(body), date).not.toContain(PLANE);
      expect(await page("UA3519", date), date).not.toMatch(/Yes, has Starlink|N773YX/);
      expect(await calendar("UA3519", date), date).not.toContain("✅");
      const said = await ask("check_flight", { flight_number: "UA3519", date });
      expect(said, date).not.toContain(PLANE);
    }
    const hub = `/api/check-any-flight?flight_number=UA3519&date=${DATE}`;
    expect((await jsonOf(createApp(db), hub, HUB)).hasStarlink).not.toBe(true);
    expect(await ask("search_starlink_flights", { origin: "EWR" })).not.toContain("UA3519");
    for (const more of ["", `&date=${DATE}`]) {
      const list = `/api/route-flights?origin=EWR&destination=IND${more}`;
      expect(JSON.stringify(await jsonOf(createApp(db), list, UA)), more).not.toContain(PLANE);
    }
  });

  test("the day after's flight keeps its plane", async () => {
    updateFlights(db, OTHER, [leg({ departure_time: LATE + DAY })]);
    answers([looked({ departure_time: LATE + HOUR, cancelled: true })]);
    await check("UA3519", NEXT);
    expect(stored()).toEqual([{ tail_number: OTHER }]);
  });
});

describe("cancelled, listed again after midnight, then moved on", () => {
  // 11:30 PM on the 24th is off. The flight is listed anew for 12:30 AM on the
  // 25th, and the plane's list has it so when a lookup finds it moved again.
  const OFF = utc("2026-12-25T04:30:00Z");
  const AGAIN = OFF + HOUR;

  for (const hours of [8, 10]) {
    test(`${hours} hours after the cancelled time, it keeps its plane until the next reading`, async () => {
      updateFlights(db, PLANE, [leg({ departure_time: AGAIN })]);
      clock(NOW + HOUR);
      const moved = OFF + hours * HOUR;
      answers([
        looked({ departure_time: OFF, cancelled: true }),
        looked({ departure_time: moved }),
      ]);
      await check("UA3519", DATE);
      expect(stored()).toEqual([{ tail_number: PLANE }]);
      expect((await check("UA3519", NEXT)).hasStarlink).toBe(true);
      expect(await page("UA3519", NEXT)).toContain("Yes — UA3519 on Dec 25 has Starlink (N773YX");
      expect(await ask("search_starlink_flights", { origin: "EWR" })).toContain("UA3519");

      updateFlights(db, PLANE, [leg({ departure_time: moved })]);
      expect((await check("UA3519", NEXT)).hasStarlink).toBe(true);
      expect((await check("UA3519", DATE)).hasStarlink).not.toBe(true);
    });
  }
});

describe("one leg cancelled of a number with several", () => {
  const second = () =>
    leg({
      departure_airport: "IND",
      arrival_airport: "DEN",
      departure_time: DEP + 3 * HOUR,
    });
  beforeEach(() => {
    updateFlights(db, PLANE, [leg(), second()]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off(), second()]);
  });

  test("the number answers for the leg that flies and names the cancelled one", async () => {
    const body = await check();
    expect(body.hasStarlink).toBe(true);
    expect("cancelled" in body).toBe(false);
    expect(body.flights).toHaveLength(1);
    expect(body.flights[0].departure_airport).toBe("IND");
    expect(body.cancelled_legs).toMatchObject([{ origin: "EWR", destination: "IND" }]);
    const said = await ask("check_flight", { flight_number: "UA3519", date: DATE });
    expect(said).toContain("Its EWR → IND leg may be cancelled. Check with United.");
    expect(await page()).toContain("EWR → IND may be cancelled");
    const ics = await calendar();
    expect(ics).toContain("Its EWR → IND leg may be cancelled.");
    // The title names the cancelled leg as that, not as one we can't answer.
    expect(ics).toMatch(
      /SUMMARY[^:]*:UA3519 · Starlink ✅ IND→DEN\\, EWR→IND may be cancelled · N773YX/
    );
  });

  test("asked about by its airports, each leg has its own answer", async () => {
    const at = "&origin=EWR&destination=IND";
    expect(await check("UA3519", DATE, at)).toMatchObject({
      hasStarlink: null,
      possibly_cancelled: true,
      flights: [],
    });
    const flies = await check("UA3519", DATE, "&origin=IND&destination=DEN");
    expect(flies.hasStarlink).toBe(true);
    expect("cancelled" in flies).toBe(false);
  });
});

describe("after the date", () => {
  beforeEach(() => {
    updateFlights(db, PLANE, [leg()]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [off()]);
    answers([looked({ cancelled: true })]);
    return check();
  });

  test.each([
    ["the day after", DAY],
    ["three days on", 3 * DAY],
  ])("%s it is still a cancelled flight, never one that flew", async (_, later) => {
    clock(NOW + later);
    const html = await page();
    expect(html).toContain("was listed as cancelled");
    expect(html).not.toMatch(/Were you on it|N773YX|had a Starlink plane|was assigned/);
    const ics = await calendar();
    expect(ics).toContain("Listed as cancelled");
    expect(ics).not.toMatch(/Flown|N773YX/);
    expect((await check()).cancelled).toBe(true);
  });
});

test("after the date, a number that flew one leg is told by that leg, with the cancelled one beside it", async () => {
  const flew = leg({
    departure_airport: "IND",
    arrival_airport: "DEN",
    departure_time: DEP + 3 * HOUR,
  });
  updateFlights(db, PLANE, [leg(), flew]);
  clock(NOW + HOUR);
  updateFlights(db, PLANE, [off(), flew]);
  clock(DEP + 3 * DAY);
  const html = await page();
  expect(html).toContain("UA3519 IND → DEN on Dec 24");
  expect(html).toContain("The EWR → IND leg may have been cancelled that day.");
  expect(html).not.toContain("may also have flown");
  const body = await check();
  expect("cancelled" in body).toBe(false);
  expect(body.cancelled_legs).toMatchObject([{ origin: "EWR", destination: "IND" }]);
  // Past the log's week the flown record alone holds the leg that flew.
  clock(DEP + 12 * DAY);
  pruneAssignmentLog(db, DEP + 12 * DAY);
  expect(await page()).toContain("The EWR → IND leg may have been cancelled that day.");
  expect("cancelled" in (await check())).toBe(false);
});

/**
 * An old cancelled entry against newer word that the flight runs. Each case
 * goes on past the landing, and past the week that the log keeps: a plane's
 * list holds the old entry that long.
 */
describe("a flight that ran never reads as cancelled", () => {
  type E = { dep?: number; status?: string; left?: number; landed?: number; reg?: string | null };
  const entry = (e: E = {}) => {
    const dep = e.dep ?? DEP;
    return {
      identification: { id: null, row: 1, number: { default: "UA3519" }, callsign: "RPA3519" },
      airport: {
        origin: { code: { iata: "EWR", icao: "KEWR" } },
        destination: { code: { iata: "IND", icao: "KIND" } },
      },
      aircraft: e.reg ? { registration: e.reg, model: { text: "Embraer E175LR" } } : null,
      time: {
        scheduled: { departure: dep, arrival: dep + 2 * HOUR },
        estimated: { departure: null, arrival: null },
        real: { departure: e.left ?? null, arrival: e.landed ?? null },
      },
      status: { text: e.status ?? "Scheduled" },
    };
  };
  const old = entry({ status: "Canceled", reg: PLANE });
  const ahead = (days: number) => entry({ dep: DEP + days * DAY });
  const feed = (data: unknown[]) =>
    new FlightRadar24API(async () => ({
      status: 200,
      ok: true,
      body: JSON.stringify({ result: { response: { data } } }),
    }));
  async function poll(tail: string, ...data: unknown[]) {
    db.run("UPDATE starlink_planes SET last_flight_check = 0 WHERE TailNumber = ?", [tail]);
    db.run("UPDATE starlink_planes SET last_flight_check = 9e9 WHERE TailNumber <> ?", [tail]);
    resetFr24SlotClock();
    const handle = startFlightUpdater(db, { api: feed(data) });
    try {
      await handle?.tick();
    } finally {
      handle?.stop();
    }
  }
  const lookup = (...data: unknown[]) =>
    setAssignmentFetcher((async (fn: string, at: number) => {
      resetFr24SlotClock();
      return feed(data).getFlightAssignments(fn, at);
    }) as unknown as Fetcher);
  const hub = (date = DATE) =>
    jsonOf(createApp(db), `/api/check-any-flight?flight_number=UA3519&date=${date}`, HUB);
  const says = (body: Record<string, unknown>) =>
    "cancelled" in body ? "cancelled" : "possibly_cancelled" in body ? "possibly" : "runs";
  const flown = () => db.query("SELECT 1 FROM departure_log WHERE airport = 'EWR'").all().length;
  /** Past the date, and past the log's week with each plane read once more. */
  async function staysFlown(date: string, plane: string, ...readAgain: string[]) {
    clock(DEP + 3 * DAY);
    expect(await calendar("UA3519", date)).toMatch(
      new RegExp(`SUMMARY[^:]*:Flown: UA3519 EWR→IND · Starlink ✅ ${plane}`)
    );
    clock(DEP + 9 * DAY);
    pruneAssignmentLog(db, DEP + 9 * DAY);
    for (const tail of readAgain) await poll(tail, old, ahead(10));
    expect(await calendar("UA3519", date)).toContain(
      `Flown: UA3519 EWR→IND · Starlink ✅ ${plane}`
    );
    expect(await page("UA3519", date)).not.toMatch(/cancelled/);
  }

  test.each([
    ["at its own time", 0, DATE],
    ["two hours later", 2 * HOUR, DATE],
    ["after midnight", 6 * HOUR, NEXT],
  ])("listed beside its old cancelled entry, %s", async (_, later, date) => {
    const at = DEP + later;
    await poll(PLANE, entry());
    clock(NOW + HOUR);
    await poll(PLANE, old, entry({ dep: at }), ahead(2));
    expect(says(await check("UA3519", date))).toBe("runs");
    clock(at + HOUR);
    await poll(PLANE, old, entry({ dep: at, left: at + 60 }), ahead(2));
    expect(flown()).toBe(1);
    // Landed, with and without the time it left.
    for (const left of [at + 60, undefined]) {
      clock(at + (left ? 3 : 4) * HOUR);
      await poll(PLANE, old, entry({ dep: at, left, landed: left && at + 2 * HOUR }), ahead(2));
      expect(says(await check("UA3519", date))).toBe("runs");
      expect(says(await hub(DATE))).toBe("runs");
      expect(flown()).toBe(1);
    }
    expect(db.query("SELECT * FROM cancelled_departures").all()).toEqual([]);
    await staysFlown(date, PLANE, PLANE);
  });

  test("read as cancelled first, and retimed past midnight by the next read", async () => {
    await poll(PLANE, entry());
    clock(NOW + HOUR);
    await poll(PLANE, old, ahead(2));
    expect(says(await hub())).toBe("possibly");
    clock(NOW + 2 * HOUR);
    await poll(PLANE, entry({ dep: DEP + 6 * HOUR }), ahead(2));
    expect(says(await hub())).toBe("runs");
    expect((await check("UA3519", NEXT)).hasStarlink).toBe(true);
  });

  test("gone to another plane that we follow", async () => {
    await poll(PLANE, entry());
    clock(NOW + HOUR);
    await poll(PLANE, old, ahead(1));
    await poll(OTHER, entry());
    clock(NOW + 4 * HOUR);
    await poll(PLANE, old, ahead(1));
    expect((await check()).flights[0].tail_number).toBe(OTHER);
    clock(DEP + HOUR);
    await poll(OTHER, entry({ left: DEP + 60 }));
    clock(DEP + 5 * HOUR);
    await poll(PLANE, old, ahead(1));
    expect(says(await check())).toBe("runs");
    await staysFlown(DATE, OTHER, PLANE);
  });

  test("back on with no plane named yet, by a lookup", async () => {
    await poll(PLANE, entry());
    clock(NOW + HOUR);
    await poll(PLANE, old, ahead(1));
    lookup(old, entry());
    expect(says(await check())).toBe("runs");
    clock(NOW + 4 * HOUR);
    await poll(PLANE, old, ahead(1));
    expect(says(await hub())).toBe("runs");
    expect(await calendar()).not.toContain("ancelled");
    clock(DEP + 5 * HOUR);
    await poll(PLANE, old, ahead(1));
    expect(says(await hub())).toBe("runs");
  });

  test("taken off its plane by a lookup before the old entry is first read", async () => {
    await poll(PLANE, entry());
    clock(NOW + HOUR);
    lookup(entry({ reg: "N12345" }));
    const reader = createReaderFactory(db)("UA");
    const day = utc("2026-12-24T00:00:00Z");
    await lookupFlightTailVerdict(reader, "UA3519", DATE, day, day + DAY + 12 * HOUR);
    // The withdrawal alone has to tell it, as where the lookup names no plane.
    db.run("DELETE FROM flight_assignment_log WHERE tail_number = 'N12345'");
    clock(NOW + 4 * HOUR);
    await poll(PLANE, old, ahead(1));
    expect(says(await hub())).toBe("runs");
    expect((await hub()).flights).toEqual([]);
  });

  test("with a real departure time, whatever its word", async () => {
    await poll(PLANE, entry());
    clock(DEP + HOUR);
    await poll(PLANE, entry({ status: "Canceled", left: DEP + 60 }), ahead(1));
    expect((await check()).hasStarlink).toBe(true);
    clock(DEP + 3 * HOUR);
    const over = entry({ status: "Canceled", left: DEP + 60, landed: DEP + 2 * HOUR, reg: PLANE });
    await poll(PLANE, over, ahead(1));
    lookup(over);
    expect(says(await check())).toBe("runs");
    expect(flown()).toBe(1);
    await staysFlown(DATE, PLANE);
  });

  test("put back on its plane and cancelled again, it is cancelled again", async () => {
    await poll(PLANE, entry());
    for (const [hours, list, word] of [
      [1, [old], "possibly"],
      [2, [old, entry()], "runs"],
      [3, [old], "possibly"],
    ] as const) {
      clock(NOW + hours * HOUR);
      await poll(PLANE, ...list, ahead(1));
      expect(says(await hub())).toBe(word);
    }
  });

  test("the calendar's number and date rise with every change, so an app takes each", async () => {
    const event = async () => {
      const ics = await calendar();
      return {
        says: ics.match(/SUMMARY[^:]*:(.*)/)?.[1] ?? "",
        sequence: Number(ics.match(/SEQUENCE:(\d+)/)?.[1]),
        modified: ics.match(/LAST-MODIFIED:(\w+)/)?.[1] ?? "",
      };
    };
    await poll(PLANE, entry());
    const seen = [await event()];
    const step = async (at: number, act: () => Promise<unknown>) => {
      clock(at);
      await act();
      seen.push(await event());
      // Read again with nothing new, nothing moves.
      clock(at + 600);
      expect(await event()).toEqual(seen[seen.length - 1]);
    };
    await step(NOW + HOUR, () => poll(OTHER, entry()));
    await step(NOW + 2 * HOUR, () => poll(OTHER, old, ahead(1)));
    await step(NOW + 3 * HOUR, () => {
      lookup(old);
      return check();
    });
    await step(NOW + 4 * HOUR, () => poll(OTHER, entry()));
    await step(DEP + 3 * DAY, async () => {});
    expect(seen.map((e) => e.says.trim())).toEqual([
      expect.stringContaining("Starlink ✅ N773YX"),
      expect.stringMatching(/^Swapped: .*N746YX/),
      "UA3519 EWR→IND · May be cancelled",
      "UA3519 EWR→IND · Listed as cancelled",
      expect.stringMatching(/^Swapped: .*N746YX/),
      expect.stringMatching(/^Flown: .*N746YX/),
    ]);
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i].sequence).toBeGreaterThan(seen[i - 1].sequence);
      expect(seen[i].modified > seen[i - 1].modified).toBe(true);
    }
  });

  test("retimed past midnight to a plane we don't follow, as a lookup then a page has it", async () => {
    await poll(PLANE, entry());
    clock(NOW + HOUR);
    lookup(entry({ dep: DEP + 6 * HOUR, reg: "N12345" }));
    await check("UA3519", NEXT);
    clock(NOW + 4 * HOUR);
    await poll(PLANE, old, ahead(2));
    for (const date of [DATE, NEXT]) expect(says(await hub(date))).toBe("runs");
    expect(await calendar()).not.toContain("ancelled");
    expect(JSON.stringify(await hub())).not.toContain(PLANE);
    clock(DEP + 3 * DAY);
    await poll(PLANE, old, ahead(4));
    expect(await calendar()).not.toMatch(/ancelled|Flown/);
  });

  test("on another plane by the airline's own site, whose word on it we don't log", async () => {
    await poll(PLANE, entry());
    clock(NOW + HOUR);
    placeSiteAircraft(db, "UA", leg(), "N12345", "test", { putOn: false });
    clock(NOW + 4 * HOUR);
    await poll(PLANE, old, ahead(1));
    expect(says(await hub())).toBe("runs");
    expect((await hub()).flights).toEqual([]);
  });

  test("past already when a plane that we never had on it lists it", async () => {
    await poll(OTHER, entry({ dep: DEP + DAY }));
    clock(DEP + 5 * HOUR);
    await poll(PLANE, old, ahead(1));
    expect(db.query("SELECT * FROM cancelled_departures").all()).toEqual([]);
  });

  test("an Alaska number on a Hawaiian plane, put back on by that plane's own list", async () => {
    const TAIL = "N380HA";
    addPlane(db, TAIL, "Starlink", { airline: "HA", aircraft: "Airbus A330-200" });
    addFleet(db, TAIL, "confirmed", {
      airline: "HA",
      aircraftType: "Airbus A330-200",
      verifiedWifi: "Starlink",
    });
    const as832 = (e: E = {}) => ({
      ...entry(e),
      identification: { id: null, row: 1, number: { default: "AS832" }, callsign: "ASA832" },
    });
    const onAlaska = () =>
      jsonOf(
        createApp(db),
        `/api/check-flight?flight_number=AS832&date=${DATE}`,
        SITES.alaska.canonicalHost
      );
    const tool = async () =>
      (
        await mcpTool(createApp(db), SITES.alaska.canonicalHost, "predict_flight_starlink", {
          flight_number: "AS832",
          date: DATE,
        })
      ).text;
    await poll(TAIL, as832());
    expect((await onAlaska()).hasStarlink).toBe(true);
    expect(await tool()).not.toContain("cancelled");
    clock(NOW + HOUR);
    await poll(TAIL, as832({ status: "Canceled" }), as832({ dep: DEP + DAY }));
    expect(says(await onAlaska())).toBe("possibly");
    clock(NOW + 2 * HOUR);
    lookup(as832({ status: "Canceled" }));
    // The stored answer is asked again, a lookup of the day after settling this one.
    await jsonOf(
      createApp(db),
      "/api/check-flight?flight_number=AS832&date=2026-12-26",
      SITES.alaska.canonicalHost
    );
    expect(says(await onAlaska())).toBe("cancelled");
    expect(await tool()).toContain("is listed as cancelled, so there are no odds to give");
    clock(NOW + 3 * HOUR);
    await poll(TAIL, as832(), as832({ dep: DEP + DAY }));
    const back = await onAlaska();
    expect(says(back)).toBe("runs");
    expect(back.hasStarlink).toBe(true);
    expect(JSON.stringify(back)).not.toContain("ancelled");
  });
});

describe("a cancellation that is there is told", () => {
  const slot = (dep = DEP) => looked({ departure_time: dep, tail_number: PLANE });

  test("by an answer that a lookup, still cached, named the plane for", async () => {
    answers([slot()]);
    expect((await check()).hasStarlink).toBe(true);
    clock(NOW + 600);
    updateFlights(db, PLANE, [off(), leg({ departure_time: DEP + DAY })]);
    clock(NOW + 1200);
    expectMaybe(await check());
    const scoped = await check("UA3519", DATE, "&origin=EWR&destination=IND");
    expect(scoped).toMatchObject({ hasStarlink: null, possibly_cancelled: true, flights: [] });
    expect(JSON.stringify(scoped)).not.toContain(PLANE);
  });

  test("after the plane's list had first put it on another flight", async () => {
    updateFlights(db, PLANE, [leg()]);
    clock(NOW + HOUR);
    updateFlights(db, PLANE, [
      leg({ flight_number: "UA4000", departure_airport: "ORD", departure_time: DEP + HOUR }),
    ]);
    clock(NOW + 2 * HOUR);
    updateFlights(db, PLANE, [off(), leg({ departure_time: DEP + DAY })]);
    expect(await calendar()).toContain("May be cancelled");
  });

  test("in the present tense until the date is over at its airport", async () => {
    updateFlights(db, PLANE, [leg()]);
    updateFlights(db, PLANE, [off(), leg({ departure_time: DEP + DAY })]);
    // 8 PM in Newark on the 24th, and the 25th by UTC.
    clock(utc("2026-12-25T01:00:00Z"));
    setAssignmentFetcher(async () => []);
    expect((await check()).message).toBe(DOUBT);
    clock(utc("2026-12-25T06:00:00Z"));
    expect((await check()).message).toContain("may have been cancelled");
    // The live calendar keeps its words until the final event, which has a higher number.
    expect(await calendar()).not.toContain("may have been");
    clock(DEP + 3 * DAY);
    expect(await calendar()).toContain("may have been cancelled");
  });
});

describe("trips and routes", () => {
  /** Six evenings of each flight, so both are regulars of the route. */
  function history() {
    const log = db.query(
      `INSERT INTO flight_assignment_log
         (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
          starlink, departure_time, arrival_time, first_seen, last_seen)
       VALUES ('UA', ?, ?, 'EWR', 'IND', ?, 1, ?, ?, ?, ?)`
    );
    const route = db.query(
      `INSERT OR REPLACE INTO flight_routes
         (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, 'EWR', 'IND', ?, ?, ?, 12)`
    );
    for (const l of both().slice(0, 2)) {
      route.run(l.flight_number, 2 * HOUR, NOW - 30 * DAY, NOW - HOUR);
      for (let d = 1; d <= 6; d++) {
        const at = l.departure_time - d * DAY;
        const day = departureLocalDate("EWR", at);
        log.run(l.flight_number, day, PLANE, at, at + 2 * HOUR, at - DAY, at - HOUR);
      }
    }
  }
  const both = () => [
    leg(),
    leg({ flight_number: "UA3521", departure_time: DEP - 2 * HOUR }),
    leg({ departure_time: DEP + DAY }),
  ];
  const board = async (date?: string) =>
    (
      await jsonOf(
        createApp(db),
        `/api/route-flights?origin=EWR&destination=IND${date ? `&date=${date}` : ""}`,
        UA
      )
    ).flights as Array<{
      flight_number: string;
      assignment: { tail_number?: string; date?: string } | null;
    }>;
  const numbers = async (date?: string) => (await board(date)).map((f) => f.flight_number).sort();
  const trip = async (date: string) =>
    JSON.stringify(
      await jsonOf(createApp(db), `/api/plan-route?origin=EWR&destination=IND&date=${date}`, UA)
    );
  beforeEach(() => {
    history();
    updateFlights(db, PLANE, both());
  });

  test("both are offered while both are planned", async () => {
    expect(await numbers(DATE)).toEqual(["UA3519", "UA3521"]);
    expect(await trip(DATE)).toContain("UA3519");
  });

  test("a cancelled one is on neither the day's list nor its trips, and is back the next day", async () => {
    clock(NOW + 60);
    updateFlights(db, PLANE, [off(), ...both().slice(1)]);
    expect(await numbers(DATE)).toEqual(["UA3521"]);
    expect(await trip(DATE)).not.toContain("UA3519");
    expect(await numbers(NEXT)).toContain("UA3519");
    expect(await trip(NEXT)).toContain("UA3519");
    const said = await ask("plan_starlink_itinerary", {
      origin: "EWR",
      destination: "IND",
      date: DATE,
    });
    expect(said).not.toContain("UA3519");
    // The list with no date is about the number: its next departure is tomorrow's.
    const undated = (await board()).find((f) => f.flight_number === "UA3519");
    expect(undated?.assignment).toMatchObject({ date: NEXT, tail_number: PLANE });
    const plan = await bodyOf(createApp(db), "/route-planner?origin=EWR&destination=IND", UA);
    expect(plan.text).toContain("Fri Dec 25 only: Starlink");
    expect(plan.text.match(/Thu Dec 24 only: Starlink/g)).toHaveLength(1);
  });

  test("one leg of a connection cancelled, the trip through it is not offered", async () => {
    const hop = (d: number) =>
      leg({
        flight_number: "UA3700",
        departure_airport: "IND",
        arrival_airport: "DEN",
        departure_time: DEP + 4 * HOUR + d * DAY,
        arrival_time: DEP + 7 * HOUR + d * DAY,
      });
    updateFlights(db, OTHER, [hop(0), hop(1)]);
    const through = async (date: string) =>
      JSON.stringify(
        await jsonOf(createApp(db), `/api/plan-route?origin=EWR&destination=DEN&date=${date}`, UA)
      );
    expect(await through(DATE)).toContain("UA3700");
    clock(NOW + 60);
    updateFlights(db, OTHER, [{ ...hop(0), cancelled: true }, hop(1)]);
    expect(await through(DATE)).not.toContain("UA3700");
    expect(await through(NEXT)).toContain("UA3700");
  });
});
