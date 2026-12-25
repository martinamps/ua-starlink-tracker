/**
 * A United mainline flight that no Starlink plane is down to fly, at hours
 * whose schedule we hold, gets lower odds and the reason, in the same words
 * and with the same figure, on every surface that has made no live lookup.
 *
 * On 22 reads of 13-23 Dec 2026 such flights flew with Starlink 8% of the time
 * inside 18 hours and 21% inside 40, while the pages showed 40% and 42%. The
 * other half of the rule is where nothing may change: a schedule not read as
 * far as the flight, Express, a lookup that ran, a plane found.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { esc } from "../src/client/esc";
import { renderResults } from "../src/client/route-planner";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { type UnassignedWhy, unassignedNote, unassignedOdds } from "../src/outlook/unassigned-odds";
import { askedLegs, oddsWithoutPlane, predictLeg } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, jsonOf, makeFreshDb, mcpTool, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-23T14:00:00Z") / 1000;
const TOMORROW = "2026-12-24";

const at = (offset: number, hour: number) =>
  Date.parse("2026-12-23T00:00:00Z") / 1000 + offset * DAY + hour * HOUR;

describe("the figure", () => {
  const odds = (usual: number, why: UnassignedWhy, leadHours: number) =>
    unassignedOdds({ usual, why, tracked: 20 }, leadHours * HOUR);

  test("divides the odds by eight inside 18 hours and by three inside 36", () => {
    expect(odds(0.5, "never", 6)).toBeCloseTo(1 / 9, 6);
    expect(odds(0.5, "never", 17.9)).toBeCloseTo(1 / 9, 6);
    expect(odds(0.5, "never", 18)).toBeCloseTo(1 / 4, 6);
    expect(odds(0.5, "never", 35.9)).toBeCloseTo(1 / 4, 6);
    expect(odds(0.5, "never", 36)).toBeNull();
  });

  test("a plane taken off lowers them only inside 18 hours", () => {
    expect(odds(0.5, "removed", 6)).toBeCloseTo(1 / 4, 6);
    expect(odds(0.5, "removed", 18)).toBeNull();
  });

  test("a flight that always has Starlink is lowered, and one that never has stands", () => {
    const sure = odds(1, "never", 6);
    expect(sure).toBeGreaterThan(0.8);
    expect(sure).toBeLessThan(0.99);
    expect(odds(0, "never", 6)).toBeNull();
    // Never printed as "lower than its usual <1%".
    expect(odds(0.004, "never", 6)).toBeNull();
  });

  test("the note gives the usual figure and the reason", () => {
    const note = (why: UnassignedWhy) =>
      unassignedNote({ why, usual: 0.45, tracked: 20 }, "United");
    expect(note("never")).toBe(
      "That's lower than its usual 45%: we know most of the flights United's Starlink planes are due to make around then, and this isn't one of them. Planes can still be swapped."
    );
    expect(note("removed")).toContain("has been taken off it");
  });
});

let db: Database;
let run = 0;

interface Flight {
  fn: string;
  pair: [string, string];
  hour: number;
}
const FLIGHT: Flight = { fn: "UA1003", pair: ["SLC", "SEA"], hour: 19 };
const EXPRESS: Flight = { ...FLIGHT, fn: "UA4003" };

function log(f: Flight, offset: number, tail: string, shift = 0) {
  const dep = at(offset, f.hour) + shift;
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    f.fn,
    departureLocalDate(f.pair[0], dep),
    ...f.pair,
    tail,
    tail === "N900UA" ? 0 : 1,
    dep,
    dep + 2 * HOUR,
    NOW - DAY,
    NOW - HOUR
  );
}

/** Down to fly on the day: on its plane's schedule, and logged. */
function plan(f: Flight, offset: number, tail = "N111UA") {
  const dep = at(offset, f.hour);
  db.query(
    `INSERT INTO upcoming_flights
       (tail_number, flight_number, departure_airport, arrival_airport, departure_time,
        arrival_time, last_updated, airline)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'UA')`
  ).run(tail, f.fn, ...f.pair, dep, dep + 2 * HOUR, NOW - HOUR);
  log(f, offset, tail);
}

/** Flown the last ten days, on a Starlink plane on all but three. */
const flown = (f: Flight, tail = "N111UA") => {
  for (let d = -10; d <= -1; d++) log(f, d, d % 3 === 0 ? "N900UA" : tail);
};

/** Six Starlink departures an hour, from `from` hours after midnight UTC to `to`. */
function busy(offsets: number[], from = 0, to = 24) {
  for (const d of offsets)
    for (let n = 0; n < 6 * (to - from); n++)
      log({ fn: `UA${3000 + n}`, pair: ["GRB", "ORD"], hour: from + n / 6 }, d, "N333UA");
}

const reader = () => createReaderFactory(db)("UA");
const usual = (f = FLIGHT) => predictLeg(reader(), f.fn, ...f.pair);
const onDay = (f = FLIGHT, date = TOMORROW, now = NOW) =>
  oddsWithoutPlane(
    reader(),
    usual(f),
    f.fn,
    [{ origin: f.pair[0], destination: f.pair[1] }],
    date,
    now
  );

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
});
afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
});
beforeEach(() => {
  setSystemTime(new Date(NOW * 1000));
  // No test here may look a flight up outside.
  setAssignmentFetcher(async () => {
    throw new Error("unexpected live lookup");
  });
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((NOW - HOUR) * 1000).toISOString()
  );
  addPlane(db, "N111UA", "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, "N111UA", "confirmed", { aircraftType: "Boeing 737-900" });
  addPlane(db, "N333UA", "Starlink", { aircraft: "Embraer E175LR" });
  addFleet(db, "N333UA", "confirmed", { aircraftType: "Embraer E175LR" });
  addFleet(db, "N900UA", "negative", {
    aircraftType: "Airbus A319-131",
    verifiedWifi: "None",
    verifiedAt: NOW - DAY,
  });
});

describe("the one place that lowers them", () => {
  beforeEach(() => {
    flown(FLIGHT);
    flown(EXPRESS, "N333UA");
  });
  const WEEK = [-7, -6, -5, -4, -3, -2, -1, 0, 1];

  test("a mainline flight no Starlink plane is down to fly", () => {
    busy(WEEK);
    const day = onDay();
    expect(day.unassigned).toMatchObject({ why: "never", usual: usual().probability });
    expect(day.pred.probability).toBeLessThan(usual().probability / 1.5);
    expect(day.pred.n_observations).toBe(usual().n_observations);
  });

  /** The planes read again 14 hours on: 15 hours before the flight leaves. */
  const readAgain = () => {
    db.query("UPDATE flight_assignment_log SET last_seen = ? WHERE departure_airport = 'GRB'").run(
      NOW + 14 * HOUR
    );
    return NOW + 15 * HOUR;
  };
  const takenOff = () => {
    log(FLIGHT, 1, "N111UA");
    db.query(
      "UPDATE flight_assignment_log SET withdrawn_at = last_seen WHERE flight_number = ? AND departure_time > ?"
    ).run(FLIGHT.fn, NOW);
  };

  test("lower still inside 18 hours of leaving", () => {
    busy(WEEK);
    const day = onDay(FLIGHT, TOMORROW, readAgain());
    const { probability } = usual();
    expect(day.pred.probability).toBeCloseTo(
      probability / (probability + 8 * (1 - probability)),
      6
    );
  });

  test("its Starlink plane taken off a day ahead: usual odds, another often comes", () => {
    busy(WEEK);
    takenOff();
    expect(onDay().unassigned).toBeUndefined();
  });

  test("taken off, and inside 18 hours: lower", () => {
    busy(WEEK);
    takenOff();
    expect(onDay(FLIGHT, TOMORROW, readAgain()).unassigned?.why).toBe("removed");
  });

  test("still logged on it, with only the schedule row missing: that may be a short read", () => {
    busy(WEEK);
    log(FLIGHT, 1, "N111UA");
    expect(onDay(FLIGHT, TOMORROW, readAgain()).unassigned).toBeUndefined();
  });

  test("a missing read is never low odds", () => {
    // The day ahead not read at all.
    busy([-7, -6, -5, -4, -3, -2, -1, 0]);
    expect(onDay().unassigned).toBeUndefined();
  });

  test("nor is a day read only as far as its morning", () => {
    busy([-7, -6, -5, -4, -3, -2, -1, 0]);
    busy([1], 0, 16);
    expect(onDay().unassigned).toBeUndefined();
  });

  test("nor a read that is old: the hours left are counted from it", () => {
    busy(WEEK);
    db.query("UPDATE flight_assignment_log SET last_seen = last_seen - ?").run(12 * HOUR);
    expect(onDay().unassigned).toBeUndefined();
  });

  test("nor an empty log, a flight with no time on record, or a leg not known", () => {
    expect(onDay().unassigned).toBeUndefined();
    busy(WEEK);
    expect(onDay({ ...FLIGHT, fn: "UA1999" }).unassigned).toBeUndefined();
    expect(
      oddsWithoutPlane(reader(), usual(), FLIGHT.fn, [], TOMORROW, NOW).unassigned
    ).toBeUndefined();
  });

  test("Express, a day gone by and a flight two days out keep their usual odds", () => {
    busy([...WEEK, 2]);
    expect(onDay(EXPRESS).pred.probability).toBe(usual(EXPRESS).probability);
    expect(onDay(FLIGHT, "2026-12-22").unassigned).toBeUndefined();
    // 53 hours off, though the log holds that day's hours in full.
    expect(onDay(FLIGHT, "2026-12-25").unassigned).toBeUndefined();
    expect(onDay().unassigned).toBeDefined();
  });

  test("a flight with a plane, Starlink or not, keeps them too", () => {
    busy(WEEK);
    plan(FLIGHT, 1);
    expect(onDay().unassigned).toBeUndefined();
  });

  describe("a number that flies two legs", () => {
    const ON: Flight = { fn: FLIGHT.fn, pair: ["DEN", "SLC"], hour: 12 };
    const LEGS = [FLIGHT, ON].map((f) => ({ origin: f.pair[0], destination: f.pair[1] }));
    const number = () => oddsWithoutPlane(reader(), usual(), FLIGHT.fn, LEGS, TOMORROW, NOW + 60);
    beforeEach(() => {
      busy(WEEK);
      flown(ON);
    });

    test("is lowered when neither has a Starlink plane, by the lesser of the two", () => {
      expect(number().pred.probability).toBeCloseTo(onDay().pred.probability, 6);
      expect(askedLegs(reader(), FLIGHT.fn, null, null, NOW)).toHaveLength(2);
    });

    test("and by the later leg's figure where only the first is inside 18 hours", () => {
      db.query(
        "UPDATE flight_assignment_log SET last_seen = ? WHERE departure_airport = 'GRB'"
      ).run(NOW + 6 * HOUR);
      // From 20:00 UTC the first leg is 16 hours off and the second 23.
      const later = oddsWithoutPlane(reader(), usual(), FLIGHT.fn, LEGS, TOMORROW, NOW + 7 * HOUR);
      const { probability } = usual();
      expect(later.pred.probability).toBeCloseTo(
        probability / (probability + 3 * (1 - probability)),
        6
      );
    });

    test("keeps its usual odds when a plane was found on either", () => {
      log(ON, 1, "N900UA");
      expect(number().unassigned).toBeUndefined();
      expect(onDay().unassigned).toBeDefined();
    });
  });

  test("and one another plane was found on", () => {
    busy(WEEK);
    log(FLIGHT, 1, "N900UA");
    expect(onDay().unassigned).toBeUndefined();
  });
});

describe("every surface gives the one figure and the one reason", () => {
  let app: ReturnType<typeof createApp>;
  let label: string;
  let note: string;
  const usualLabel = () => /usual (~?\d+%)/.exec(note)?.[1] as string;
  const DATED = `/check-flight/${FLIGHT.fn}/${TOMORROW}`;

  beforeEach(() => {
    flown(FLIGHT);
    // On a later day's schedule, as the planner's legs are.
    plan(FLIGHT, 3);
    busy([-7, -6, -5, -4, -3, -2, -1, 0, 1]);
    const { pred, unassigned } = onDay();
    if (!unassigned) throw new Error("the fixture's flight isn't lowered");
    label = `${Math.round(pred.probability * 100)}%`;
    note = unassignedNote(unassigned, "United");
    expect(label).not.toBe(usualLabel());
    app = createApp(db);
  });

  const cardOf = (html: string) =>
    html
      .replace(/<!-- -->/g, "")
      .match(/<div id="flight-answer"[^>]*>(.*?)<\/div><\/section>/s)?.[1] ?? "";
  const page = async (path: string, host = UA) =>
    (await (await app.dispatch(req(path, host))).text()) as string;

  test("the dated flight page, and its share text", async () => {
    const html = await page(DATED);
    const card = readableText(cardOf(html));
    expect(card).toContain(`${label} chance`);
    expect(card).toContain(note);
    const description = /<meta name="description" content="([^"]*)"/.exec(html)?.[1] ?? "";
    expect(description).toContain(label);
    expect(description).not.toContain(`${usualLabel()} chance`);
  });

  test("the leg's own page", async () => {
    const card = readableText(cardOf(await page(`${DATED}?origin=SLC&destination=SEA`)));
    expect(card).toContain(`${label} chance`);
    expect(card).toContain(note);
  });

  test("the undated flight page says nothing of a day", async () => {
    const text = readableText(await page(`/check-flight/${FLIGHT.fn}`));
    expect(text).toContain(FLIGHT.fn);
    expect(text).not.toContain("lower than its usual");
  });

  test("the hub's flight check", async () => {
    const any = await jsonOf(
      app,
      `/api/check-any-flight?flight_number=${FLIGHT.fn}&date=${TOMORROW}`,
      HUB
    );
    expect(Math.round(any.probability * 100)).toBe(Number.parseInt(label, 10));
    expect(any.hasStarlink).toBeNull();
    expect(JSON.stringify(any)).toContain(note);
  });

  test("/api/check-flight: usual odds after a lookup that found no plane, lower after a refused one", async () => {
    const ask = () =>
      jsonOf(app, `/api/check-flight?flight_number=${FLIGHT.fn}&date=${TOMORROW}`, UA);
    setAssignmentFetcher(async () => []);
    const ran = await ask();
    expect(ran.prediction.probability).toBeCloseTo(usual().probability, 6);
    expect(ran.message).not.toContain("lower than");

    app = createApp(db);
    setAssignmentFetcher(async () => {
      throw new Fr24UnavailableError("shed: budget");
    });
    const refused = await ask();
    expect(Math.round(refused.prediction.probability * 100)).toBe(Number.parseInt(label, 10));
    expect(refused.message).toContain(note);
    expect(Object.keys(refused).sort()).toEqual(Object.keys(ran).sort());
  });

  // The page's real script over a stand-in document, asking our real API.
  const recheck = async () => {
    const html = (await page(DATED)).replace(/<!-- -->/g, "");
    const config = html.match(
      /<script type="application\/json" id="check-flight-config">(.*?)<\/script>/s
    )?.[1];
    const settled = Promise.withResolvers<void>();
    const card = {
      innerHTML: cardOf(html),
      setAttribute() {},
      removeAttribute: (name: string) => name === "aria-busy" && settled.resolve(),
      addEventListener() {},
    };
    const globals = globalThis as Record<string, unknown>;
    const realFetch = globalThis.fetch;
    globals.document = {
      readyState: "complete",
      title: "",
      getElementById: (id: string) =>
        id === "flight-answer"
          ? card
          : id === "check-flight-config"
            ? { textContent: config }
            : null,
      querySelectorAll: () => [],
      addEventListener() {},
    };
    globals.window = { localStorage: null };
    globalThis.fetch = (async (url: string) => {
      if (!url.startsWith("/api/check-flight?")) throw new Error(`outside request: ${url}`);
      return app.dispatch(req(url, UA));
    }) as typeof fetch;
    try {
      await import(`../src/client/entries/check-flight.ts?low=${++run}`);
      await settled.promise;
    } finally {
      globalThis.fetch = realFetch;
      globals.document = undefined;
      globals.window = undefined;
    }
    return readableText(card.innerHTML);
  };

  test("the open page's re-check: a refused lookup leaves the lower odds and their reason", async () => {
    setAssignmentFetcher(async () => {
      throw new Fr24UnavailableError("shed: budget");
    });
    const text = await recheck();
    expect(text).toContain(`${label} chance`);
    expect(text).toContain(note);
  });

  test("and one that ran and found no plane gives the usual odds back, without it", async () => {
    setAssignmentFetcher(async () => []);
    const text = await recheck();
    expect(text).toContain(`${usualLabel()} chance`);
    expect(text).not.toContain("lower than its usual");
  });

  test("the planner and its page", async () => {
    const body = await jsonOf(
      app,
      `/api/plan-route?origin=SLC&destination=SEA&date=${TOMORROW}`,
      UA
    );
    const [leg] = body.itineraries[0].legs;
    expect(leg.flight_number).toBe(FLIGHT.fn);
    expect(Math.round(leg.probability * 100)).toBe(Number.parseInt(label, 10));
    expect(leg.usual_probability).toBeCloseTo(usual().probability, 6);
    expect(leg.odds_note).toBe(note);
    const out = { innerHTML: "" };
    renderResults(out, body, false);
    expect(out.innerHTML).toContain(label);
    expect(out.innerHTML).toContain(esc(note));

    const undated = await jsonOf(app, "/api/plan-route?origin=SLC&destination=SEA", UA);
    expect(undated.itineraries[0].legs[0].usual_probability).toBeUndefined();
    expect(undated.itineraries[0].legs[0].probability).toBeGreaterThan(leg.probability);
  });

  test("the route board for the day, and not the undated one", async () => {
    const row = async (query: string) => {
      const board = await jsonOf(app, `/api/route-flights?origin=SLC&destination=SEA${query}`, UA);
      return board.flights.find((f: { flight_number: string }) => f.flight_number === FLIGHT.fn);
    };
    const dated = await row(`&date=${TOMORROW}`);
    expect(dated.odds_label).toBe(label);
    expect(dated.odds_note).toBe(note);
    expect(dated.summary).toContain(note);
    const undated = await row("");
    expect(undated.odds_label).toBe(usualLabel());
    expect(undated).not.toHaveProperty("odds_note");
  });

  test("the assistants' tools", async () => {
    setAssignmentFetcher(async () => {
      throw new Fr24UnavailableError("FR24 down");
    });
    const args = { flight_number: FLIGHT.fn, date: TOMORROW };
    for (const [host, tool] of [
      [UA, "check_flight"],
      [HUB, "check_flight"],
      [UA, "predict_flight_starlink"],
      [HUB, "predict_flight_starlink"],
    ] as const) {
      const { text, isError } = await mcpTool(app, host, tool, args);
      expect(isError).toBe(false);
      expect(text).toContain(`${label} Starlink probability`);
      expect(text).toContain(note);
    }
    const { text } = await mcpTool(app, UA, "plan_starlink_itinerary", {
      origin: "SLC",
      destination: "SEA",
      date: TOMORROW,
    });
    expect(text).toContain(label);
    expect(text).toContain(note);
    const undated = await mcpTool(app, UA, "predict_flight_starlink", {
      flight_number: FLIGHT.fn,
    });
    expect(undated.text).toContain(`${usualLabel()} Starlink probability`);
    expect(undated.text).not.toContain("lower than");
  });

  test("the calendar entry", async () => {
    const ics = (await page(`/cal/${FLIGHT.fn}/${TOMORROW}.ics`)).replace(/\r\n /g, "");
    expect(ics).toContain(`${label} Starlink odds for ${FLIGHT.fn} that day`);
    expect(ics).toContain(`lower than its usual ${usualLabel()}`);
  });
});
