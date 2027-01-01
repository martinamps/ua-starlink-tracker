/**
 * The legs that a number's dated page, its calendar entry and the assistants
 * give odds of, around the day United moves many numbers to other routes: not
 * one that the number has left by the date asked (leftSinceListed), and every
 * one that we can't say that of.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { ensureAdsbFlightDrawsTable } from "../src/database/adsb-flight-draws";
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { leftSinceListed, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  cardHeadline,
  legRows,
  makeFreshDb,
  mcpTool,
  readableText,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** Day 0 is the day of the move. */
const MIDNIGHT = Date.parse("2027-01-06T00:00:00Z") / 1000;
const at = (n: number, hour: number) => MIDNIGHT + n * DAY + hour * HOUR;
const date = (n: number) => new Date(at(n, 0) * 1000).toISOString().slice(0, 10);

const FN = "UA2220";
/** One through flight, and a leg that connects with neither half of it. */
const FIRST = "SFO-ORD";
const SECOND = "ORD-MSP";
const THIRD = "MSP-BIS";
const APART = "LAX-PHX";
const NEW = "MIA-TPA";
/** Lands where FIRST does. */
const OTHER = "LAX-ORD";
const LEAVES: Record<string, number> = {
  [FIRST]: 14,
  [SECOND]: 19,
  [THIRD]: 23,
  [APART]: 16,
  [NEW]: 15,
  [OTHER]: 15,
  "PBI-EWR": 13,
  "EWR-ORD": 18,
};
const STARLINK = "N111UA";
const PLAIN = "N222UA";
const PAIRS = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];

let db: Database;
const reader = () => createReaderFactory(db)("UA");

function log(fn: string, pair: string, dep: number, tail: string) {
  const [from, to] = pair.split("-");
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    fn,
    departureLocalDate(from, dep),
    from,
    to,
    tail,
    tail === PLAIN ? 0 : 1,
    dep,
    dep + 2 * HOUR,
    dep - DAY,
    dep
  );
}

/** The number on `pair` each day from `first` to `last`. */
function flies(pair: string, tail: string, first: number, last: number) {
  for (let d = first; d <= last; d++) log(FN, pair, at(d, LEAVES[pair]), tail);
  const [from, to] = pair.split("-");
  db.query(
    `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, ?, ?, ?, 5)
     ON CONFLICT DO UPDATE SET last_seen_at = excluded.last_seen_at`
  ).run(FN, from, to, 2 * HOUR, at(-30, 12), at(last, LEAVES[pair]));
}

/** The sweep saw a plane under the number, at the airports it names, if any,
 * and `late` hours after the pair's own. */
function seen(
  pair: string,
  day: number,
  from: string | null = null,
  to: string | null = null,
  late = 0
) {
  const t = at(day, LEAVES[pair] + late);
  const landed = t + 2 * HOUR;
  db.query(
    `INSERT INTO adsb_flight_draws
       (flight_number, tail_number, first_seen, last_seen, origin, destination, landed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(FN, PLAIN, t, landed, from, to, to && landed);
}

/** The log as it stands at `now`: 330 other numbers, a third of them on other
 * routes from day 0 where the airline `moves`. */
function network(now: number, moves = true) {
  const today = Math.floor((now - MIDNIGHT) / DAY);
  db.transaction(() => {
    for (let d = -10; d <= today + 2; d++)
      for (let n = 0; n < 330; n++) {
        const moved = moves && d >= 0 && n % 3 === 0;
        log(`UA${3300 + n}`, PAIRS[(n + (moved ? 3 : 0)) % PAIRS.length], at(d, 19), "N333UA");
      }
  })();
  setSystemTime(new Date(now * 1000));
  pruneAssignmentLog(db, now);
}

const read = async (day: number) => {
  const app = createApp(db);
  const page = (await bodyOf(app, `/check-flight/${FN}/${date(day)}`, UA)).text;
  const entry = (await bodyOf(app, `/cal/${FN}/${date(day)}.ics`, UA)).text;
  const rows = legRows(page).map((row) => /(\w{3}) → (\w{3}) (.*)/.exec(row)?.slice(1) ?? []);
  return {
    legs: rows.map(([from, to]) => `${from}-${to}`),
    rows: rows.map(([from, to, words]) => `${from} → ${to}: ${words}`).join("\\n"),
    text: readableText(page),
    calendar: entry.replace(/\r?\n /g, ""),
  };
};

/** The page gives odds of these legs and no other, and so does its calendar entry. */
async function names(day: number, legs: string[]): Promise<void> {
  const page = await read(day);
  expect(page.legs).toEqual(legs);
  expect(page.calendar).toContain(page.rows);
  for (const pair of [FIRST, SECOND, THIRD, APART].filter((p) => !legs.includes(p)))
    expect(page.calendar).not.toContain(`${pair.replace("-", " → ")}:`);
}

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});
beforeEach(() => {
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  ensureAdsbFlightDrawsTable(db);
  const add = (tail: string, aircraftType: string, on: boolean) => {
    if (on) addPlane(db, tail, "Starlink", { aircraft: aircraftType });
    addFleet(db, tail, on ? "confirmed" : "negative", { aircraftType });
  };
  add(STARLINK, "Airbus A321-271NX", true);
  add("N333UA", "Embraer E175LR", true);
  add(PLAIN, "Boeing 757-224", false);
});

describe("a number that lost the first half of its flight", () => {
  const until = (last: number) => {
    flies(FIRST, STARLINK, -7, -1);
    flies(SECOND, PLAIN, -7, last);
    flies(THIRD, STARLINK, -7, last);
  };

  test("names it no more once the day of the move is over", async () => {
    until(1);
    network(at(1, 21));
    await names(5, [SECOND, THIRD]);
  });

  test("still names it on that day: its other half may be to come", async () => {
    until(0);
    network(at(0, 21));
    await names(5, [FIRST, SECOND, THIRD]);
  });

  test("nor later in the week, while the log still holds it", async () => {
    until(5);
    network(at(5, 21));
    await names(9, [SECOND, THIRD]);
  });

  test("names it again once it is seen on it", async () => {
    until(1);
    log(FN, FIRST, at(1, LEAVES[FIRST]), PLAIN);
    network(at(1, 21));
    await names(5, [FIRST, SECOND, THIRD]);
  });

  test("still names it where a plane was seen at its hour since, at no airport", async () => {
    until(1);
    for (let d = -5; d <= 1; d++) seen(FIRST, d);
    network(at(1, 21));
    await names(5, [FIRST, SECOND, THIRD]);
  });

  test("and where the plane down for it since was taken off again", async () => {
    until(1);
    const dep = at(1, LEAVES[FIRST]);
    log(FN, FIRST, dep, STARLINK);
    db.query(
      "UPDATE flight_assignment_log SET withdrawn_at = ? WHERE flight_number = ? AND departure_time = ?"
    ).run(dep - HOUR, FN, dep);
    network(at(1, 21));
    await names(5, [FIRST, SECOND, THIRD]);
  });

  test("names it where the airline moved no numbers", async () => {
    until(1);
    network(at(1, 21), false);
    await names(5, [FIRST, SECOND, THIRD]);
  });
});

test("a number left with one leg has that leg's odds, in the assistants' answer too", async () => {
  flies(FIRST, STARLINK, -7, -1);
  flies(SECOND, PLAIN, -7, 1);
  network(at(1, 21));
  const page = await read(5);
  expect(page.legs).toEqual([]);
  const [origin, destination] = SECOND.split("-");
  const own = predictLegOrFlight(reader(), FN, origin, destination);
  expect(predictLegOrFlight(reader(), FN)).toEqual(own);
  const { text } = await mcpTool(createApp(db), UA, "predict_flight_starlink", {
    flight_number: FN,
  });
  expect(text).toContain(`${own.n_observations} observed departures`);
});

describe("beside a leg whose plane we hold", () => {
  /** FIRST until the day before the move and SECOND through day 3, day 3's on a
   * plane with Starlink; asked on day 2 for day 3. */
  const answers = async (moves = true) => {
    flies(FIRST, STARLINK, -7, -1);
    flies(SECOND, STARLINK, -7, 3);
    const [from, arrivalAirport] = SECOND.split("-");
    const now = at(2, 21);
    addFlight(db, STARLINK, FN, from, at(3, LEAVES[SECOND]), { arrivalAirport, lastUpdated: now });
    network(now, moves);
    const app = createApp(db);
    const page = (await bodyOf(app, `/check-flight/${FN}/${date(3)}`, UA)).text;
    const entry = (await bodyOf(app, `/cal/${FN}/${date(3)}.ics`, UA)).text;
    const { text } = await mcpTool(app, UA, "check_flight", { flight_number: FN, date: date(3) });
    return { page, others: [entry.replace(/\r?\n /g, ""), text] };
  };

  test("a leg left with the move isn't named as one of the day's", async () => {
    const { page, others } = await answers();
    expect(cardHeadline(page)).toMatch(/^Yes/);
    expect(legRows(page)).toEqual([]);
    for (const text of others) expect(text).not.toMatch(/SFO ?(→|-) ?ORD/);
  });

  test("nor where planes since were seen landing where its new first half does", async () => {
    flies(OTHER, PLAIN, 0, 2);
    for (let d = 0; d <= 2; d++) seen(OTHER, d, null, "ORD");
    const { page, others } = await answers();
    const rows = legRows(page).join("\n");
    expect(rows).toContain("LAX → ORD");
    expect(rows).not.toContain("SFO → ORD");
    for (const text of others) expect(text).not.toMatch(/SFO ?(→|-) ?ORD/);
  });

  test.each([
    ["left from its own origin", OTHER, "SFO", null],
    ["landed where no other route since does", APART, null, "ORD"],
    ["flew it from end to end", OTHER, "SFO", "ORD"],
  ])("it is, where a plane since %s, at another hour", async (_what, since, from, to) => {
    flies(since, PLAIN, 0, 2);
    seen(FIRST, 1, from, to, 6);
    const { page } = await answers();
    expect(legRows(page).join("\n")).toContain("SFO → ORD · no schedule or plane yet");
  });

  test("it is, where the airline moved no numbers", async () => {
    const { page, others } = await answers(false);
    expect(legRows(page).join("\n")).toContain("SFO → ORD · no schedule or plane yet");
    for (const text of others) expect(text).toMatch(/SFO ?(→|-) ?ORD/);
  });
});

test("on a weekday of another route, the page offers no flights on one left with the move", async () => {
  for (const pair of [FIRST, SECOND, THIRD]) flies(pair, STARLINK, -7, -1);
  const route = (fn: string, pair: string, day: number, times: number) => {
    const [from, to] = pair.split("-");
    db.query(
      `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(fn, from, to, 2 * HOUR, at(-30, 12), at(day, LEAVES[pair]), times);
  };
  // Since the move: one route each day, and another on Saturdays.
  for (let d = 0; d <= 8; d++) {
    const pair = d % 7 === 3 ? NEW : APART;
    log(FN, pair, at(d, LEAVES[pair]), PLAIN);
  }
  // The page lists the number's four most seen routes, so not Saturday's.
  for (const pair of [FIRST, SECOND, THIRD]) route(FN, pair, -1, 100);
  route(FN, APART, 8, 8);
  route(FN, NEW, 3, 1);
  for (const pair of [FIRST, SECOND, THIRD, APART, NEW]) route("UA3999", pair, 8, 9);
  network(at(8, 21));
  const offers = async (day: number) =>
    /Other (\w{3} → \w{3}) flights/.exec((await read(day)).text)?.[1];
  expect(await offers(9)).toBe("LAX → PHX");
  expect(await offers(10)).toBe("LAX → PHX");
});

describe("asked the day before the move", () => {
  const NOW = at(-1, 23.5);
  beforeEach(() => {
    flies(APART, STARLINK, -7, -1);
    flies(SECOND, PLAIN, -7, -1);
    flies(THIRD, STARLINK, -7, -2);
  });

  test("a date after it leaves out the leg that the number is down to leave", async () => {
    flies(SECOND, PLAIN, 0, 1);
    network(NOW);
    await names(5, [SECOND, THIRD]);
    expect(legRows((await bodyOf(createApp(db), `/check-flight/${FN}`, UA)).text).join()).toContain(
      "LAX → PHX"
    );
  });

  test("with no word of the number since, all stay, with the sentence on moved numbers", async () => {
    network(NOW);
    const { text, legs } = await read(5);
    expect([...legs].sort()).toEqual([APART, SECOND, THIRD].sort());
    expect(text).toContain("many flight numbers to other routes on Jan 6");
  });

  test("a new leg isn't named before it is flown", async () => {
    log(FN, NEW, at(1, LEAVES[NEW]), PLAIN);
    network(NOW);
    expect((await read(5)).legs).not.toContain(NEW);
  });
});

test("a plane that turned back says nothing of the number's routes", () => {
  flies(FIRST, STARLINK, -7, -1);
  flies(SECOND, PLAIN, -7, -1);
  seen(FIRST, 0, "SFO", "SFO");
  network(at(1, 21));
  for (const pair of [FIRST, SECOND])
    expect(leftSinceListed(reader(), FN, pair, null, at(1, 21))).toBeNull();
});

test("a leg from a renamed airport stays while the number flies it", async () => {
  flies("PBI-EWR", STARLINK, -7, 1);
  flies("EWR-ORD", PLAIN, -7, 1);
  network(at(1, 21));
  const { legs } = await read(5);
  expect(legs).toHaveLength(2);
  expect(legs[1]).toBe("EWR-ORD");
});
