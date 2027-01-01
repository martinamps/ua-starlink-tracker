/**
 * A yes for one of Alaska's listed 737 MAX 8s, by hours ahead. Over Christmas
 * 2026 five in six such flights left with Starlink when we named the plane less
 * than 12 hours ahead, and about six in ten when we named it earlier. So from
 * 12 hours on, every surface that names the flight says "planned", as United's
 * do, and none says "likely yes". The API keeps its keys and values.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { yesAhead } from "../src/airlines/ahead-shares";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { airportDek, airportMetaDescription, buildAirportBoard } from "../src/api/airport-board";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { buildRouteFlightBoard } from "../src/api/route-flights";
import { routeNextFor } from "../src/api/route-next";
import { flightSharePicture } from "../src/api/share-picture";
import { type CheckAnyBody, checkAnyHtml, checkAnyLead } from "../src/client/flight-search";
import { undatedLegs } from "../src/components/check-flight/leg-answers";
import { oddsCell } from "../src/components/route-flights-copy";
import {
  type ListedDoubt,
  doubtClause,
  doubtLegend,
  doubtNote,
  partDoubt,
  sharedDoubt,
  thatHasStarlink,
} from "../src/components/ui/listed-doubt";
import { type NoticeLeg, noticeFor } from "../src/database/flight-notice";
import { createReaderFactory } from "../src/database/reader";
import { createApp, routeLead, routeMetaDescription, shownNoticeLegs } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  utc,
} from "./helpers";

const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const NOW = utc("2027-01-01T15:00:00Z");
const STALE = utc("2027-03-15T15:00:00Z");
const MAX8 = "Boeing 737 MAX 8";
const E175 = "Embraer E175LR";
const PLAIN_NO = "Boeing 737-990ER";
const FIGURE = "about 6 in 10";
const BRIEF = `This can still change: of 737 MAX 8 flights planned with Starlink 12 hours or more ahead, ${FIGURE} left with it.`;

/** The number by hours ahead, each on a MAX 8 of its own, SEA to SFO. */
const FLIGHTS = [
  { fn: "AS330", tail: "N801AK", hours: 3, planned: false },
  { fn: "AS331", tail: "N802AK", hours: 9, planned: false },
  { fn: "AS332", tail: "N803AK", hours: 20, planned: true },
  { fn: "AS333", tail: "N804AK", hours: 40, planned: true },
] as const;

let db: Database;
let app: ReturnType<typeof createApp>;
const reader = () => createReaderFactory(db)("AS");
const dateOf = (hours: number) => airportLocalDate("SEA", NOW + hours * HOUR) as string;
const plain = (html: string) =>
  readableText(html.replace(/<(script|style)[\s\S]*?<\/\1>/g, "").replace(/<[^>]+>/g, " ")).replace(
    /\s+/g,
    " "
  );

function plane(tail: string, aircraftType: string) {
  addPlane(db, tail, null, { airline: "AS", aircraft: aircraftType });
  addFleet(db, tail, "confirmed", { airline: "AS", aircraftType });
}
const fly = (
  tail: string,
  fn: string,
  to: string,
  hours: number,
  { from = "SEA", readHoursAgo = 1 / 6 } = {}
) =>
  addFlight(db, tail, fn, from, NOW + hours * HOUR, {
    airline: "AS",
    arrivalAirport: to,
    lastUpdated: NOW - readHoursAgo * HOUR,
  });

beforeAll(() => {
  setSystemTime(new Date(NOW * 1000));
  setAssignmentFetcher(async () => []);
  setRouteFetcher(async () => []);
  db = makeFreshDb();
  for (const f of FLIGHTS) {
    plane(f.tail, MAX8);
    fly(f.tail, f.fn, "SFO", f.hours);
  }
  plane("N640QX", E175);
  fly("N640QX", "AS2310", "GEG", 40);
  // Without Starlink: to San Francisco beside two listed planes of that day.
  addPlane(db, "N900AS", "None", { airline: "AS", aircraft: PLAIN_NO });
  addFleet(db, "N900AS", "negative", {
    airline: "AS",
    aircraftType: PLAIN_NO,
    verifiedWifi: "None",
  });
  fly("N900AS", "AS345", "SFO", 38);
  // Leaves in 5 hours, on a schedule read 13 hours ago: named 18 hours ahead.
  plane("N805AK", MAX8);
  fly("N805AK", "AS336", "SFO", 5, { from: "PDX", readHoursAgo: 13 });
  fly("N900AS", "AS346", "SFO", 6, { from: "PDX" });
  app = createApp(db);
});
afterAll(() => {
  setAssignmentFetcher(null);
  setRouteFetcher(null);
  setSystemTime();
  db.close();
});

const at = (type: string, hours: number, now = NOW) =>
  yesAhead("AS", [{ aircraft_type: type, departure_time: now + hours * HOUR }], now);

describe("the figures", () => {
  test("one step, at 12 hours, said in words with its days", () => {
    expect(at(MAX8, 11.99)).toBeNull();
    for (const hours of [12, 30, 71]) {
      expect(at(MAX8, hours)?.unsure).toBe(true);
      expect(at(MAX8, hours)?.brief).toStartWith(BRIEF);
      expect(at(MAX8, hours)?.note).toContain(
        `When we named a 737 MAX 8 with Starlink 12 hours or more ahead, ${FIGURE} of those flights left with Starlink (Dec 23 to Dec 30, 2026).`
      );
    }
    expect(at(MAX8, 20)?.brief).toEndWith("Check again before you leave for the airport.");
    expect(at(MAX8, 30)?.brief).toEndWith("Check again on the day you fly.");
  });

  test("beyond its reach or its age the word stays and the figure goes", () => {
    for (const note of [at(MAX8, 80), at(MAX8, 30, STALE)]) {
      expect(note?.unsure).toBe(true);
      expect(note?.brief).toBe(
        "Aircraft can be swapped before departure, so check again on the day you fly."
      );
    }
  });

  test("nothing is said of Alaska's other types, or of an airline we haven't measured", () => {
    for (const type of [E175, "Boeing 737-890", "Boeing 737 MAX 9", "Airbus A330-243"])
      expect(at(type, 30)).toBeNull();
    const leg = [{ aircraft_type: MAX8, departure_time: NOW + 30 * HOUR }];
    expect(yesAhead("HA", leg, NOW)).toBeNull();
    expect(yesAhead(undefined, leg, NOW)).toBeNull();
    // The E175 beside a MAX 8 leaves the MAX 8 to speak.
    expect(
      yesAhead("AS", [{ aircraft_type: E175, departure_time: NOW + 20 * HOUR }, ...leg], NOW)?.brief
    ).toStartWith(BRIEF);
  });
});

describe.each(FLIGHTS)("$fn, $hours hours ahead", ({ fn, tail, hours, planned }) => {
  const query = `flight_number=${fn}&date=${dateOf(hours)}`;

  test("its dated page, description, structured data and picture", async () => {
    const { text: html } = await bodyOf(app, `/check-flight/${fn}/${dateOf(hours)}`, AS);
    const headline = readableText(
      html.match(/id="flight-answer"[^>]*>.*?<h2[^>]*>(.*?)<\/h2>/s)?.[1] ?? ""
    );
    expect(headline).toMatch(
      planned
        ? new RegExp(
            `^${fn} on .* has a Starlink plane planned \\(${tail}, listed, not confirmed\\)$`
          )
        : new RegExp(`^Likely yes — ${fn} on .* has Starlink \\(${tail}, listed, not confirmed\\)$`)
    );
    const said = [
      html.match(/<meta name="description" content="([^"]*)"/)?.[1],
      html.match(/<meta property="og:description" content="([^"]*)"/)?.[1],
      ...[...html.matchAll(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs)].map(
        (m) => m[1]
      ),
    ].join("\n");
    expect(said.includes("has a Starlink plane planned")).toBe(planned);
    expect(said.includes("Likely yes")).toBe(!planned);
    // The title asks, and never answers: it doesn't move with the hours.
    expect(html.match(/<title>(.*?)<\/title>/)?.[1]).toStartWith(`Does ${fn} on `);
    const body = plain(html);
    expect(body.includes(BRIEF)).toBe(planned);
    expect(body.includes("Likely yes")).toBe(!planned);
  });

  test("its undated page", async () => {
    const { text: html } = await bodyOf(app, `/check-flight/${fn}`, AS);
    const body = plain(html);
    expect(body.includes("Starlink planned for now")).toBe(planned);
    expect(body.includes("Likely yes")).toBe(!planned);
    expect(body.includes("Likely Starlink")).toBe(!planned);
  });

  test("its calendar entry", async () => {
    const { text } = await bodyOf(app, `/cal/${fn}/${dateOf(hours)}.ics`, AS);
    const entry = text.replace(/\r\n[ \t]/g, "");
    expect(entry).toContain(`${planned ? "Starlink planned" : "Likely Starlink"}: ${tail}`);
    expect(entry.includes(FIGURE)).toBe(planned);
  });

  test("its APIs keep their answer, and the all-airlines form words it", async () => {
    expect(await jsonOf(app, `/api/check-flight?${query}`, AS)).toMatchObject({
      hasStarlink: true,
      confidence: "likely",
    });
    const any = (await jsonOf(app, `/api/check-any-flight?${query}`, HUB)) as CheckAnyBody;
    expect(any).toMatchObject({ hasStarlink: true, confidence: "likely" });
    expect(any).not.toHaveProperty("probability");
    expect(checkAnyLead(any, false)).toEqual({
      label: planned ? "Starlink planned" : "Likely Starlink",
      cls: "text-accent",
    });
    expect(readableText(checkAnyHtml(any, false)).includes(FIGURE)).toBe(planned);
  });

  test("the assistant's answers, on both sites", async () => {
    for (const host of [AS, HUB])
      for (const name of ["check_flight", "predict_flight_starlink"]) {
        const { text } = await mcpTool(app, host, name, {
          flight_number: fn,
          date: dateOf(hours),
        });
        expect(text).toContain(
          planned ? `✈️ Planned, not certain: flight ${fn} on ` : `Likely yes — ${fn} on `
        );
        expect(text.includes("Likely yes")).toBe(!planned);
        expect(text.includes(FIGURE)).toBe(planned);
      }
  });

  test("the lists it is on", async () => {
    const { text } = await mcpTool(app, AS, "search_starlink_flights", { origin: "SEA" });
    expect(text.split("\n").find((l) => l.startsWith(fn))).toContain(
      `(tail ${tail}, ${planned ? "planned, not certain" : "likely"}: listed, not confirmed)`
    );
    const row = buildRouteFlightBoard(AIRLINES.AS, reader(), "SEA", "SFO").flights.find(
      (f) => f.flight_number === fn
    );
    expect(row && oddsCell(row)).toBe(planned ? "Planned" : "Likely");
    expect(row?.summary).toContain(
      `${planned ? "Starlink planned" : "Likely Starlink"} (listed, not confirmed)`
    );
    const airport = plain((await bodyOf(app, "/routes/SEA", AS)).text);
    expect(airport).toContain(`${tail} ${planned ? "planned" : "likely"}`);
  });
});

test("an E175 is a plain yes at any distance, with no caveat of the MAX 8's", async () => {
  const { text } = await bodyOf(app, `/check-flight/AS2310/${dateOf(40)}`, AS);
  const body = plain(text);
  expect(body).toContain("Yes — AS2310 on ");
  expect(body).not.toMatch(/planned with Starlink|6 in 10|plane planned/);
});

test("the shared picture says Planned", () => {
  const picture = (hours: number) =>
    flightSharePicture(
      SITES.alaska,
      { flightNumber: "AS333", routes: [], upcoming: [] } as never,
      {
        flightNumber: "AS333",
        date: dateOf(hours),
        daysOut: 1,
        unfinishedTypes: ["B737-MAX8"],
        body: {
          hasStarlink: true,
          confidence: "likely",
          flights: [
            {
              tail_number: "N804AK",
              aircraft_type: MAX8,
              departure_airport: "SEA",
              arrival_airport: "SFO",
              departure_time: NOW + hours * HOUR,
            },
          ],
        },
      } as never
    ).answer.figure;
  expect(picture(40)).toBe("Planned");
  expect(picture(9)).toBe("Likely yes");
});

describe("a flight without Starlink that day", () => {
  test("offers the others by the same word, and counts none of them as likely", async () => {
    const path = `/check-flight/AS345/${dateOf(38)}`;
    const body = await jsonOf(app, `/api/check-flight?flight_number=AS345&date=${dateOf(38)}`, AS);
    expect(body.hasStarlink).toBe(false);
    expect(body.sameDayAlternatives).toEqual([
      expect.objectContaining({ flight_number: "AS333", likely: true, planned: true }),
    ]);
    const page = plain((await bodyOf(app, path, AS)).text);
    expect(page).toContain("Starlink planned on this route that day");
    expect(page).toContain("N804AK planned");
    expect(page).not.toMatch(/likely to have Starlink/);
    const { text } = await bodyOf(app, `/cal/AS345/${dateOf(38)}.ics`, AS);
    expect(text.replace(/\r\n[ \t]/g, "").replace(/\\,/g, ",")).toMatch(
      /AS333 [^\\]*\(N804AK, [^\\]*planned, not certain: listed, not confirmed\)/
    );
    const { next } = routeNextFor(AIRLINES.AS, reader(), "AS345", dateOf(38), {
      answered: { origin: "SEA", destination: "SFO" },
    });
    expect(next.flatMap((r) => r.flights.map((f) => f.fn))).not.toContain("AS333");
  });
});

describe("a plane named on a schedule we read long ago", () => {
  const date = airportLocalDate("PDX", NOW + 5 * HOUR) as string;

  test("is planned by its own page, and so by every list that names it", async () => {
    const own = plain((await bodyOf(app, `/check-flight/AS336/${date}`, AS)).text);
    expect(own).toContain("has a Starlink plane planned (N805AK, listed, not confirmed)");
    expect(plain((await bodyOf(app, "/routes/PDX", AS)).text)).toContain("N805AK planned");
    const beside = `/check-flight/AS346/${date}`;
    expect(plain((await bodyOf(app, beside, AS)).text)).toContain("N805AK planned");
  });

  test("and the API says so with no key of how it knows", async () => {
    const body = await jsonOf(app, `/api/check-flight?flight_number=AS346&date=${date}`, AS);
    expect(body.sameDayAlternatives).toEqual([
      {
        flight_number: "AS336",
        departure_time: NOW + 5 * HOUR,
        tail_number: "N805AK",
        aircraft_type: MAX8,
        likely: true,
        planned: true,
      },
    ]);
  });

  test("a notice counts from the same read", () => {
    const leg = (last_updated: number) =>
      shownNoticeLegs(
        "AS",
        {
          kind: "scheduled",
          verified: [
            {
              departure_airport: "PDX",
              arrival_airport: "SFO",
              tail_number: "N805AK",
              aircraft_type: MAX8,
              departure_time: NOW + 5 * HOUR,
              airline: "AS",
              last_updated,
            },
          ],
          unverified: [],
          restsOn: { by: "list" },
        } as never,
        {},
        null,
        NOW
      )[0];
    expect(leg(NOW - 13 * HOUR)).toMatchObject({ likely: true, planned: true });
    expect(leg(NOW - 600)).toMatchObject({ likely: true });
    expect(leg(NOW - 600)).not.toHaveProperty("planned");
  });

  test("a leg of a number that flies several is likely, planned, and never a bare yes", () => {
    const odds = [
      { origin: "SEA", destination: "SFO", probability: 0.2, n: 9 },
      { origin: "SFO", destination: "SAN", probability: 0.2, n: 9 },
    ];
    const word = (last_updated: number) =>
      undatedLegs(
        {
          upcoming: [
            {
              departure_airport: "SEA",
              arrival_airport: "SFO",
              departure_time: NOW + 5 * HOUR,
              departure_tz: "America/Los_Angeles",
              tail_number: "N805AK",
              aircraft_type: MAX8,
              airline: "AS",
              starlink: true,
              likely: true,
              wifiLabel: "",
              last_updated,
            },
          ],
          prediction: { probability: 0.2 },
        } as never,
        odds as never,
        NOW
      )?.[0].next?.word;
    expect(word(NOW - 600)).toBe("Likely yes");
    expect(word(NOW - 13 * HOUR)).toBe("Starlink planned for now");
  });
});

describe("sentences about several flights", () => {
  const likely: ListedDoubt = { likely: true };
  const planned: ListedDoubt = { likely: true, planned: true };

  test("a word that is true of every plane in them", () => {
    expect(sharedDoubt([likely, planned])).toBe("planned");
    expect(sharedDoubt([planned, {}])).toBeNull();
    expect(partDoubt([planned, likely, {}])).toBe(", 2 of them not certain");
    expect(partDoubt([likely, {}])).toBe(", 1 of them likely");
    expect(doubtNote(planned)).toBe(" (can change)");
    expect(doubtClause(planned)).toBe(", planned, not certain: listed, not confirmed");
    // Of the plane, which is as likely to have it as ever.
    expect(thatHasStarlink([planned])).toBe("that likely has Starlink");
    expect(doubtLegend([planned, likely])).toBe(
      "Likely: the plane is listed with Starlink, not confirmed. Planned: the plane is listed with Starlink, not confirmed, and can still be swapped."
    );
  });

  test("the airport's lead and snippet", () => {
    const board = buildAirportBoard(AIRLINES.AS, reader(), "SEA");
    expect(airportDek(board)).toContain("are on Starlink planes, 4 of them not certain, to ");
    const only = { ...board, departures: board.departures.filter((d) => d.likely) };
    expect(airportDek(only)).toContain("are planned on Starlink planes, to ");
    expect(airportMetaDescription(only, 400)).toContain("are planned on Starlink planes, to ");
  });

  test("the route's lead and snippet", () => {
    const board = buildRouteFlightBoard(AIRLINES.AS, reader(), "SEA", "SFO");
    const lead = routeLead(AIRLINES.AS, board);
    expect(lead).toContain("have a Starlink plane planned in the next 48 hours");
    const snippet = routeMetaDescription(AIRLINES.AS, board, ["AS330"], 400);
    expect(snippet).toContain("have a Starlink plane planned in the next 48 hours");
  });
});

test("a notice of a new plane says it is planned", () => {
  const leg: NoticeLeg = {
    dep: "SEA",
    arr: "SFO",
    tail: "N804AK",
    aircraft: MAX8,
    starlink: true,
    likely: true,
    departure_time: NOW + 40 * HOUR,
  };
  const sub = { flight_number: "AS333", dep_date: dateOf(40), origin: null };
  expect(noticeFor(sub, {}, [{ ...leg, planned: true }])?.body).toEndWith(
    "A Starlink plane is planned (listed, not confirmed), but this can still change."
  );
  expect(noticeFor(sub, {}, [leg])?.body).toEndWith(
    "It likely has Starlink: it is listed, not confirmed."
  );
});

describe("the pages that explain the words", () => {
  const text = async (path: string, host = AS) => plain((await bodyOf(app, path, host)).text);

  test("Alaska's say what planned means and what the figure rests on", async () => {
    const method = await text("/methodology");
    expect(method).toContain("How often a planned plane changes");
    expect(method).toContain("We measured this from Dec 23 to Dec 30, 2026,");
    expect(method).toContain("157 of 252 times");
    expect(method).toContain("170 of 204 times");
    expect(await text("/how-to-check")).toContain("A Starlink plane planned means");
    expect(await text("/how-to-check", SITES.hawaiian.canonicalHost)).not.toContain(
      "A Starlink plane planned means"
    );
  });

  test("the figure's passage goes when the figure does", async () => {
    setSystemTime(new Date(STALE * 1000));
    expect(await text("/methodology")).not.toContain("How often a planned plane changes");
    setSystemTime(new Date(NOW * 1000));
  });
});
