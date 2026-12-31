/**
 * A flight without Starlink offers the day's other Starlink flights on its
 * route, on its page, in the API and in its calendar entry. On 31 Dec 2026
 * those lists named 76 United flights of two days on planes we only list, as
 * plain Starlink flights, where every other page says "probably"; and 72
 * Alaska flights on planes its own page calls "likely". Someone who changes
 * flights over such a list has to see that doubt. So does a reader of the
 * sentence that opens an Alaska airport's or route's page.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { airportDek, airportMetaDescription, buildAirportBoard } from "../src/api/airport-board";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { thatHasStarlink } from "../src/components/ui/listed-doubt";
import { departureLocalDate } from "../src/database/assignment-log";
import { updateFlights } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { createApp, routeLead, routeMetaDescription } from "../src/server/app";
import { addFleet, addPlane, bodyOf, jsonOf, makeFreshDb, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const MAX_8 = "Boeing 737 MAX 8";
const E175 = "Embraer E175LR";

// Tomorrow at SFO, late enough in the UTC day that every departure is ahead.
const date = departureLocalDate("SFO", Math.floor(Date.now() / 1000) + 86400);
const at = (hhmmZ: string) => Math.floor(Date.parse(`${date}T${hhmmZ}:00Z`) / 1000);

/** The morning of that day: 8 to 10 hours ahead, a listed 737 MAX 8 is "likely". */
const SOON = at("11:00");

type Alternative = { flight_number: string; probably?: true; likely?: true };

/** `fn` leaves SFO for `to` at `time` on `tail`. */
function fly(db: Database, tail: string, fn: string, time: string, to: string) {
  const departure_time = at(time);
  updateFlights(db, tail, [
    {
      flight_number: fn,
      departure_airport: "SFO",
      arrival_airport: to,
      departure_time,
      arrival_time: departure_time + 2 * 3600,
    },
  ]);
}

function united(): Database {
  const db = makeFreshDb();
  addPlane(db, "N50000", "Thales");
  addPlane(db, "N50001", "Starlink");
  addPlane(db, "N50002", null);
  // To Newark one sure plane and one only listed; to Denver the listed alone.
  fly(db, "N50000", "UA200", "19:00", "EWR");
  fly(db, "N50001", "UA201", "20:00", "EWR");
  fly(db, "N50002", "UA202", "21:00", "EWR");
  addPlane(db, "N50003", "Thales");
  addPlane(db, "N50004", null);
  fly(db, "N50003", "UA300", "19:00", "DEN");
  fly(db, "N50004", "UA301", "20:00", "DEN");
  return db;
}

function alaska(): Database {
  const db = makeFreshDb();
  const plane = (tail: string, aircraft: string) =>
    addPlane(db, tail, "Starlink", { airline: "AS", aircraft });
  const without = (tail: string) => {
    addPlane(db, tail, "None", { airline: "AS", aircraft: "Boeing 737-900" });
    addFleet(db, tail, "negative", { airline: "AS", verifiedWifi: "None" });
  };
  // To Seattle an E175, every one of which has it, and a listed 737 MAX 8.
  without("N600AS");
  plane("N601QX", E175);
  plane("N602AK", MAX_8);
  fly(db, "N600AS", "AS200", "19:00", "SEA");
  fly(db, "N601QX", "AS2201", "20:00", "SEA");
  fly(db, "N602AK", "AS202", "21:00", "SEA");
  // To Portland the listed one alone.
  without("N603AS");
  plane("N604AK", MAX_8);
  fly(db, "N603AS", "AS300", "19:00", "PDX");
  fly(db, "N604AK", "AS301", "20:00", "PDX");
  return db;
}

const doubts = (list: Alternative[]) =>
  list.map((a) => [a.flight_number, a.probably ? "probably" : a.likely ? "likely" : "sure"]);

let ua: ReturnType<typeof createApp>;
let as: ReturnType<typeof createApp>;
let asDb: Database;
let uaDb: Database;

beforeAll(() => {
  setSystemTime(new Date(SOON * 1000));
  setAssignmentFetcher(async () => []);
  uaDb = united();
  ua = createApp(uaDb);
  asDb = alaska();
  as = createApp(asDb);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setSystemTime();
});

const alternatives = async (
  app: ReturnType<typeof createApp>,
  host: string,
  fn: string,
  api = "check-flight"
): Promise<Alternative[]> => {
  const body = await jsonOf(app, `/api/${api}?flight_number=${fn}&date=${date}`, host);
  expect(body.hasStarlink).toBe(false);
  return body.sameDayAlternatives;
};

/** The list on the flight's dated page as its reader sees it, up to the calendar offer. */
async function pageList(app: ReturnType<typeof createApp>, host: string, fn: string) {
  const { text } = await bodyOf(app, `/check-flight/${fn}/${date}`, host);
  const seen = readableText(text)
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ");
  const i = seen.search(/(Starlink flights|(Probably|Likely) Starlink) on this route that day/);
  expect(i).toBeGreaterThan(-1);
  return seen.slice(i, i + 330);
}

async function calendar(app: ReturnType<typeof createApp>, host: string, fn: string) {
  const { text } = await bodyOf(app, `/cal/${fn}/${date}.ics`, host);
  // Folded lines joined, and the text's escapes undone.
  return text
    .replace(/\r\n[ \t]/g, "")
    .replace(/\\n/g, "\n")
    .replace(/\\,/g, ",");
}

describe("the day's other flights carry the doubt of their plane", () => {
  test("the API marks a listed plane and adds no key to a sure one", async () => {
    const list = await alternatives(ua, UA, "UA200");
    expect(doubts(list)).toEqual([
      ["UA201", "sure"],
      ["UA202", "probably"],
    ]);
    expect(Object.keys(list[0]).sort()).toEqual([
      "aircraft_type",
      "departure_time",
      "flight_number",
      "tail_number",
    ]);
    expect(doubts(await alternatives(as, AS, "AS200"))).toEqual([
      ["AS2201", "sure"],
      ["AS202", "likely"],
    ]);
  });

  test("the all-airlines API marks them the same", async () => {
    expect(doubts(await alternatives(ua, HUB, "UA200", "check-any-flight"))).toEqual([
      ["UA201", "sure"],
      ["UA202", "probably"],
    ]);
    expect(doubts(await alternatives(as, HUB, "AS200", "check-any-flight"))).toEqual([
      ["AS2201", "sure"],
      ["AS202", "likely"],
    ]);
  });

  test("the page says which plane is only listed, and why", async () => {
    const mixed = await pageList(ua, UA, "UA200");
    expect(mixed).toStartWith("Starlink flights on this route that day");
    expect(mixed).toMatch(/N50001 · /);
    expect(mixed).toMatch(/N50002 probably · /);
    expect(mixed).toContain("Probably: the plane is listed with Starlink, not yet verified.");

    const alaskan = await pageList(as, AS, "AS200");
    expect(alaskan).toMatch(/N601QX · /);
    expect(alaskan).toMatch(/N602AK likely · /);
    expect(alaskan).toContain("Likely: the plane is listed with Starlink, not confirmed.");
  });

  test("the calendar entry says it beside the flight", async () => {
    const entry = await calendar(ua, UA, "UA200");
    expect(entry).toContain("Starlink flights on this route that day:");
    expect(entry).toMatch(/UA201 [^\n]*\(N50001, [^\n:]*\)/);
    expect(entry).toMatch(/UA202 [^\n]*\(N50002, [^\n]*, probably: listed, not yet verified\)/);
    expect(await calendar(as, AS, "AS200")).toMatch(
      /AS202 [^\n]*\(N602AK, [^\n]*, likely: listed, not confirmed\)/
    );
  });

  test("with no sure plane among them, the heading makes no promise either", async () => {
    expect(await pageList(ua, UA, "UA300")).toStartWith("Probably Starlink on this route that day");
    expect(await calendar(ua, UA, "UA300")).toContain("Probably Starlink on this route that day:");
    expect(await pageList(as, AS, "AS300")).toStartWith("Likely Starlink on this route that day");
    expect(await calendar(as, AS, "AS300")).toContain("Likely Starlink on this route that day:");
  });
});

describe("Alaska's opening sentences say likely where its rows do", () => {
  const reader = () => createReaderFactory(asDb)("AS");

  test("an airport's lead and snippet count the planes that are only listed", () => {
    const board = buildAirportBoard(AIRLINES.AS, reader(), "SFO");
    expect(board.departures).toHaveLength(3);
    expect(airportDek(board)).toContain("are on Starlink planes, 2 of them likely, to ");
    const only = { ...board, departures: board.departures.filter((d) => d.likely) };
    expect(airportDek(only)).toContain("are likely on Starlink planes, to ");
    expect(airportMetaDescription(only, 400)).toMatch(/The next is .* \(not confirmed\)\.$/);
    // At the length of a real snippet the note goes before the next flight does.
    const snippet = airportMetaDescription(only, 158);
    expect(snippet).toContain("are likely on Starlink planes. The next is AS301 to ");
    expect(snippet).not.toContain("not confirmed");
  });

  test("the line over its destinations promises no more than its rows", async () => {
    const dek = async (app: ReturnType<typeof createApp>, host: string) =>
      readableText((await bodyOf(app, "/routes/SFO", host)).text);
    expect(await dek(as, AS)).toContain("on a plane that has, or likely has, Starlink.");
    expect(await dek(ua, UA)).toContain("on a plane that has, or probably has, Starlink.");
    expect(thatHasStarlink([{}, {}])).toBe("that has Starlink");
    expect(thatHasStarlink([{ likely: true }])).toBe("that likely has Starlink");
  });

  test("a route's lead and snippet do too, and count the likely among sure ones", () => {
    const listed = buildRouteFlightBoard(AIRLINES.AS, reader(), "SFO", "PDX");
    const lead = routeLead(AIRLINES.AS, listed);
    expect(lead).toContain("likely has a Starlink plane assigned");
    expect(lead).toMatch(/AS301 on .* \(not confirmed\)\.$/);
    const snippet = routeMetaDescription(AIRLINES.AS, listed, ["AS301"], 400);
    expect(snippet).toContain("likely has a Starlink plane assigned");
    expect(snippet).toMatch(/\(not confirmed\)\.$/);

    // The E175 is the next one out, and a sure one: its own mention is plain.
    const board = buildRouteFlightBoard(AIRLINES.AS, reader(), "SFO", "SEA");
    const mixed = routeLead(AIRLINES.AS, board);
    expect(mixed).toContain("hours, 1 of them likely. The next is AS2201 on ");
    expect(mixed).not.toContain("not confirmed");
    expect(routeMetaDescription(AIRLINES.AS, board, ["AS202"], 400)).toContain(
      "hours, 1 of them likely. The next is AS2201 on "
    );
    // Too long for the next flight even by codes: a whole sentence, never a cut one.
    expect(routeMetaDescription(AIRLINES.AS, board, ["AS202"], 100)).toEndWith(
      "hours, 1 of them likely."
    );

    // All of one kind: the count needs no part of it.
    const sure = { ...board, flights: board.flights.filter((f) => f.flight_number === "AS2201") };
    expect(routeLead(AIRLINES.AS, sure)).not.toMatch(/likely|not confirmed/);
  });

  test("United's route page says it in the page and leaves its search snippet as it was", () => {
    const board = buildRouteFlightBoard(AIRLINES.UA, createReaderFactory(uaDb)("UA"), "SFO", "EWR");
    expect(routeLead(AIRLINES.UA, board)).toContain(
      "hours, 1 of them probably. The next is UA201 on "
    );
    const snippet = routeMetaDescription(AIRLINES.UA, board, ["UA201"], 400);
    expect(snippet).toContain("hours. The next is UA201 on ");
    expect(snippet).not.toContain("probably");
  });
});
