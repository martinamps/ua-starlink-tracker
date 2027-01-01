/**
 * The odds count a plane whose type we don't hold. Left out, a SkyWest jet
 * without Starlink vanished from its flights' history while the Starlink
 * planes on the same numbers still counted, so the odds came out too high.
 * Counting it says nothing about it on a page: no reading, "Not confirmed".
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { latestFlights } from "../src/api/latest-flights";
import { legHistory } from "../src/api/route-flights";
import { departureLocalDate } from "../src/database/assignment-log";
import { getFleetRoster, getOddsRoster } from "../src/database/database";
import { admitFutureTabTails } from "../src/database/future-tails";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { SWAP_POOL_DAYS } from "../src/scripts/leg-estimate";
import {
  buildModel,
  predictFlight,
  predictLegDraws,
  predictLegOrFlight,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  makeFreshDb,
  readableText,
  req,
  sectionOf,
} from "./helpers";

const NOW = unixNow();
const TODAY = Math.floor(NOW / DAY_SEC) * DAY_SEC;
const STARLINK = "N601SY";
const UNTYPED = "N909EV";

const at = (daysAgo: number) => TODAY - daysAgo * DAY_SEC + 18 * 3600;

function logged(db: Database, fn: string, tail: string, daysAgo: number): void {
  const t = at(daysAgo);
  db.query(
    `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport,
       arrival_airport, tail_number, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, 'SGF', 'DEN', ?, ?, ?, ?, ?)`
  ).run(fn, departureLocalDate("SGF", t), tail, t, t + 7200, t - DAY_SEC, t);
}

function drawn(db: Database, fn: string, tail: string, daysAgo: number, minutes = 0): void {
  const t = at(daysAgo) + minutes * 60;
  db.query(
    "INSERT INTO adsb_flight_draws (flight_number, tail_number, first_seen, last_seen) VALUES (?, ?, ?, ?)"
  ).run(fn, tail, t, t + 7200);
}

/** A fleet over the census floor, half of its 737s with Starlink; one E175 with
 * Starlink; and a plane without, of `type`. */
function fleet(type: string | null): Database {
  const db = makeFreshDb();
  db.exec("BEGIN");
  for (let i = 0; i < 800; i++) {
    const tail = `N${1000 + i}`;
    const on = i % 2 === 0;
    addFleet(db, tail, on ? "confirmed" : "negative", {
      aircraftType: "Boeing 737-824",
      verifiedWifi: on ? "Starlink" : null,
    });
    if (on) addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-824" });
  }
  addFleet(db, STARLINK, "confirmed", { aircraftType: "E175LL", verifiedWifi: "Starlink" });
  addPlane(db, STARLINK, "Starlink", { aircraft: "E175LL" });
  addFleet(db, UNTYPED, "unknown");
  db.query("UPDATE united_fleet SET aircraft_type = ? WHERE tail_number = ?").run(type, UNTYPED);
  db.exec("COMMIT");
  return db;
}

const reader = (db: Database) => createReaderFactory(db)("UA");

describe("the odds of a number a plane of unknown type flies", () => {
  /** Ten days: the Starlink plane on three of them, the other on seven. */
  function flown(type: string | null, write: typeof logged | typeof drawn): Database {
    const db = fleet(type);
    for (let d = 1; d <= 10; d++) write(db, "UA5541", d <= 3 ? STARLINK : UNTYPED, d);
    return db;
  }

  test("a leg's odds weigh its flights, as they do when the type is known", () => {
    const untyped = flown(null, logged);
    const typed = flown("CRJ-200", logged);
    const draws = predictLegDraws(reader(untyped), "UA5541", "SGF", "DEN", NOW) ?? [];
    expect(draws.filter((d) => d.tail === UNTYPED)).toHaveLength(7);
    expect(draws.filter((d) => d.equipped)).toHaveLength(3);

    const odds = (db: Database) => predictLegOrFlight(reader(db), "UA5541", null, null, NOW);
    expect(odds(untyped).n_observations).toBe(10);
    expect(odds(untyped).probability).toBeLessThan(0.7);
    expect(odds(untyped).probability).toBeCloseTo(odds(typed).probability, 2);
    untyped.close();
    typed.close();
  });

  test("so do the number's own odds", () => {
    const untyped = flown("", drawn);
    const p = predictFlight(reader(untyped), "UA5541");
    expect(p.n_observations).toBe(10);
    expect(p.probability).toBeLessThan(0.7);
    untyped.close();
  });
});

describe("who is on the odds' roster", () => {
  const tails = (rows: { tail_number: string }[]) => rows.map((r) => r.tail_number);

  test("every tail with a row, typed or not; the typed roster stays typed", () => {
    const db = fleet(null);
    expect(tails(getOddsRoster(db, "UA", NOW))).toContain(UNTYPED);
    expect(tails(getFleetRoster(db, "UA"))).not.toContain(UNTYPED);
    const typed = getOddsRoster(db, "UA", NOW).filter((r) => r.aircraft_type !== "");
    expect(typed).toEqual(getFleetRoster(db, "UA"));
    db.close();
  });

  test("a tail only the sheet's Future tab names joins once it flies a United number", () => {
    const db = fleet(null);
    admitFutureTabTails(db, "UA", ["N759EV"], "express", NOW);
    expect(tails(getOddsRoster(db, "UA", NOW))).not.toContain("N759EV");
    logged(db, "UA5212", "N759EV", 1);
    expect(tails(getOddsRoster(db, "UA", NOW))).toContain("N759EV");
    db.close();
  });
});

test("a plane of unknown type stays out of the swap pool United's own flights lean on", () => {
  const roster = Array.from({ length: 200 }, (_, i) => ({
    tail_number: `N738${i}`,
    aircraft_type: "Boeing 737-824",
    verified_wifi: i < 100 ? "Starlink" : null,
  }));
  const untyped = { tail_number: UNTYPED, aircraft_type: "", verified_wifi: null };
  const draw = (flight_number: string, tail_number: string, i: number) => ({
    flight_number,
    tail_number,
    first_seen: NOW - (1 + (i % (SWAP_POOL_DAYS - 2))) * DAY_SEC,
    last_seen: NOW - (1 + (i % (SWAP_POOL_DAYS - 2))) * DAY_SEC + 7200,
  });
  const mainline = Array.from({ length: 400 }, (_, i) =>
    draw(`UA${1000 + i}`, `N738${i % 200}`, i)
  );
  const regional = Array.from({ length: 400 }, (_, i) => draw(`UA${5000 + i}`, UNTYPED, i));
  const log = Array.from({ length: 8 }, (_, i) => ({
    flight_number: "UA100",
    tail_number: `N738${i}`,
    has_starlink: 1,
    checked_at: NOW - (i + 1) * DAY_SEC,
  }));
  const config = {
    priorStrength: 3,
    expressSmoothingPrior: 0.768,
    mainlineSmoothingPrior: 0.2,
    expressColdPrior: 0.15,
    mainlineColdPrior: 0.2,
  };
  const odds = (draws: typeof mainline) =>
    buildModel(log, config, [...roster, untyped], draws).predict("UA100").probability;
  expect(odds([...mainline, ...regional])).toBe(odds(mainline));
});

describe("on a page", () => {
  const leg = [{ departure_airport: "SGF", arrival_airport: "DEN" }];
  const latest = (db: Database) =>
    latestFlights(reader(db), AIRLINES.UA, "UA5541", leg, NOW).find((r) => r.tail === UNTYPED);

  test("its flights are listed as not confirmed, never as without Starlink", async () => {
    const db = fleet(null);
    for (let d = 1; d <= 6; d++) logged(db, "UA5541", d <= 3 ? STARLINK : UNTYPED, d);
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at,
         last_seen_at, seen_count) VALUES ('UA5541', 'SGF', 'DEN', 7200, ?, ?, 10)`
    ).run(NOW - 60 * DAY_SEC, NOW - 3600);
    expect(latest(db)).toMatchObject({ starlink: false, unconfirmed: true });

    const page = await createApp(db).dispatch(
      req("/check-flight/UA5541", SITES.united.canonicalHost, { headers: { Accept: "text/html" } })
    );
    const row = readableText(await page.text())
      .match(/<li[\s\S]*?<\/li>/g)
      ?.find((li) => li.includes(UNTYPED));
    expect(row).toContain("Not confirmed");
    expect(row).not.toContain("No Starlink");
    db.close();
  });

  test("once read, or once we hold its type, it says no as before", () => {
    const db = fleet(null);
    logged(db, "UA5541", UNTYPED, 1);
    db.query(
      "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'None' WHERE tail_number = ?"
    ).run(UNTYPED);
    expect(latest(db)?.unconfirmed).toBeUndefined();
    const typed = fleet("CRJ-200");
    logged(typed, "UA5541", UNTYPED, 1);
    expect(latest(typed)?.unconfirmed).toBeUndefined();
    db.close();
    typed.close();
  });

  test("a route's history marks the same flights", () => {
    const db = fleet(null);
    for (let d = 1; d <= 6; d++) logged(db, "UA5541", d <= 3 ? STARLINK : UNTYPED, d);
    const r = reader(db);
    const draws = predictLegDraws(r, "UA5541", "SGF", "DEN", NOW) ?? [];
    const unread = r.getUnreadUntypedTails();
    const h = legHistory(draws, "America/Chicago", NOW, new Set(), (t) => unread.has(t));
    expect(h.recent.length).toBeGreaterThan(3);
    for (const f of h.recent) expect(f.unconfirmed ?? false).toBe(f.tail === UNTYPED);
    db.close();
  });
});

describe("a plane we haven't checked, down for a flight tomorrow", () => {
  const UA = SITES.united.canonicalHost;
  const TOMORROW = at(-1);
  const DATE = departureLocalDate("SGF", TOMORROW);
  const words = (html: string) =>
    readableText(html)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ");

  function route(db: Database, fn: string, from: string, to: string): void {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at,
         last_seen_at, seen_count) VALUES (?, ?, ?, 7200, ?, ?, 10)`
    ).run(fn, from, to, NOW - 60 * DAY_SEC, NOW - 3600);
  }

  /** It flew UA5541 yesterday, and is down for it tomorrow. */
  function assigned(type: string | null = null): Database {
    const db = fleet(type);
    route(db, "UA5541", "SGF", "DEN");
    logged(db, "UA5541", UNTYPED, 1);
    addFlight(db, UNTYPED, "UA5541", "SGF", TOMORROW, { arrivalAirport: "DEN", lastUpdated: NOW });
    return db;
  }
  const lists = async (db: Database) => {
    const { text } = await bodyOf(createApp(db), "/check-flight/UA5541", UA);
    return {
      next: words(sectionOf(text, "Next UA5541 departures")),
      latest: words(sectionOf(text, "Latest UA5541 flights")),
    };
  };

  test("both lists say Not confirmed, and the sentence says why", async () => {
    const db = assigned();
    const { next, latest } = await lists(db);
    expect(next).toMatch(/N909EV Not confirmed/);
    expect(latest).toMatch(/N909EV Not confirmed/);
    expect(next + latest).not.toMatch(/n[o']t? (have )?Starlink|Starlink isn't/i);
    expect(latest).toContain(
      "The last UA5541 departure we saw was on a plane whose Wi-Fi we haven't checked yet."
    );
    db.close();
  });

  test("read once, which settles nothing, it isn't told as never checked", async () => {
    const db = assigned();
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink,
         wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
       VALUES (?, 'united', ?, 0, 'None', '', 'UA5541', 1, 'UA')`
    ).run(UNTYPED, NOW - 90 * DAY_SEC);
    const { next, latest } = await lists(db);
    expect(next).toMatch(/N909EV Not confirmed/);
    expect(latest).toMatch(/N909EV Not confirmed/);
    expect(latest).toContain("on a plane whose Wi-Fi we haven't confirmed yet.");
    db.close();
  });

  test("once we read it, neither says so", async () => {
    const db = assigned();
    db.query(
      "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'None' WHERE tail_number = ?"
    ).run(UNTYPED);
    const { next, latest } = await lists(db);
    expect(next).toMatch(/N909EV No Wi-Fi/);
    expect(latest).toMatch(/N909EV No Starlink/);
    expect(latest).not.toContain("haven't checked");
    db.close();
  });

  test("the route's board and the calendar give no no either", async () => {
    const db = assigned();
    const app = createApp(db);
    const board = words((await bodyOf(app, "/route-planner/SGF/DEN", UA)).text);
    expect(board).toMatch(/N909EV.{0,20}Not checked yet/);
    const event = (await bodyOf(app, `/cal/UA5541/${DATE}.ics`, UA)).text.replace(/\r\n /g, "");
    expect(event).toContain("UA5541");
    expect(event).not.toMatch(/not? Starlink/i);
    db.close();
  });

  test("a number of two flights opens as before: that day has no answer of ours", async () => {
    const db = assigned();
    route(db, "UA5541", "DEN", "HOB");
    for (let d = 1; d <= 3; d++) {
      const t = at(d) + 5 * 3600;
      db.query(
        `INSERT INTO flight_assignment_log (airline, flight_number, dep_date, departure_airport,
           arrival_airport, tail_number, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', 'UA5541', ?, 'DEN', 'HOB', ?, ?, ?, ?, ?)`
      ).run(departureLocalDate("DEN", t), STARLINK, t, t + 6000, t - DAY_SEC, t);
    }
    const { text } = await bodyOf(createApp(db), "/check-flight/UA5541", UA);
    const opening = words(text.slice(text.indexOf("<main")).split("Choose your day")[0]);
    expect(opening).toContain("UA5541 covers two flights");
    expect(opening).not.toContain("Not confirmed");
    expect(words(sectionOf(text, "Next UA5541 departures"))).toMatch(/N909EV Not confirmed/);
    db.close();
  });
});
