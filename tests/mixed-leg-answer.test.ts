/**
 * A dated flight page with no leg chosen, on a day its yes holds for only
 * some of the number's legs: the other leg flies a plane without Starlink, or
 * we hold no plane for it. The page answered a bare "Yes" with one plane and
 * no leg, so a traveller on the other leg read a yes that wasn't theirs. It
 * now names the legs its answer is for and says what we hold of the others.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { flightDayLegs } from "../src/api/check-flight-core";
import { STORED_SIGHTING_MAX_AGE_SEC, setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type DayLeg,
  inTravelOrder,
  renderFlightAnswer,
  unansweredLegs,
} from "../src/client/flight-answer";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  cardHeadline,
  jsonIsland,
  jsonOf,
  legRows,
  makeFreshDb,
  mcpTool,
  readableText,
  req,
  withDay,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const STALE_AFTER = STORED_SIGHTING_MAX_AGE_SEC;
// The clock is read once, here, and held at that reading while the file's
// tests run. Left running, a year's turn between this reading and a page
// parted them: one printed "Jan 1, 2027" where the other expected "Jan 1".
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
// Tomorrow by UTC; 15:00Z to 23:00Z fall on that same date at every US airport.
const DATE = isoDay(now + DAY);
const at = (hourUtc: number) => Math.floor(Date.parse(`${DATE}T00:00:00Z`) / 1000) + hourUtc * HOUR;

let db: Database;
let app: ReturnType<typeof createApp>;

function addStarlink(tail: string) {
  addPlane(db, tail, "Starlink", { aircraft: "Boeing 737-900" });
  addFleet(db, tail, "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY });
}

function addRoute(fn: string, origin: string, destination: string, seen: number, lastSeen: number) {
  db.query(
    `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES (?, ?, ?, 10800, ?, ?, ?)`
  ).run(fn, origin, destination, now - 200 * DAY, lastSeen, seen);
}

/** A leg an earlier lookup found on a plane we hold no schedule for. */
function addLogged(
  tail: string,
  fn: string,
  origin: string,
  destination: string,
  hour: number,
  seenAt = now - HOUR
) {
  logFlightAssignments(
    db,
    "UA",
    tail,
    [
      {
        flight_number: fn,
        departure_airport: origin,
        arrival_airport: destination,
        departure_time: at(hour),
        arrival_time: at(hour) + 3 * HOUR,
      },
    ],
    seenAt
  );
}

/** Legs the number was held on, on one earlier date: what makes one "the other leg". */
function heldTogether(fn: string, legs: [string, string][], daysAgo: number, airline = "UA") {
  logFlightAssignments(
    db,
    airline,
    "N9PAST",
    legs.map(([departure_airport, arrival_airport], i) => ({
      flight_number: fn,
      departure_airport,
      arrival_airport,
      departure_time: at(15 + 3 * i) - (daysAgo + 1) * DAY,
      arrival_time: at(17 + 3 * i) - (daysAgo + 1) * DAY,
    })),
    now - daysAgo * DAY
  );
}

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  for (const tail of ["N1YES", "N2YES", "N3YES", "N4YES", "N5YES", "N6YES", "N7YES", "N8YES"]) {
    addStarlink(tail);
  }
  addStarlink("N8TWO");
  addFleet(db, "N1NO", "negative", { verifiedWifi: "Viasat", verifiedAt: now - DAY });

  // UA403, as live on 27 Nov: FLL → ORD on a Starlink plane, and the number
  // also flies DEN → FLL, for which we hold no plane.
  addFlight(db, "N1YES", "UA403", "FLL", at(21), { arrivalAirport: "ORD" });
  addRoute("UA403", "FLL", "ORD", 1051, now - HOUR);
  addRoute("UA403", "DEN", "FLL", 77, now - DAY);
  heldTogether(
    "UA403",
    [
      ["DEN", "FLL"],
      ["FLL", "ORD"],
    ],
    3
  );
  // Old routings of the number, one of which would connect (ORD → TUL).
  addRoute("UA403", "ORD", "TUL", 176, now - 150 * DAY);
  addRoute("UA403", "MCI", "ORD", 14, now - 60 * DAY);

  // UA1700: the second leg is logged on a plane checked and found without Starlink.
  addFlight(db, "N2YES", "UA1700", "ORD", at(15), { arrivalAirport: "FLL" });
  addLogged("N1NO", "UA1700", "FLL", "IAD", 19);
  addRoute("UA1700", "ORD", "FLL", 40, now - HOUR);
  addRoute("UA1700", "FLL", "IAD", 38, now - HOUR);

  // UA1750 and UA1760: UA1700's day, with the lookup that found the second
  // leg's plane made just over a day ago, and just under.
  addFlight(db, "N2YES", "UA1750", "ORD", at(15), { arrivalAirport: "FLL" });
  addLogged("N1NO", "UA1750", "FLL", "IAD", 19, now - STALE_AFTER - 60);
  addFlight(db, "N2YES", "UA1760", "ORD", at(15), { arrivalAirport: "FLL" });
  addLogged("N1NO", "UA1760", "FLL", "IAD", 19, now - STALE_AFTER + HOUR);
  for (const fn of ["UA1750", "UA1760"]) {
    addRoute(fn, "ORD", "FLL", 40, now - HOUR);
    addRoute(fn, "FLL", "IAD", 38, now - HOUR);
  }

  // UA1710: the second leg is logged on a plane we have never checked.
  addFlight(db, "N3YES", "UA1710", "ORD", at(15), { arrivalAirport: "FLL" });
  addLogged("N77UNK", "UA1710", "FLL", "IAD", 19);
  addRoute("UA1710", "ORD", "FLL", 40, now - HOUR);

  // UA1720: one leg, with a recent route that does not connect (another day's routing).
  addFlight(db, "N4YES", "UA1720", "DEN", at(15), { arrivalAirport: "ORD" });
  addRoute("UA1720", "DEN", "ORD", 40, now - HOUR);
  addRoute("UA1720", "SFO", "EWR", 12, now - 2 * DAY);

  // UA1730: both legs on Starlink planes; the yes covers the day.
  addFlight(db, "N5YES", "UA1730", "ORD", at(15), { arrivalAirport: "FLL" });
  addFlight(db, "N6YES", "UA1730", "FLL", at(19), { arrivalAirport: "IAD" });
  addRoute("UA1730", "ORD", "FLL", 40, now - HOUR);
  addRoute("UA1730", "FLL", "IAD", 38, now - HOUR);

  // UA1740: some days it arrives from DEN, others from IAD. One place, one leg.
  addFlight(db, "N7YES", "UA1740", "FLL", at(21), { arrivalAirport: "ORD" });
  addRoute("UA1740", "FLL", "ORD", 90, now - HOUR);
  addRoute("UA1740", "DEN", "FLL", 60, now - DAY);
  addRoute("UA1740", "IAD", "FLL", 20, now - 2 * DAY);
  for (const daysAgo of [2, 5]) {
    heldTogether(
      "UA1740",
      [
        ["DEN", "FLL"],
        ["FLL", "ORD"],
      ],
      daysAgo
    );
  }
  heldTogether(
    "UA1740",
    [
      ["IAD", "FLL"],
      ["FLL", "ORD"],
    ],
    1
  );

  // UA2000: one leg held twice that date, on two planes.
  addFlight(db, "N8YES", "UA2000", "ORD", at(15), { arrivalAirport: "FLL" });
  addFlight(db, "N8TWO", "UA2000", "ORD", at(21), { arrivalAirport: "FLL" });
  addRoute("UA2000", "ORD", "FLL", 40, now - HOUR);

  // AS1900 on Alaska's own site: the same card, from the same rule.
  addPlane(db, "N1ASYES", "Starlink", { airline: "AS", aircraft: "Embraer E175" });
  addFleet(db, "N1ASYES", "confirmed", {
    airline: "AS",
    verifiedWifi: "Starlink",
    verifiedAt: now - DAY,
    aircraftType: "Embraer E175",
  });
  addFlight(db, "N1ASYES", "AS1900", "SEA", at(17), { arrivalAirport: "PDX", airline: "AS" });
  addRoute("AS1900", "SEA", "PDX", 60, now - HOUR);
  addRoute("AS1900", "PDX", "SFO", 55, now - DAY);
  heldTogether(
    "AS1900",
    [
      ["SEA", "PDX"],
      ["PDX", "SFO"],
    ],
    2,
    "AS"
  );
  db.query("INSERT INTO meta (key, value) VALUES ('AS:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );

  app = createApp(db);
});
afterAll(() => setAssignmentFetcher(null));

const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

async function page(path: string, host = UA) {
  const res = await app.dispatch(req(path, host));
  expect(res.status).toBe(200);
  const html = await res.text();
  const meta = (attr: string, name: string) =>
    decode(html.match(new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`))?.[1] ?? "");
  return {
    html,
    title: decode(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? ""),
    description: meta("name", "description"),
    ogDescription: meta("property", "og:description"),
    imageAlt: meta("property", "og:image:alt"),
    // The card keeps a date on one line with a no-break space.
    heading: cardHeadline(html),
    rows: legRows(html),
    tone: html.match(/data-tone="(\w+)"/)?.[1],
    text: readableText(html),
    flights: [
      ...html.matchAll(
        /"departureAirport":\{"@type":"Airport","iataCode":"([A-Z]{3})"\},"arrivalAirport":\{"@type":"Airport","iataCode":"([A-Z]{3})"\}/g
      ),
    ].map((m) => `${m[1]}-${m[2]}`),
  };
}

describe("a dated page, no leg chosen, whose yes holds for one leg only", () => {
  test("the other leg may not fly: the answer names its leg, and the preview both", async () => {
    const p = await page(`/check-flight/UA403/${DATE}`);
    const answer = withDay(/^UA403 on <day> has Starlink on FLL → ORD \(N1YES, verified\)$/, DATE);
    expect(p.heading).toMatch(answer);
    expect(p.imageAlt).toMatch(answer);
    expect(p.description).toStartWith(`${p.heading}. If flown, DEN → FLL: `);
    expect(p.description).toMatch(/%\. Aircraft can be swapped before departure\.$/);
    expect(p.ogDescription).toBe(p.description);
    // No surface opens with a yes that is true for one leg only.
    for (const line of [p.heading, p.description, p.imageAlt]) expect(line).not.toMatch(/^Yes/);
    expect(p.tone).toBe("partial");
    // The title asks about the date and names no leg: the page answers for both.
    expect(p.title).toMatch(withDay(/^Does UA403 on <day> Have Starlink Wi-Fi\?$/, DATE));
  });

  test("the structured data lists both legs in travel order, and no stale routing", async () => {
    const p = await page(`/check-flight/UA403/${DATE}`);
    expect(p.flights).toEqual(["DEN-FLL", "FLL-ORD"]);
  });

  test("the card shows the other leg and links its own page", async () => {
    const p = await page(`/check-flight/UA403/${DATE}`);
    // Held for other days only: never told as a leg of this one.
    expect(p.rows).toHaveLength(2);
    expect(p.rows[0]).toMatch(/DEN → FLL · no schedule or plane yet (About \d+|<1)% chance$/);
    expect(p.rows[1]).toMatch(/FLL → ORD · .* Yes$/);
    expect(p.text).not.toMatch(
      /The other leg that day|it may fly that day|Not known to us yet|also flies/
    );
    expect(decode(p.html)).toContain(
      `href="/check-flight/UA403/${DATE}?origin=DEN&destination=FLL"`
    );
  });

  test("the other leg is on a plane found without Starlink: a plain no for that leg", async () => {
    const p = await page(`/check-flight/UA1700/${DATE}`);
    expect(p.heading).toMatch(
      withDay(
        /^UA1700 on <day> has Starlink on ORD → FLL \(N2YES, verified\), not on FLL → IAD \(N1NO\)$/,
        DATE
      )
    );
    expect(p.description).toStartWith(`${p.heading}. `);
    expect(p.text).toContain("No Starlink");
    expect(p.flights).toEqual(["ORD-FLL", "FLL-IAD"]);
  });

  test("the other leg's plane was read over a day ago: no flat no, the read and its age instead", async () => {
    const p = await page(`/check-flight/UA1750/${DATE}`);
    expect(p.heading).toMatch(
      withDay(
        /^UA1750 on <day> has Starlink on ORD → FLL \(N2YES, verified\); FLL → IAD was on N1NO when we last read it, 24 hours ago$/,
        DATE
      )
    );
    // Nowhere else on the page does the old read stand as today's plane.
    for (const line of [p.heading, p.description, p.imageAlt, p.text]) {
      expect(line).not.toContain("not on FLL → IAD");
      expect(line).not.toContain("No Starlink");
      expect(line).not.toContain("which we haven't checked");
    }
    expect(p.text).toContain("Not confirmed now");
    expect(p.tone).toBe("partial");
    expect(p.flights).toEqual(["ORD-FLL", "FLL-IAD"]);
    const legs = flightDayLegs(AIRLINES.UA, createReaderFactory(db)("UA"), "UA1750", DATE, now);
    const iad = legs.find((l) => l.origin === "FLL");
    expect(iad).toMatchObject({ tail: null, starlink: null, dated: true });
    expect(iad?.lastRead).toMatchObject({ tail: "N1NO", starlink: false });
  });

  test("the same read just under a day old still gives the plain no", async () => {
    const p = await page(`/check-flight/UA1760/${DATE}`);
    expect(p.heading).toMatch(/, not on FLL → IAD \(N1NO\)$/);
    expect(p.text).toContain("No Starlink");
  });

  test("the other leg is on a plane we never checked: it is named, and not called a no", async () => {
    const p = await page(`/check-flight/UA1710/${DATE}`);
    expect(p.heading).toMatch(
      /has Starlink on ORD → FLL \(N3YES, verified\); FLL → IAD is on N77UNK, which we haven't checked$/
    );
    expect(p.text).toContain("Not checked yet");
    expect(p.text).not.toContain("No Starlink");
  });

  test("two routings into one airport count as one leg, the more usual one", async () => {
    const p = await page(`/check-flight/UA1740/${DATE}`);
    expect(p.rows).toHaveLength(2);
    expect(p.rows[0]).toContain("DEN → FLL");
    expect(p.rows[1]).toContain("FLL → ORD");
    expect(p.heading).not.toContain("IAD");
  });

  test("Alaska's site gives the same answer for its own number", async () => {
    const p = await page(`/check-flight/AS1900/${DATE}`, SITES.alaska.canonicalHost);
    expect(p.heading).toMatch(
      withDay(/^AS1900 on <day> has Starlink on SEA → PDX \(N1ASYES, [^)]+\)$/, DATE)
    );
    expect(p.rows).toHaveLength(2);
    expect(p.rows[0]).toMatch(/SEA → PDX · .* (Yes|Probably)$/);
    expect(p.rows[1]).toContain("PDX → SFO · no schedule or plane yet");
    expect(p.description).toStartWith(`${p.heading}. `);
    expect(p.flights).toEqual(["SEA-PDX", "PDX-SFO"]);
  });

  test("the share picture of a partial answer draws", async () => {
    const res = await app.dispatch(req(`/static/share/flight/UA403/${DATE}.png`, UA));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });
});

describe("pages whose answer already covers what it says keep their lines", () => {
  test("a leg-scoped page of the mixed day answers its own leg, as before", async () => {
    const p = await page(`/check-flight/UA403/${DATE}?origin=FLL&destination=ORD`);
    expect(p.heading).toMatch(
      withDay(/^Yes — UA403 on <day> has Starlink \(N1YES, verified\)$/, DATE)
    );
    expect(p.tone).toBe("yes");
    expect(p.html).not.toContain("dayLegs");
  });

  test("a one-leg flight with an unconnected recent route stays a plain yes", async () => {
    const p = await page(`/check-flight/UA1720/${DATE}`);
    expect(p.heading).toMatch(
      withDay(/^Yes — UA1720 on <day> has Starlink \(N4YES, verified\)$/, DATE)
    );
    expect(p.flights).toEqual(["DEN-ORD"]);
    expect(p.html).not.toContain("dayLegs");
  });

  test("two legs that both have Starlink stay a yes naming each plane", async () => {
    const p = await page(`/check-flight/UA1730/${DATE}`);
    expect(p.heading).toMatch(
      withDay(
        /^Yes — UA1730 on <day> has Starlink \(ORD → FLL on N5YES, FLL → IAD on N6YES, verified\)$/,
        DATE
      )
    );
    expect(p.html).not.toContain("dayLegs");
  });

  test("the API body of the mixed day keeps every key it had, and adds legs alone", async () => {
    const json = await jsonOf(app, `/api/check-flight?flight_number=UA403&date=${DATE}`, UA);
    expect(Object.keys(json)).toEqual(["hasStarlink", "confidence", "legs", "flights"]);
    expect(json.hasStarlink).toBe(true);
    expect(json.flights.map((f: { tail_number: string }) => f.tail_number)).toEqual(["N1YES"]);
  });

  test("a date with no aircraft yet hands the browser the number's legs, and prints none", async () => {
    const p = await page(`/check-flight/UA403/${isoDay(now + 20 * DAY)}`);
    expect(p.heading).not.toMatch(/FLL → ORD|DEN → FLL/);
    const config = jsonIsland<{ dayLegs?: DayLeg[] }>(p.html, "check-flight-config");
    expect(config.dayLegs?.map((l) => `${l.origin}-${l.destination}`).sort()).toEqual([
      "DEN-FLL",
      "FLL-ORD",
    ]);
  });
});

describe("the assistant's check_flight on a day its yes holds for some legs only", () => {
  const firstLine = (text: string) => text.split("\n")[0];
  const pageClauses = (heading: string) => heading.slice(heading.indexOf(" has Starlink on "));

  // The hub's flight pages redirect to the airline's site, whose page it matches.
  test.each([
    ["UA403", UA, UA],
    ["UA1700", UA, UA],
    ["UA1750", UA, UA],
    ["UA1710", UA, UA],
    ["UA403", SITES.airline.canonicalHost, UA],
    ["AS1900", SITES.alaska.canonicalHost, SITES.alaska.canonicalHost],
  ])("%s on %s opens as the page heads it, never with a yes", async (fn, host, pageHost) => {
    const { heading, rows } = await page(`/check-flight/${fn}/${DATE}`, pageHost);
    const { text, isError } = await mcpTool(app, host, "check_flight", {
      flight_number: fn,
      date: DATE,
    });
    expect(isError).toBe(false);
    // Alaska's page gives the type or our list as the reason, since no check
    // read the Wi-Fi; this answer's own words for how sure it is are pinned.
    const sure = (s: string) => (fn.startsWith("AS") ? s.replace(/\((N\w+), [^)]*\)/, "($1)") : s);
    // A leg that may not fly has its own line on the page; quoted alone, this
    // sentence has to name it too.
    const [clause, other] = firstLine(text).match(
      /; it may also fly (\w+ → \w+) \(no aircraft yet\)/
    ) ?? ["", null];
    expect(sure(firstLine(text).replace(clause, ""))).toBe(
      `⚠️ Starlink on some legs only — ${fn} on ${DATE}${sure(pageClauses(heading))}.`
    );
    const unscheduled = rows.filter((r) => r.includes("no schedule or plane yet"));
    expect(unscheduled).toHaveLength(other ? 1 : 0);
    if (other) expect(unscheduled[0]).toContain(other);
    expect(text).not.toContain("Yes!");
    expect(text).toContain("check_flight again with its origin and destination");
  });

  test("the leg with no plane is named, and the Starlink leg keeps its aircraft line", async () => {
    const { text } = await mcpTool(app, UA, "check_flight", { flight_number: "UA403", date: DATE });
    expect(firstLine(text)).toBe(
      `⚠️ Starlink on some legs only — UA403 on ${DATE} has Starlink on FLL → ORD (N1YES, verified); it may also fly DEN → FLL (no aircraft yet).`
    );
    expect(text).toContain("- UA403 (FLL→ORD) on Boeing 737-900 tail N1YES");
  });

  test("an ask whose airports can't be placed answers the whole day, and still says why", async () => {
    for (const [leg, reason] of [
      [{ origin: "XXX", destination: "ORD" }, "unrecognized airport code"],
      [{ origin: "FLL", destination: "FLL" }, "origin and destination are the same"],
    ] as const) {
      const { text } = await mcpTool(app, UA, "check_flight", {
        flight_number: "UA403",
        date: DATE,
        ...leg,
      });
      expect(firstLine(text)).toStartWith("⚠️ Starlink on some legs only — UA403 on ");
      expect(text).toContain(
        `Couldn't scope to one leg (${reason}); this answer covers every leg of UA403.`
      );
    }
  });

  test("an ask for the Starlink leg, a one-leg day and a day all on Starlink stay a plain yes", async () => {
    for (const args of [
      { flight_number: "UA403", date: DATE, origin: "FLL", destination: "ORD" },
      { flight_number: "UA1720", date: DATE },
      { flight_number: "UA1730", date: DATE },
    ]) {
      const { text } = await mcpTool(app, UA, "check_flight", args);
      expect(text).toStartWith("✈️ Yes! Flight ");
      expect(text).not.toContain("some legs only");
    }
  });
});

describe("one leg held twice on a date with two planes", () => {
  test("the two are told apart by departure time, in the answer and on its leg page", async () => {
    const twice =
      /\(ORD → FLL \d{1,2}:\d\d [AP]M \w+ on N8YES, ORD → FLL \d{1,2}:\d\d [AP]M \w+ on N8TWO, verified\)$/;
    const p = await page(`/check-flight/UA2000/${DATE}`);
    expect(p.heading).toMatch(twice);
    const [first, second] = p.heading.match(/\d{1,2}:\d\d [AP]M/g) ?? [];
    expect(first).not.toBe(second);
    const scoped = await page(`/check-flight/UA2000/${DATE}?origin=ORD&destination=FLL`);
    expect(scoped.heading).toMatch(twice);
  });
});

describe("the answer card's partial yes, from the API body and the page's legs", () => {
  const ctx: AnswerContext = {
    flightNumber: "UA403",
    date: DATE,
    daysOut: 1,
    origin: "DEN",
    originZone: "America/Denver",
    nowSec: now,
    airlineName: "United Airlines",
    zoneFor: () => "America/New_York",
    liveTv: { likely: "Live TV: likely.", possible: "Live TV: possible.", no: "Live TV: no." },
    watchEnabled: false,
    routePlannerEnabled: true,
    tailPages: true,
    host: UA,
  };
  const flight = (tail: string, from: string, to: string, hour: number) => ({
    tail_number: tail,
    aircraft_type: "Boeing 737-924(ER)",
    flight_number: "UA403",
    departure_airport: from,
    arrival_airport: to,
    departure_time: at(hour),
    fleet_type: "mainline",
  });
  const usual = (origin: string, destination: string): DayLeg => ({
    origin,
    destination,
    departure_time: null,
    tail: null,
    starlink: null,
    dated: false,
  });
  const yes = (flights: ReturnType<typeof flight>[]) => ({
    hasStarlink: true,
    confidence: "verified",
    flights,
  });

  test("the browser's re-check reaches the same card from the number's full leg list", () => {
    const dayLegs = [usual("FLL", "ORD"), usual("DEN", "FLL")];
    const answer = renderFlightAnswer(yes([flight("N1YES", "KFLL", "KORD", 21)]), {
      ...ctx,
      dayLegs,
    });
    expect(answer.tone).toBe("partial");
    expect(answer.headline).toMatch(/has Starlink on FLL → ORD \(N1YES, verified\)$/);
    expect(answer.html).toContain("UA403 also flies DEN → FLL on some days. We have no aircraft ");
    expect(answer.yesLegs).toEqual(["FLL → ORD"]);
    // Trimmed to the uncovered legs, as the server stores them, it reads the same.
    const trimmed = unansweredLegs([flight("N1YES", "FLL", "ORD", 21)], dayLegs);
    expect(trimmed).toEqual([usual("DEN", "FLL")]);
    expect(
      renderFlightAnswer(yes([flight("N1YES", "FLL", "ORD", 21)]), { ...ctx, dayLegs: trimmed })
    ).toEqual(answer);
  });

  test("three legs, the middle one with Starlink: both others are named, in travel order", () => {
    const dayLegs = [usual("ORD", "IAD"), usual("FLL", "ORD"), usual("DEN", "FLL")];
    const answer = renderFlightAnswer(yes([flight("N1YES", "FLL", "ORD", 21)]), {
      ...ctx,
      dayLegs,
    });
    expect(answer.html.match(/also flies \w+ → \w+/g)).toEqual([
      "also flies DEN → FLL",
      "also flies ORD → IAD",
    ]);
    expect(answer.rest).toBe(
      "DEN → FLL may fly: no aircraft yet. ORD → IAD may fly: no aircraft yet."
    );
    expect(inTravelOrder([...dayLegs]).map((l) => `${l.origin}-${l.destination}`)).toEqual([
      "DEN-FLL",
      "FLL-ORD",
      "ORD-IAD",
    ]);
  });

  test("a hostile tail and airport in the page's legs are printed as text", () => {
    const answer = renderFlightAnswer(yes([flight("N1YES", "FLL", "ORD", 21)]), {
      ...ctx,
      dayLegs: [
        {
          origin: "ORD",
          destination: '"><img src=x>',
          departure_time: null,
          tail: "<script>",
          starlink: false,
          dated: true,
        },
      ],
    });
    expect(answer.html).not.toContain("<img");
    expect(answer.html).not.toContain("<script>");
  });

  test("with no legs handed over, or a yes that names no leg, the yes reads as before", () => {
    const plain = renderFlightAnswer(yes([flight("N1YES", "FLL", "ORD", 21)]), ctx);
    expect(plain.headline).toMatch(
      withDay(/^Yes — UA403 on <day> has Starlink \(N1YES, verified\)$/, DATE, now * 1000)
    );
    expect(plain.yesLegs).toBeUndefined();
    const unnamed = renderFlightAnswer(
      yes([{ ...flight("N1YES", "FLL", "ORD", 21), departure_airport: "", arrival_airport: "" }]),
      { ...ctx, dayLegs: [usual("DEN", "FLL")] }
    );
    expect(unnamed.tone).toBe("yes");
  });
});
