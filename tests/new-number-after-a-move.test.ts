/**
 * After United moves many numbers to other routes, a flight's page names the
 * number that now leaves on the route this one left, where only one can be
 * meant (newNumbersOn): on every kind of answer, and nowhere else.
 *
 * Seeded on a fresh database: no outside request is made.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import { departureLocalDate, pruneAssignmentLog } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { newNumberAt } from "../src/outlook/renumbering";
import { newNumbersOn } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  cardHeadline,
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
const NOW_FLIES = "UA2330";
const OLD = "ORD-DEN";
const NEW = "MIA-TPA";
const STARLINK = "N111UA";
const PLAIN = "N222UA";
const PAIRS = ["DEN-BOI", "ORD-LGA", "IAH-MSY", "EWR-BOS", "SFO-GEG", "LGA-CLT", "MSY-MCO"];
const LINE =
  "UA2330 leaves Chicago (ORD) for Denver (DEN) on Jan 7, at about the time UA2220 did before Jan 6. Check the flight number on your booking.";

let db: Database;

function log(fn: string, pair: string, dep: number, tail: string, airline = "UA") {
  const [from, to] = pair.split("-");
  db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    airline,
    fn,
    departureLocalDate(from, dep),
    from,
    to,
    tail,
    tail === PLAIN ? 0 : 1,
    dep,
    dep + 2 * HOUR,
    dep - 2 * DAY,
    dep - HOUR
  );
}

/** `fn` on `pair` at `hour` UTC each day from `first` to `last`. */
function flies(fn: string, pair: string, hour: number, first: number, last: number, tail = PLAIN) {
  for (let d = first; d <= last; d++) log(fn, pair, at(d, hour), tail);
}

/** The log as it stands at `now`, with 330 numbers more, a third of them on other
 * routes from day 0 where the airline `moves`. */
function standsAt(now: number, moves = true) {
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

/** The usual case: the number leaves ORD-DEN for MIA-TPA on day 0, and another
 * is on it ten minutes earlier. */
function renumbered(upTo = 2) {
  flies(FN, OLD, 15, -7, -1);
  flies(FN, NEW, 17, 0, upTo);
  flies(NOW_FLIES, "IAH-MSY", 20, -7, -1);
  flies(NOW_FLIES, OLD, 15 - 1 / 6, 0, upTo);
}

const named = (day: number, leg = {}, airline: "UA" | "AS" = "UA") =>
  newNumbersOn(createReaderFactory(db)(airline), FN, date(day), leg).map((n) => n.flightNumber);

const page = async (day: number, query = "") =>
  (await bodyOf(createApp(db), `/check-flight/${FN}/${date(day)}${query}`, UA)).text;
const lineOf = (html: string) => {
  const line = /<p data-new-number[\s\S]*?<\/p>/.exec(html)?.[0];
  return line ? readableText(line).replace(/<[^>]+>/g, "") : null;
};

beforeEach(() => {
  db = makeFreshDb();
  addPlane(db, STARLINK, "Starlink");
  addFleet(db, STARLINK, "confirmed");
  for (const tail of [PLAIN, "N333UA"]) addFleet(db, tail, "negative");
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
});

afterAll(() => {
  setSystemTime();
  setAssignmentFetcher(null);
  setRouteFetcher(null);
});

describe("the page of a number that has left a route", () => {
  test("names the one that leaves there now, and links its page for the same date", async () => {
    renumbered();
    standsAt(at(0, 23));
    const html = await page(1);
    expect(lineOf(html)).toBe(LINE);
    expect(html).toContain(`href="/check-flight/${NOW_FLIES}/${date(1)}"`);
  });

  test("under a yes, where no other word is said of the move", async () => {
    renumbered();
    db.query(
      "UPDATE flight_assignment_log SET tail_number = ?, starlink = 1 WHERE flight_number = ? AND dep_date >= ?"
    ).run(STARLINK, FN, date(0));
    addFlight(db, STARLINK, FN, "MIA", at(1, 17), {
      arrivalAirport: "TPA",
      lastUpdated: at(0, 23),
    });
    standsAt(at(0, 23));
    const html = await page(1);
    expect(cardHeadline(html)).toMatch(/^Yes/);
    expect(lineOf(html)).toBe(LINE);
  });

  test("asked for the route it left, and not for the one it flies", async () => {
    renumbered();
    standsAt(at(0, 23));
    expect(lineOf(await page(1, "?origin=ORD&destination=DEN"))).toBe(LINE);
    expect(lineOf(await page(1, "?origin=MIA&destination=TPA"))).toBeNull();
    expect(named(1, { origin: "ORD", destination: "SFO" })).toEqual([]);
  });

  test("where the number hasn't been seen on the route asked for", () => {
    const { html } = renderFlightAnswer(
      {
        flights: [],
        hasStarlink: null,
        prediction: { probability: 0.5 },
        leg: { origin: "ORD", destination: "DEN", not_seen_since: date(-1) },
      } as unknown as CheckFlightBody,
      {
        flightNumber: FN,
        date: date(1),
        daysOut: 1,
        airlineName: "United",
        nowSec: at(0, 23),
        newNumbers: [{ flightNumber: NOW_FLIES, note: "leaves." }],
      } as AnswerContext
    );
    expect(html).toContain("haven&#39;t seen");
    expect(lineOf(html)).toBe("UA2330 leaves. Check the flight number on your booking.");
  });

  test("before the day of the move only for dates from that day on", async () => {
    renumbered(1);
    standsAt(at(-1, 23));
    expect(named(-1)).toEqual([]);
    expect(named(0)).toEqual([NOW_FLIES]);
  });

  test("keeps its title, description, heading and headline, and the other answers theirs", async () => {
    const read = async () => {
      const app = createApp(db);
      const html = await page(1);
      const pick = (re: RegExp) => re.exec(html)?.[0] ?? "";
      return {
        head: [/<title>[^<]*/, /<meta name="description"[^>]*/, /<h1[\s\S]*?<\/h1>/].map(pick),
        headline: cardHeadline(html),
        api: (await bodyOf(app, `/api/check-flight?flight_number=${FN}&date=${date(1)}`, UA)).text,
        calendar: (await bodyOf(app, `/cal/${FN}/${date(1)}.ics`, UA)).text.replace(/\r?\n /g, ""),
        tool: JSON.stringify(
          await mcpTool(app, UA, "check_flight", { flight_number: FN, date: date(1) })
        ),
      };
    };
    renumbered();
    standsAt(at(0, 23));
    const withLine = await read();
    for (const text of [withLine.api, withLine.calendar, withLine.tool])
      expect(text).not.toContain(NOW_FLIES);
    expect(withLine.head.join()).not.toContain(NOW_FLIES);
    expect(withLine.headline).not.toContain(NOW_FLIES);
  });
});

describe("no number is named", () => {
  test.each<[string, () => void]>([
    ["where two are new to the route within three hours", () => flies("UA2440", OLD, 17.5, 0, 2)],
    ["where another has left the route near that time", () => flies("UA2440", OLD, 13, -7, -1)],
    ["where the new one flew the route before", () => flies(NOW_FLIES, OLD, 18, -3, -3)],
    ["where this one still flies the route", () => flies(FN, OLD, 15, 1, 1)],
    [
      "where no plane is down for the new one that day",
      () =>
        db
          .query("DELETE FROM flight_assignment_log WHERE flight_number = ? AND dep_date = ?")
          .run(NOW_FLIES, date(1)),
    ],
    [
      "where the new one leaves at another time that day",
      () =>
        db
          .query(
            "UPDATE flight_assignment_log SET departure_time = departure_time + 1800 WHERE flight_number = ? AND dep_date = ?"
          )
          .run(NOW_FLIES, date(1)),
    ],
  ])("%s", (_, change) => {
    renumbered();
    change();
    standsAt(at(0, 23));
    expect(named(1)).toEqual([]);
  });

  test("without a move of many numbers", () => {
    renumbered();
    standsAt(at(0, 23), false);
    expect(named(1)).toEqual([]);
  });

  test("two weeks after it, nor for a day that is over", () => {
    renumbered(16);
    standsAt(at(12, 23));
    expect(named(13)).toEqual([NOW_FLIES]);
    expect(named(14)).toEqual([]);
    expect(named(11)).toEqual([]);
  });

  test("for Alaska, whose moves it isn't sure enough of", () => {
    renumbered();
    standsAt(at(0, 23));
    db.query("UPDATE flight_assignment_log SET airline = 'AS'").run();
    expect(named(1, {}, "AS")).toEqual([]);
  });
});

test("around midnight two times are as far apart as the clock has them", () => {
  const days = (t: number) => new Map([1, 2, 3].map((d) => [date(d), t]));
  expect(newNumberAt(date(1), days(1435), new Map([["UA1", days(5)]]), [])).toBe("UA1");
  expect(newNumberAt(date(1), days(1435), new Map([["UA1", days(20)]]), [])).toBeNull();
  expect(newNumberAt(date(1), days(600), new Map([["UA1", days(600)]]), [days(779)])).toBeNull();
  expect(newNumberAt(date(1), days(600), new Map([["UA1", days(600)]]), [days(781)])).toBe("UA1");
});

test("one day's flight before the move is no usual time", () => {
  const days = (...ds: number[]) => new Map(ds.map((d) => [date(d), 600]));
  const fresh = new Map([["UA1", days(1)]]);
  expect(newNumberAt(date(1), days(-1), fresh, [])).toBeNull();
  expect(newNumberAt(date(1), days(-2, -1), fresh, [])).toBe("UA1");
});
