/**
 * A plane only the community sheet lists reads as "probably" wherever it is
 * named: on every page, in every tool's answer, feed and calendar. One such
 * plane and one we verified fly the same day; each surface that names the
 * first is read here for a sentence that would make a plain yes of it.
 */

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import type { LatestFlight } from "../src/api/latest-flights";
import { checkAnyLead } from "../src/client/flight-search";
import {
  latestFlightsCount,
  latestFlightsCounts,
} from "../src/components/check-flight/latest-flights";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addIndexingHistory,
  addPlane,
  bodyOf,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  sectionOf,
  utc,
} from "./helpers";

const HOST = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const NOW = utc("2027-01-10T15:00:00Z");
const DATE = "2027-01-11";
const DEPARTS = utc("2027-01-11T20:00:00Z");
const DAY = 86_400;
const LISTED = "N555ZZ";
const CHECKED = "N556ZZ";

function fixture(): Database {
  const db = makeFreshDb();
  for (const [tail, verified] of [
    [LISTED, false],
    [CHECKED, true],
  ] as const) {
    addPlane(db, tail, verified ? "Starlink" : null);
    addFleet(db, tail, "confirmed", {
      verifiedWifi: verified ? "Starlink" : null,
      verifiedAt: verified ? NOW - 6 * DAY : null,
    });
  }
  db.query(
    "UPDATE starlink_planes SET listed_at = ?, DateFound = '2027-01-05' WHERE TailNumber = ?"
  ).run(NOW - 5 * DAY, LISTED);
  for (const at of [6, 7, 8]) {
    db.query(
      `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink,
         wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
       VALUES (?, 'united', ?, 1, 'Starlink', 'Boeing 737-900', 'UA2222', 1, 'UA')`
    ).run(CHECKED, NOW - at * DAY);
  }
  const fly = (tail: string, flight: string, from: string, to: string, at: number) => {
    addFlight(db, tail, flight, from, at, { arrivalAirport: to, lastUpdated: NOW - 600 });
    logFlightAssignments(
      db,
      "UA",
      tail,
      [
        {
          flight_number: flight,
          departure_airport: from,
          arrival_airport: to,
          departure_time: at,
          arrival_time: at + 3 * 3600,
        },
      ],
      NOW - 600
    );
  };
  fly(LISTED, "UA1111", "SFO", "DEN", DEPARTS);
  fly(LISTED, "UA1113", "DEN", "SFO", NOW + 3 * 3600);
  fly(CHECKED, "UA2222", "SFO", "ORD", DEPARTS + 3600);
  addIndexingHistory(db, LISTED, "SFO", "DEN", NOW);
  for (let d = 1; d <= 4; d++) fly(LISTED, "UA1111", "SFO", "DEN", DEPARTS - d * DAY);
  return db;
}

/** Visible text in sentences, a heading, cell or list row standing alone. */
const sentences = (body: string) =>
  body
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/g, "")
    .replace(/<\/(p|li|tr|div|h\d|dd|dt|section|summary|title)>|<br\s*\/?>/g, "\n")
    .replace(/<meta[^>]*content="([^"]*)"[^>]*>/g, "\n$1\n")
    .replace(/<[^>]+>/g, " ")
    .split(/\n|(?<=[.?!]) /)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l !== "" && !l.endsWith("?"));

const PLAIN_YES =
  /\bYes\b|\bhas Starlink|\bnow has\b|on a Starlink plane|verified Starlink aircraft|Starlink confirmed|· Starlink\b/;
const HEDGED = /probabl|not yet verified|whether/i;

/** The sentences that name `plane` or one of its flights and say a plain yes. */
const plainYeses = (body: string, plane: RegExp) =>
  sentences(body).filter((l) => plane.test(l) && PLAIN_YES.test(l) && !HEDGED.test(l));

const THE_LISTED = /N555ZZ|UA111[13]/;
const THE_CHECKED = /N556ZZ|UA2222/;

/** Each address, and what it has to say of the listed plane. */
const PAGES: Array<[path: string, says: RegExp]> = [
  ["/", /1 confirmed on united\.com, 1 probable/],
  ["/fleet", /Probably Starlink \(listed, not yet verified\)/],
  [`/fleet/${LISTED}`, /Probably\. N555ZZ probably has Starlink/],
  ["/check-flight/UA1111", /Probably Starlink/],
  [`/check-flight/UA1111/${DATE}`, /Probably — UA1111 on Jan 11 has Starlink/],
  ["/check-flight/UA1113/2027-01-10", /Probably — UA1113 on Jan 10 has Starlink/],
  ["/route-planner/SFO/DEN", /probably/i],
  ["/routes/SFO", /3 United departures .* on Starlink planes, 2 of them probably/],
  ["/routes/DEN", /1 United departure .* is probably on a Starlink plane/],
  ["/newly-equipped", /Probably Starlink \(listed, not yet verified\)/],
  ["/feed.xml", /N555ZZ \(Boeing 737-900\) probably has Starlink \(listed, not yet verified\)/],
  ["/data/starlink-tails.csv", /N555ZZ,.*,listed/],
  ["/llms.txt", /The page gives both parts, now 1 confirmed on united\.com, 1 probable/],
  [`/cal/UA1111/${DATE}.ics`, /SUMMARY:UA1111 SFO→DEN · Probably Starlink/],
];

const FLIGHT = { flight_number: "UA1111", date: DATE };
const PAIR = { origin: "SFO", destination: "DEN" };
const TOOLS: Array<[tool: string, args: Record<string, unknown>, says: RegExp]> = [
  ["check_flight", FLIGHT, /^Probably — UA1111/],
  ["predict_flight_starlink", FLIGHT, /Probably — UA1111/],
  ["search_starlink_flights", PAIR, /tail N555ZZ, probably: listed, not yet verified/],
  ["list_starlink_aircraft", {}, /Probably \(listed, not yet verified\): N555ZZ/],
  ["get_fleet_stats", {}, /1 confirmed on united\.com, 1 probable/],
];

describe("a listed plane beside a verified one", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    setSystemTime(new Date(NOW * 1000));
    setAssignmentFetcher(async () => []);
    db = fixture();
    app = createApp(db);
  });
  afterEach(() => {
    setSystemTime();
    setAssignmentFetcher(null);
    db.close();
  });

  test.each(PAGES)("%s", async (path, says) => {
    const { status, text } = await bodyOf(app, path, HOST);
    expect(status).toBe(200);
    expect(sentences(text).join(" ")).toMatch(says);
    expect(plainYeses(text, THE_LISTED)).toEqual([]);
  });

  test.each(TOOLS)("the tool %s", async (tool, args, says) => {
    const { text } = await mcpTool(app, HOST, tool, args);
    expect(text).toMatch(says);
    expect(plainYeses(text, THE_LISTED)).toEqual([]);
  });

  test("a listed plane our check has read once: the log tells the same as its own page", async () => {
    const log = async () =>
      sentences(readableText((await bodyOf(app, "/newly-equipped", HOST)).text)).filter((l) =>
        l.includes("of ours on")
      );
    expect(await log()).toEqual([]);
    const readOnce = (at: number) =>
      db
        .query(
          `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink,
             wifi_provider, aircraft_type, flight_number, tail_confirmed, airline)
           VALUES (?, 'united', ?, 1, 'Starlink', 'Boeing 737-900', 'UA1111', 1, 'UA')`
        )
        .run(LISTED, at);
    readOnce(NOW - 4 * DAY);
    expect(await log()).toEqual([
      "One check of ours on united.com has read Starlink on it, and it takes at least two before we call an aircraft verified.",
    ]);
    expect((await bodyOf(app, `/fleet/${LISTED}`, HOST)).text).toContain(
      "One check of ours on united.com read Starlink on it."
    );
    readOnce(NOW - 3 * DAY);
    expect(await log()).toEqual([
      "2 checks of ours on united.com read Starlink on it, but they have not settled it.",
    ]);
  });

  test("the two public addresses: true, never verified, and why", async () => {
    for (const [path, host] of [
      [`/api/check-flight?flight_number=UA1111&date=${DATE}`, HOST],
      [`/api/check-any-flight?flight_number=UA1111&date=${DATE}`, HUB],
    ]) {
      expect(await jsonOf(app, path, host)).toMatchObject({
        hasStarlink: true,
        confidence: "likely",
        listing: { tail_number: LISTED, listed_at: NOW - 5 * DAY },
      });
    }
  });

  test("the hub's flight box", async () => {
    const body = (flight: string) =>
      jsonOf(app, `/api/check-any-flight?flight_number=${flight}&date=${DATE}`, HUB);
    expect(checkAnyLead(await body("UA1111"), false)?.label).toBe("Probably Starlink");
    expect(checkAnyLead(await body("UA2222"), false)?.label).toBe("Starlink");
  });

  test("the rule finds the plain yes of the plane we verified", async () => {
    const { text } = await bodyOf(app, `/check-flight/UA2222/${DATE}`, HOST);
    expect(plainYeses(text, THE_CHECKED)).not.toEqual([]);
  });
});

describe("a plane on its first day on the sheet, on its flight's page", () => {
  let db: Database;
  beforeEach(() => {
    setSystemTime(new Date(NOW * 1000));
    setAssignmentFetcher(async () => []);
    db = fixture();
    db.query("UPDATE united_fleet SET starlink_status = 'unknown' WHERE tail_number = ?").run(
      LISTED
    );
    db.query(
      "UPDATE starlink_planes SET listing_hold = 'new', listed_at = ? WHERE TailNumber = ?"
    ).run(NOW - 3600, LISTED);
  });
  afterEach(() => {
    setSystemTime();
    setAssignmentFetcher(null);
    db.close();
  });
  const page = async () => {
    const { text } = await bodyOf(createApp(db), "/check-flight/UA1111", HOST);
    return {
      text: readableText(text),
      past: readableText(sectionOf(text, "Latest UA1111 flights")),
    };
  };

  test("its next and its past flights say Not confirmed, never that it has none", async () => {
    const { text, past } = await page();
    expect(text).toMatch(/Next UA1111 departures.*N555ZZ.*Not confirmed/s);
    expect(text).not.toContain("Not Starlink");
    expect(past).toMatch(/N555ZZ.*Not confirmed/s);
    expect(past).toContain("3 were on one not confirmed yet.");
    expect(past).not.toContain("No Starlink");
  });

  /** Our checks settle on another system after the sheet listed it. */
  const readViasat = () => {
    db.query(
      "UPDATE united_fleet SET starlink_status = 'negative', verified_wifi = 'Viasat', verified_at = ? WHERE tail_number = ?"
    ).run(NOW - 60, LISTED);
    db.query(
      "UPDATE starlink_planes SET listing_hold = NULL, verified_wifi = 'Viasat', verified_at = ? WHERE TailNumber = ?"
    ).run(NOW - 60, LISTED);
  };
  const ownWord = async () =>
    (await bodyOf(createApp(db), `/fleet/${LISTED}`, HOST)).text.match(
      /name="description" content="(No|Not confirmed)\./
    )?.[1];

  test("once we read another system on it, they still say what its own page says", async () => {
    readViasat();
    expect(await ownWord()).toBe("Not confirmed");
    const { past } = await page();
    expect(past).toMatch(/N555ZZ.*Not confirmed/s);
    expect(past).not.toContain("No Starlink");
  });

  test("once its page says No, so do they", async () => {
    readViasat();
    db.query("UPDATE starlink_planes SET DateFound = '2026-11-20' WHERE TailNumber = ?").run(
      LISTED
    );
    expect(await ownWord()).toBe("No");
    const { past } = await page();
    expect(past).toMatch(/N555ZZ.*No Starlink/s);
    expect(past).not.toContain("onfirmed");
  });
});

test("the sentence over the past flights, by how many planes wait", () => {
  const flight = (o: Partial<LatestFlight>): LatestFlight => ({
    date: "2027-01-09",
    origin: "SFO",
    destination: "DEN",
    tail: LISTED,
    type: null,
    starlink: false,
    ...o,
  });
  const waits = flight({ unconfirmed: true });
  const unchecked = flight({ unconfirmed: true, reads: "none" });
  const said = (...flights: LatestFlight[]) => latestFlightsCount("UA1", flights);
  expect(said(waits)).toBe(
    "The last UA1 departure we saw was on a plane whose Starlink isn't confirmed yet."
  );
  expect(said(waits, flight({}), flight({ starlink: true }))).toBe(
    "1 of the last 3 UA1 departures we saw was on a plane that has Starlink now; 1 was on one not confirmed yet."
  );
  // No list speaks for these two, so nothing hints at Starlink.
  expect(said(flight({ unconfirmed: true, reads: "unsettled" }))).toBe(
    "The last UA1 departure we saw was on a plane whose Wi-Fi we haven't confirmed yet."
  );
  expect(said(unchecked)).toBe(
    "The last UA1 departure we saw was on a plane whose Wi-Fi we haven't checked yet."
  );
  expect(said(unchecked, waits, flight({ assigned: true }), flight({ starlink: true }))).toBe(
    "1 of the last 4 UA1 departures we saw was on a plane that has Starlink now; 1 was on one not confirmed yet; for 1 we haven't checked the plane's Wi-Fi yet; for 1 we can't confirm which plane flew."
  );
  expect(said(flight({}), flight({ starlink: true }))).toBe(
    "1 of the last 2 UA1 departures we saw was on a plane that has Starlink now."
  );
});

test("legs with one departure each, of which the same is to be said, share a sentence", () => {
  const on = (leg: string, ...flown: Partial<LatestFlight>[]) => ({
    leg,
    on: flown.map((o) => {
      const [origin, destination] = leg.split(" → ");
      return {
        date: "2027-01-09",
        origin,
        destination,
        tail: LISTED,
        type: null,
        starlink: false,
        ...o,
      };
    }),
  });
  const said = (...legs: ReturnType<typeof on>[]) => latestFlightsCounts("UA1", legs);
  const unsure = { assigned: true };

  expect(
    said(
      on("HNL → MAJ", unsure),
      on("MAJ → KWA", unsure),
      on("KWA → KSA", unsure, unsure),
      on("KSA → PNI", unsure)
    )
  ).toBe(
    "We can't confirm which planes flew the last departures we saw of UA1 HNL → MAJ, MAJ → KWA and KSA → PNI. We can't confirm which plane flew the last 2 UA1 KWA → KSA departures we saw."
  );
  expect(said(on("SFO → NRT", {}), on("NRT → KHH", { starlink: true }), on("KHH → NRT", {}))).toBe(
    "The last departures we saw of UA1 SFO → NRT and KHH → NRT were on planes that don't have Starlink now. The last UA1 NRT → KHH departure we saw was on a plane that has Starlink now."
  );
  for (const [flown, end] of [
    [{ starlink: true }, "that have Starlink now."],
    [{ starlink: true, probably: true }, "that probably have Starlink now."],
    [{ unconfirmed: true }, "whose Starlink isn't confirmed yet."],
    [{ unconfirmed: true, reads: "none" }, "whose Wi-Fi we haven't checked yet."],
    [{ unconfirmed: true, reads: "unsettled" }, "whose Wi-Fi we haven't confirmed yet."],
  ] as const) {
    expect(said(on("SFO → NRT", flown), on("NRT → KHH", flown))).toBe(
      `The last departures we saw of UA1 SFO → NRT and NRT → KHH were on planes ${end}`
    );
  }
  // A count with a number in it stays its own flight's.
  expect(said(on("SFO → NRT", {}, {}), on("NRT → KHH", {}, {}))).toBe(
    "0 of the last 2 UA1 SFO → NRT departures we saw were on a plane that has Starlink now. 0 of the last 2 UA1 NRT → KHH departures we saw were on a plane that has Starlink now."
  );
});
