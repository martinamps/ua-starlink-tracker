/**
 * While our schedule source is silent the stored flights only run out, so a
 * page that counts them would fall to "0 departures" at airports with hundreds
 * a day. With no read for 12 hours the airport pages and /routes date what they
 * still list, say so when nothing is left, and keep a small airport in search:
 * the emptiness is ours. An airport with none on a fresh schedule still has none.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { airportMetaDescription, buildAirportBoard } from "../src/api/airport-board";
import { airportShareAnswer } from "../src/api/share-picture";
import { utcDayTime } from "../src/components/ui/format";
import { getAirportHistory } from "../src/database/airports";
import { pruneAssignmentLog } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { getOldScheduleRead } from "../src/database/schedule-age";
import { readSourceState, recordSourceSuccess } from "../src/database/source-health";
import { createApp } from "../src/server/app";
import { AIRPORT_NAMES } from "../src/utils/airport-names";
import { airportWithCode } from "../src/utils/airport-places";
import {
  addFlight,
  addIndexingHistory,
  addPlane,
  makeFreshDb,
  readableText,
  req,
  utc,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HOUR = 3600;
const DAY = 24 * HOUR;
/** The last good read of the schedule. */
const READ = utc("2026-12-25T14:02:00Z");
const DATED = `our last look at the schedule was ${utcDayTime(READ)}`;
const EWR = "Newark (EWR)";
const PIA = "Peoria (PIA)";

let db: Database;
let now: number;

/** The clock at `hours` after the read, with the jobs' own clearing done: the
 * flights that left are gone, and the log keeps its week. */
function at(hours: number) {
  now = READ + hours * HOUR;
  setSystemTime(new Date(now * 1000));
  db.query("DELETE FROM upcoming_flights WHERE departure_time < ?").run(now - 2 * DAY);
  pruneAssignmentLog(db, now);
}

/** Newark with four Starlink flights to come and small Peoria with one, each
 * with enough flown to be in search; Moline has a flight and no Starlink. */
function seed(airline: "UA" | "AS" = "UA") {
  const on = { airline, lastUpdated: READ };
  addPlane(db, "N1STAR", "Starlink", { airline });
  addPlane(db, "N2STAR", "Starlink", { airline });
  for (const [i, hours] of [4, 20, 30, 40].entries()) {
    const to = { ...on, arrivalAirport: i % 2 ? "ORD" : "DEN" };
    addFlight(db, "N1STAR", `${airline}10${i}`, "EWR", READ + hours * HOUR, to);
  }
  addFlight(db, "N2STAR", `${airline}200`, "PIA", READ + 10 * HOUR, {
    ...on,
    arrivalAirport: "ORD",
  });
  addFlight(db, "N9NONE", `${airline}300`, "MLI", READ + 5 * HOUR, on);
  addIndexingHistory(db, "N1STAR", "EWR", "ORD", READ, airline);
  addIndexingHistory(db, "N2STAR", "PIA", "ORD", READ - 5 * 60, airline);
  recordSourceSuccess(db, "flight_schedule", "ALL", READ * 1000);
}

beforeEach(() => {
  setSystemTime(new Date(READ * 1000));
  db = makeFreshDb();
});
afterEach(() => {
  setSystemTime();
  db.close();
});

const read = async (path: string, host = UA) => {
  const res = await createApp(db).dispatch(req(path, host));
  expect(res.status, path).toBe(200);
  return res.text();
};
const words = (html: string) =>
  readableText(
    html
      .replace(/<(script|style|head).*?<\/\1>/gs, "")
      .replace(/<!-- -->/g, "")
      .replace(/<[^>]+>/g, " ")
  ).replace(/\s+/g, " ");
const page = async (path: string, host = UA) => words(await read(path, host));
const robots = (html: string) => html.match(/<meta name="robots" content="([^"]*)"/)?.[1];
const inSitemap = async (host = UA) =>
  [...(await read("/sitemap.xml", host)).matchAll(/\/routes\/([A-Z]{3})<\/loc>/g)].map((m) => m[1]);
const board = (airport: string, airline: "UA" | "AS" = "UA") =>
  buildAirportBoard(AIRLINES[airline], createReaderFactory(db)(airline), airport);

/** A count of none, in words or as a figure standing alone. */
const NONE =
  /(?<![\d,.:])0 (?:United |Alaska )?(?:Starlink )?(?:departures?|flights?|routes)|\bNo (?:known )?Starlink plane is|\bNo (?:United|Alaska)[^.]* are assigned/;

describe("a schedule read 24 hours ago", () => {
  test("the airport page dates what is left of it, as a floor", async () => {
    seed();
    at(24);
    const text = await page("/routes/EWR");
    expect(text).toContain(
      `At least 2 United departures from ${EWR} in the next 48 hours are on Starlink planes, to 2 destinations. This can still change: ${DATED}. Check again before you leave for the airport.`
    );
    expect(text).toContain("in the 6 days to Dec 25");
    expect(text).not.toMatch(NONE);
    // The day's own figure and its rank need a schedule that covers the day.
    expect(board("EWR")).toMatchObject({ today: null, tomorrow: null });
    expect(text).not.toMatch(/\btoday\b|\btomorrow\b/i);
  });

  test("an airport whose flights have all run out has no fresh schedule, not none", async () => {
    seed();
    at(24);
    const html = await read("/routes/PIA");
    expect(words(html)).toContain(
      `We have no fresh schedule for United flights from ${PIA}: ${DATED}. Starlink planes flew 12 from here in the 6 days to Dec 25.`
    );
    expect(words(html)).not.toMatch(NONE);
    expect(html).not.toContain(": 0 Starlink departures");
    expect(robots(html)).toBe("index, follow");
  });

  test("the live routes page dates its count, and ranks no airport by the day", async () => {
    seed();
    at(24);
    const text = await page("/routes");
    expect(text).toContain(
      `At least 2 United Starlink departures in the next 48 hours. This can still change: ${DATED}.`
    );
    expect(text).not.toMatch(NONE);
    expect(text).not.toMatch(/departures today/i);
  });
});

describe("a schedule read 72 hours ago", () => {
  test("no airport page says none, in its text, its table or its description", async () => {
    seed();
    at(72);
    for (const [code, place] of [
      ["EWR", EWR],
      ["PIA", PIA],
    ]) {
      const html = await read(`/routes/${code}`);
      const says = `We have no fresh schedule for United flights from ${place}: ${DATED}.`;
      expect(words(html)).toContain(says);
      expect(words(html)).not.toMatch(NONE);
      expect(html).not.toContain(": 0 Starlink departures");
      expect(
        readableText(html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "")
      ).toBe(says);
    }
  });

  test("the live routes page says so too, and lists no empty table to a crawler", async () => {
    seed();
    at(72);
    const html = await read("/routes");
    expect(words(html)).toContain(`We have no fresh schedule for United flights: ${DATED}.`);
    expect(words(html)).not.toMatch(NONE);
    expect(html).not.toContain('"numberOfItems":0');
  });

  test("Alaska's site follows the same rule", async () => {
    seed("AS");
    at(72);
    expect(await page("/routes/EWR", AS)).toContain(
      `We have no fresh schedule for Alaska flights from ${EWR}: ${DATED}.`
    );
    expect(await page("/routes", AS)).toContain(
      `We have no fresh schedule for Alaska flights: ${DATED}.`
    );
    expect(await inSitemap(AS)).toEqual(["EWR", "PIA"]);
  });

  test("the link picture carries no bare count", () => {
    seed();
    expect(airportShareAnswer(board("EWR"))).not.toBeNull();
    at(72);
    expect(airportShareAnswer(board("EWR"))).toBeNull();
  });
});

describe("search, while the schedule is silent", () => {
  test("small airports stay open to it and in the sitemap, however long it lasts", async () => {
    seed();
    expect(await inSitemap()).toEqual(["EWR", "PIA"]);
    // From four days on, the flown legs have left the log for the year's record.
    for (const hours of [24, 72, 130, 10 * 24]) {
      at(hours);
      expect(await inSitemap(), `${hours} h`).toEqual(["EWR", "PIA"]);
      expect(robots(await read("/routes/PIA")), `${hours} h`).toBe("index, follow");
      expect(getAirportHistory(db, "UA").airports.get("PIA")?.starlink, `${hours} h`).toBe(12);
    }
    const kept = db.query("SELECT COUNT(*) AS n FROM flight_assignment_log").get();
    expect(kept).toEqual({ n: 0 });
  });

  test("a description is never too long for its line, whatever the place's name", () => {
    seed();
    at(24);
    const left = board("EWR");
    for (const code of Object.keys(AIRPORT_NAMES)) {
      const said = airportMetaDescription({ ...left, place: airportWithCode(code) }, 158);
      expect(said.length, said).toBeLessThanOrEqual(158);
      expect(said).toContain(DATED);
    }
    expect(airportMetaDescription(left, 158)).toStartWith("At least 2 United departures from");
  });
});

describe("when the source answers again", () => {
  /** 25 planes last asked while it was silent, one of them read since. */
  function backAfter(hours: number) {
    seed();
    for (let i = 0; i < 25; i++) addPlane(db, `N${100 + i}RD`, "Starlink");
    at(hours);
    db.query("UPDATE starlink_planes SET last_flight_check = ?").run(now - HOUR);
    recordSourceSuccess(db, "flight_schedule", "ALL", now * 1000);
    reread("N1STAR");
    addFlight(db, "N1STAR", "UA500", "EWR", now + 6 * HOUR, {
      arrivalAirport: "DEN",
      lastUpdated: now,
    });
  }
  /** Answering every hour from here on, for `hours`. */
  function answers(hours: number) {
    for (let h = 1; h <= hours; h++) {
      recordSourceSuccess(db, "flight_schedule", "ALL", (now + h * HOUR) * 1000);
    }
    now += hours * HOUR;
    setSystemTime(new Date(now * 1000));
    db.query("UPDATE upcoming_flights SET last_updated = ?").run(now);
  }
  const reread = (tail: string) =>
    db
      .query(
        "UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 1 WHERE TailNumber LIKE ?"
      )
      .run(now, tail);

  test("the pages stay dated until the planes have had their turn", async () => {
    backAfter(72);
    expect(await page("/routes/EWR")).toContain(`At least 1 United departure from ${EWR}`);
    expect(await page("/routes/EWR")).toContain(DATED);
    expect(await page("/routes/PIA")).toContain("We have no fresh schedule");
    reread("%");
    const text = await page("/routes/EWR");
    expect(text).toContain(`1 United departure from ${EWR} in the next 48 hours is on a Starlink`);
    expect(text).not.toContain("At least");
    expect(text).not.toContain("our last look");
  });

  test("a plane the updater has dropped holds no page back past a day", () => {
    backAfter(72);
    expect(getOldScheduleRead(db, ["UA"], now)).toBe(READ);
    answers(23);
    expect(getOldScheduleRead(db, ["UA"], now)).toBe(READ);
    answers(2);
    expect(getOldScheduleRead(db, ["UA"], now)).toBeUndefined();
  });

  test("small airports stay in search until a week without a gap can judge them", async () => {
    backAfter(72);
    reread("%");
    expect(getAirportHistory(db, "UA").airports.get("PIA")?.starlink).toBeLessThan(12);
    expect(await inSitemap()).toEqual(["EWR", "PIA"]);
    expect(robots(await read("/routes/PIA"))).toBe("index, follow");
    // By then its own flights decide, and it has flown none.
    answers(7 * 24);
    expect(await inSitemap()).not.toContain("PIA");
  });

  test("a stray answer doesn't split the silence", () => {
    const say = (hours: number) =>
      recordSourceSuccess(db, "flight_schedule", "ALL", (READ + hours * HOUR) * 1000);
    const quiet = () => {
      const q = readSourceState(db, "flight_schedule", "ALL")?.lastQuiet;
      return q && [q.from, q.to].map((ms) => (ms / 1000 - READ) / HOUR);
    };
    say(0);
    say(1);
    expect(quiet()).toBeNull();
    say(41);
    say(42);
    expect(quiet()).toEqual([1, 41]);
    say(80);
    expect(quiet()).toEqual([1, 80]);
    for (let h = 81; h < 90; h++) say(h);
    say(100);
    expect(quiet()).toEqual([89, 100]);
  });
});

describe("a source that answers with nothing", () => {
  test("is no fresh schedule either, and a stray good read doesn't hide it", async () => {
    seed();
    for (let i = 0; i < 25; i++) addPlane(db, `N${100 + i}RD`, "Starlink");
    at(24);
    recordSourceSuccess(db, "flight_schedule", "ALL", now * 1000);
    db.query("UPDATE meta SET value = json_remove(value, '$.lastQuiet') WHERE key = ?").run(
      "ALL:source_health.flight_schedule"
    );
    db.query("UPDATE starlink_planes SET last_flight_check = ?, last_check_successful = 0").run(
      now
    );
    expect(await page("/routes/PIA")).toContain("We have no fresh schedule");
    db.query(
      "UPDATE starlink_planes SET last_check_successful = 1 WHERE TailNumber = 'N2STAR'"
    ).run();
    addFlight(db, "N2STAR", "UA201", "PIA", now + HOUR, { lastUpdated: now });
    expect(await page("/routes/EWR")).toContain(DATED);
  });
});

describe("a fresh schedule", () => {
  test("is told as ever: nothing dated, the day's figures, the ranking", async () => {
    seed();
    at(11);
    const text = await page("/routes/EWR");
    expect(text).toContain(`3 United departures from ${EWR} in the next 48 hours are on Starlink`);
    expect(text).toMatch(/\btoday\b/i);
    expect(text).toContain("in the last 6 days");
    for (const path of ["/routes/EWR", "/routes/PIA", "/routes"]) {
      const said = await page(path);
      expect(said, path).not.toMatch(/our last look|no fresh schedule|At least/);
    }
    expect(await read("/routes")).toContain('"numberOfItems":2');
  });

  test("an airport with no Starlink flight still says so, and stays out of search", async () => {
    seed();
    at(2);
    const html = await read("/routes/MLI");
    expect(words(html)).toContain("No Starlink plane is assigned to a United departure from");
    expect(words(html)).toContain("none flew from here in the last 6 days");
    expect(robots(html)).toBe("noindex, follow");
    expect(await inSitemap()).not.toContain("MLI");
  });

  test("one that never recorded a read is taken at its stored flights' word", () => {
    seed();
    db.query("DELETE FROM meta").run();
    at(2);
    expect(getOldScheduleRead(db, ["UA"], now)).toBeUndefined();
    at(24);
    expect(getOldScheduleRead(db, ["UA"], now)).toBe(READ);
  });
});
