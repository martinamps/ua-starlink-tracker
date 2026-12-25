/**
 * A no that is for only some of a number's legs that day. United flies some
 * numbers on two legs, often on two planes: UA1621 on 25 Dec 2026 had LAX → MCO
 * on a plane without Starlink and MCO → SFO on a plane nobody had assigned yet,
 * about even odds by its own leg page. Every surface asked for UA1621 said no,
 * full stop, so a traveller on MCO → SFO read a no that wasn't theirs.
 *
 * `hasStarlink` stays false. Beside it the answer names the leg it is for and
 * says what we hold of the others: the mirror of tests/mixed-leg-answer.test.ts.
 * Seeded on a fresh database; no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { STORED_SIGHTING_MAX_AGE_SEC, setAssignmentFetcher } from "../src/api/flight-verdict";
import { flightSharePicture } from "../src/api/share-picture";
import {
  type AnswerContext,
  type CheckFlightBody,
  renderFlightAnswer,
} from "../src/client/flight-answer";
import { checkAnyHtml, checkAnyLead } from "../src/client/flight-search";
import type { FlightFacts } from "../src/components/check-flight/types";
import { departureLocalDate, logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addFlight,
  addPlane,
  bodyOf,
  jsonIsland,
  jsonOf,
  makeFreshDb,
  mcpTool,
  readableText,
  req,
  withDay,
} from "./helpers";

const UA = SITES.united.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);
// Tomorrow by UTC; 15:00Z to 23:00Z fall on that same date at every US airport.
const DATE = new Date((now + DAY) * 1000).toISOString().slice(0, 10);
const at = (hourUtc: number) => Math.floor(Date.parse(`${DATE}T00:00:00Z`) / 1000) + hourUtc * HOUR;

type AssignmentFetcher = NonNullable<Parameters<typeof setAssignmentFetcher>[0]>;
type Pair = [origin: string, destination: string];
const LAX_MCO: Pair = ["LAX", "MCO"];
const MCO_SFO: Pair = ["MCO", "SFO"];

let db: Database;
let app: ReturnType<typeof createApp>;

const STARLINK = ["N1YES", "N2YES", "N3YES"];
const OTHER = ["N1OLD", "N2OLD", "N3OLD"];

/** A week of the number flying both legs a day, the second on a Starlink plane every other day. */
function flownTogether(fn: string, legs: Pair[]) {
  for (const [from, to] of legs) {
    db.query(
      `INSERT INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, ?, ?, 7200, ?, ?, 20)`
    ).run(fn, from, to, now - 30 * DAY, now - HOUR);
  }
  const put = db.query(
    `INSERT INTO flight_assignment_log
       (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
        starlink, departure_time, arrival_time, first_seen, last_seen)
     VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
  );
  for (let d = 2; d <= 9; d++) {
    legs.forEach(([from, to], i) => {
      const dep = at(15 + 3 * i) - d * DAY;
      const tail = (i > 0 && d % 2 ? STARLINK : OTHER)[d % 3];
      put.run(fn, departureLocalDate(from, dep), from, to, tail, dep, dep + 2 * HOUR, dep, dep);
    });
  }
}

/** What a live lookup returns: the legs earlier lookups found, bar the ones read long ago. */
const live = new Map<string, Awaited<ReturnType<AssignmentFetcher>>>();

/** A leg an earlier lookup found on a plane the flight updater doesn't follow. */
function logged(tail: string, fn: string, [from, to]: Pair, hour: number, seenAt = now - HOUR) {
  const times = { departure_time: at(hour), arrival_time: at(hour) + 2 * HOUR };
  const leg = { flight_number: fn, departure_airport: from, arrival_airport: to, ...times };
  logFlightAssignments(db, "UA", tail, [leg], seenAt);
  if (now - seenAt > STORED_SIGHTING_MAX_AGE_SEC) return;
  const found = { tail_number: tail, aircraft_model: "B39M", origin: from, destination: to };
  live.set(fn, [...(live.get(fn) ?? []), { ...found, ...times }]);
}

/** A leg in our schedule on a listed plane whose check found other Wi-Fi. */
const scheduled = (tail: string, fn: string, [from, to]: Pair, hour: number) =>
  addFlight(db, tail, fn, from, at(hour), { arrivalAirport: to, lastUpdated: now - HOUR });

beforeAll(() => {
  setAssignmentFetcher(async (fn) => live.get(fn) ?? []);
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  for (const t of STARLINK) {
    addPlane(db, t, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, t, "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY });
  }
  for (const t of [...OTHER, "N1NO", "N2NO"]) {
    addFleet(db, t, "negative", {
      aircraftType: "Boeing 737 MAX 9",
      verifiedWifi: "Viasat",
      verifiedAt: now - DAY,
    });
  }
  addPlane(db, "N3NEG");
  addFleet(db, "N3NEG", "negative", { verifiedWifi: "Panasonic", verifiedAt: now - DAY });

  // UA1621, as live for 25 Dec: the first leg's plane read back from an earlier
  // lookup. UA1616: the same day, its plane in our own schedule.
  for (const fn of ["UA1621", "UA1616", "UA1630", "UA1631", "UA1632", "UA1633"]) {
    flownTogether(fn, [LAX_MCO, MCO_SFO]);
  }
  logged("N1NO", "UA1621", LAX_MCO, 15);
  scheduled("N3NEG", "UA1616", LAX_MCO, 15);
  // UA1630 and UA1631: both legs on planes without Starlink. A no for the day.
  logged("N1NO", "UA1630", LAX_MCO, 15);
  logged("N2NO", "UA1630", MCO_SFO, 18);
  scheduled("N3NEG", "UA1631", LAX_MCO, 15);
  logged("N2NO", "UA1631", MCO_SFO, 18);
  // UA1632: the second leg's plane was read too long ago to name.
  scheduled("N3NEG", "UA1632", LAX_MCO, 15);
  logged("N2NO", "UA1632", MCO_SFO, 18, now - STORED_SIGHTING_MAX_AGE_SEC - HOUR);
  // UA1633: the second leg is on a plane no check of ours has read.
  scheduled("N3NEG", "UA1633", LAX_MCO, 15);
  logged("N7UNK", "UA1633", MCO_SFO, 18);
  // UA1640: one leg a day. UA1650: three, two of them known to have no Starlink.
  flownTogether("UA1640", [LAX_MCO]);
  logged("N1NO", "UA1640", LAX_MCO, 15);
  flownTogether("UA1650", [["DEN", "LAX"], LAX_MCO, MCO_SFO]);
  logged("N1NO", "UA1650", ["DEN", "LAX"], 13);
  logged("N2NO", "UA1650", LAX_MCO, 16);

  // UA1655: the no is for the second leg; the first we know from other days only.
  flownTogether("UA1655", [LAX_MCO, MCO_SFO]);
  logged("N1NO", "UA1655", MCO_SFO, 18);

  // UA1660: two planes without Starlink leave LAX for two airports, and the log
  // holds a third leg out of LAX whose plane moved off it.
  scheduled("N3NEG", "UA1660", LAX_MCO, 15);
  scheduled("N3NEG", "UA1660", ["LAX", "DEN"], 19);
  logged("N1YES", "UA1660", ["LAX", "ORD"], 22);

  // UA1670 and UA1671: one leg a day, moved to a plane no check has read. Our
  // schedule still has the old plane for the first; for the second the lookup
  // returns both, the unread one first.
  scheduled("N3NEG", "UA1670", LAX_MCO, 15);
  logged("N7UNK", "UA1670", LAX_MCO, 15);
  logged("N7UNK", "UA1671", LAX_MCO, 15);
  logged("N1NO", "UA1671", LAX_MCO, 18);

  app = createApp(db);
});
afterAll(() => setAssignmentFetcher(null));

const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&amp;/g, "&");

async function page(path: string) {
  const { status, text: html } = await bodyOf(app, path, UA);
  expect(status).toBe(200);
  const meta = (attr: string, name: string) =>
    decode(html.match(new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`))?.[1] ?? "");
  return {
    html,
    text: readableText(html),
    heading: decode(html.match(/<h2 class="font-display[^>]*>(.*?)<\/h2>/)?.[1] ?? "")
      .replace(/<[^>]+>/g, "")
      .replace(/\u00a0/g, " "),
    tone: html.match(/data-tone="(\w+)"/)?.[1],
    description: meta("name", "description"),
    imageAlt: meta("property", "og:image:alt"),
    flights: [
      ...html.matchAll(
        /"departureAirport":\{"@type":"Airport","iataCode":"([A-Z]{3})"\},"arrivalAirport":\{"@type":"Airport","iataCode":"([A-Z]{3})"\}/g
      ),
    ].map((m) => `${m[1]}-${m[2]}`),
  };
}
const dated = (fn: string, leg = "") => page(`/check-flight/${fn}/${DATE}${leg}`);
const api = (fn: string, leg = "") =>
  jsonOf(app, `/api/check-flight?flight_number=${fn}&date=${DATE}${leg}`, UA);
const any = (fn: string) =>
  jsonOf(app, `/api/check-any-flight?flight_number=${fn}&date=${DATE}`, HUB);

/** The other leg, held for other days only: never told as a leg of this one. */
const NO_PLANE =
  /This number may also fly MCO → SFO that day, as on some other days\. We have no aircraft for that leg yet: (about \d+%) chance of Starlink if it flies\./;
const MAY_FLY = "Another leg it may fly that day";

describe("the dated page of a day whose no is for one leg", () => {
  for (const fn of ["UA1621", "UA1616"]) {
    test(`${fn}: the headline names the leg, short enough for a phone`, async () => {
      const p = await dated(fn);
      expect(p.heading).toMatch(
        withDay(/^No Starlink (so far )?on UA16\d\d LAX → MCO on <day>$/, DATE)
      );
      expect(p.heading.length).toBeLessThan(50);
      expect(p.tone).toBe("no");
      expect(p.imageAlt).toContain(p.heading);
      expect(p.text).not.toContain(`${fn} on ${DATE} doesn't have Starlink`);
    });

    test(`${fn}: the other leg stands in the card with the odds its own page gives`, async () => {
      const p = await dated(fn);
      expect(p.text).toContain(MAY_FLY);
      expect(p.text).toContain("May not fly. We know this leg from other days");
      expect(p.text).toMatch(/About \d+% chance of Starlink, if it flies/);
      const odds = p.text.match(/(About \d+%) chance of Starlink/)?.[1] ?? "";
      expect(odds).not.toBe("");
      const own = "?origin=MCO&destination=SFO";
      expect(decode(p.html)).toContain(`href="/check-flight/${fn}/${DATE}${own}"`);
      expect((await dated(fn, own)).heading).toStartWith(`${odds} chance ${fn} on `);
    });

    test(`${fn}: the preview says both, and the structured data lists both legs`, async () => {
      const p = await dated(fn);
      expect(p.description).toContain(p.heading);
      // Whole, odds included: a preview's line is cut at a length.
      expect(p.description).toMatch(/ If flown, MCO → SFO: about \d+%\. Aircraft can be swapped/);
      expect(p.flights).toEqual(["LAX-MCO", "MCO-SFO"]);
    });

    test(`${fn}: the browser's re-check draws the headline and legs the page was sent with`, async () => {
      const p = await dated(fn);
      const ctx: AnswerContext = {
        ...jsonIsland<AnswerContext>(p.html, "check-flight-config"),
        nowSec: now,
        zoneFor: () => undefined,
      };
      const redrawn = renderFlightAnswer((await api(fn)) as CheckFlightBody, ctx);
      expect(redrawn.headline).toBe(p.heading);
      expect(redrawn.noLegs).toEqual(["LAX → MCO"]);
      expect(readableText(redrawn.html)).toContain(MAY_FLY);
    });
  }

  test("two legs known to have none and a third unknown: the headline names both", async () => {
    const p = await dated("UA1650");
    expect(p.heading).toMatch(
      withDay(/^No Starlink on UA1650 DEN → LAX or LAX → MCO on <day>$/, DATE)
    );
    expect(p.text).toMatch(/About \d+% chance of Starlink/);
    expect(p.flights).toEqual(["DEN-LAX", "LAX-MCO", "MCO-SFO"]);
  });

  test("the other flights it lists are on the leg with no Starlink, not one that may fly", async () => {
    const p = await dated("UA1655");
    expect(p.heading).toMatch(withDay(/^No Starlink on UA1655 MCO → SFO on <day>$/, DATE));
    expect(p.text).toContain(MAY_FLY);
    expect(p.text).toContain("Other MCO → SFO flights");
    expect(p.text).not.toContain("Other LAX → MCO flights");
    expect(p.flights).toEqual(["MCO-SFO", "LAX-MCO"]);
  });

  test("a plane read too long ago is not named on the other leg: it has its odds", async () => {
    const p = await dated("UA1632");
    expect(p.heading).toContain("LAX → MCO");
    // Held for this date, on a plane not named now: a leg of the day, no "may".
    expect(p.text).toContain("The other leg that day");
    expect(p.text).toMatch(/About \d+% chance of Starlink(?!, if)/);
    expect(p.text).not.toContain("N2NO");
    const body = await api("UA1632");
    expect(body.message).toMatch(/We have no aircraft for MCO → SFO yet: about \d+% chance/);
    expect(body.message).not.toContain("may also fly");
    expect(body.legs.map((l: { scheduled: boolean }) => l.scheduled)).toEqual([true, true]);
  });

  test("an unchecked plane on the other leg is named, with no odds and no no", async () => {
    const p = await dated("UA1633");
    expect(p.heading).toMatch(/^No Starlink (so far )?on UA1633 LAX → MCO/);
    expect(p.text).toContain("N7UNK");
    expect(p.text).toContain("Not checked yet");
    expect(p.text).not.toMatch(/\d+% chance of Starlink/);
  });

  test("its share picture prints the leg, not a bare No", async () => {
    const facts: FlightFacts = {
      flightNumber: "UA1621",
      airlineName: "United Airlines",
      observedTotal: 0,
      observedStarlink: 0,
      aircraftTypes: [],
      lastStarlink: null,
      routes: [],
      upcoming: [],
      siblings: [],
    };
    const body = (await api("UA1621")) as CheckFlightBody;
    const { answer } = flightSharePicture(SITES.united, facts, {
      flightNumber: "UA1621",
      date: DATE,
      daysOut: 1,
      body,
    });
    expect(answer.figure).toBe("LAX → MCO");
    expect(answer.caption).toBe("The leg we know has no Starlink");
    const res = await app.dispatch(req(`/static/share/flight/UA1621/${DATE}.png`, UA));
    expect(res.headers.get("content-type")).toBe("image/png");
  });
});

describe("the APIs on such a day only add", () => {
  for (const fn of ["UA1621", "UA1616"]) {
    test(`${fn}: hasStarlink stays false, and legs tells the two apart`, async () => {
      for (const body of [await api(fn), await any(fn)]) {
        expect(body.hasStarlink).toBe(false);
        expect(body.flights).toEqual([]);
        expect(body.legs).toHaveLength(2);
        const [no, other] = body.legs;
        expect(no).toMatchObject({
          origin: "LAX",
          destination: "MCO",
          scheduled: true,
          hasStarlink: false,
        });
        expect(no.tail_number).toMatch(/^N/);
        expect(no).not.toHaveProperty("probability");
        expect(other).toMatchObject({
          origin: "MCO",
          destination: "SFO",
          scheduled: false,
          tail_number: null,
          hasStarlink: null,
        });
        expect(other.probability).toBeGreaterThan(0);
        expect(other.probability).toBeLessThan(1);
        const said = body.message ?? body.reason;
        expect(said).toContain(`${fn} LAX → MCO`);
        expect(said).toMatch(NO_PLANE);
      }
    });
  }

  test("the leg's odds are the ones the API gives when asked for that leg", async () => {
    const [, other] = (await api("UA1621")).legs;
    const own = await api("UA1621", "&origin=MCO&destination=SFO");
    expect(own.hasStarlink).toBeNull();
    expect(other.probability).toBe(own.prediction.probability);
    expect(other.n_observations).toBe(own.prediction.n_observations);
  });

  test("a third leg from the airport the no's legs leave is listed, and the answer ends", async () => {
    const body = await any("UA1660");
    expect(body.hasStarlink).toBe(false);
    expect(body.legs.map((l: { destination: string }) => l.destination).sort()).toEqual([
      "DEN",
      "MCO",
      "ORD",
    ]);
  });

  test("airports that can't be placed answer the whole number, legs and all", async () => {
    const body = await api("UA1621", "&origin=XX");
    expect(body.leg.match).toBe("unscoped");
    expect(body.legs).toHaveLength(2);
  });
});

describe("a no that covers the day keeps its words and its keys", () => {
  for (const [fn, why] of [
    ["UA1640", "one leg a day"],
    ["UA1630", "two legs, both on read-back planes without Starlink"],
    ["UA1631", "two legs, one in our schedule, one read back"],
  ]) {
    test(`${fn}: ${why}`, async () => {
      for (const body of [await api(fn), await any(fn)]) {
        expect(body.hasStarlink).toBe(false);
        expect(body).not.toHaveProperty("legs");
      }
      const p = await dated(fn);
      expect(p.heading).toMatch(
        withDay(
          /^(No — UA16\d\d on <day> doesn't have Starlink|UA16\d\d on <day> has no Starlink plane planned so far)$/,
          DATE
        )
      );
      expect(p.text).not.toMatch(/The other leg that day|it may fly that day/);
      const { text } = await mcpTool(app, UA, "check_flight", { flight_number: fn, date: DATE });
      expect(text).toMatch(new RegExp(`^❌ No Starlink(?: so far)?: ${fn} on `));
    });
  }

  for (const fn of ["UA1670", "UA1671"]) {
    test(`${fn}: one leg on two planes, one of them unchecked, is still one leg`, async () => {
      // Setting it again gives back the live look-ups the tests above used up.
      setAssignmentFetcher(async (n) => live.get(n) ?? []);
      const body = await api(fn);
      expect(body.hasStarlink).toBe(false);
      expect(body).not.toHaveProperty("legs");
      expect(body.message ?? "").not.toContain("LAX → MCO");
      expect(await any(fn)).not.toHaveProperty("legs");
      expect((await dated(fn)).text).not.toContain("The other leg that day");
    });
  }

  test("an ask for one leg is that leg's own answer", async () => {
    const body = await api("UA1621", "&origin=LAX&destination=MCO");
    expect(body.hasStarlink).toBe(false);
    expect(body).not.toHaveProperty("legs");
    const p = await dated("UA1621", "?origin=LAX&destination=MCO");
    expect(p.text).not.toMatch(/The other leg that day|it may fly that day/);
  });
});

describe("the other surfaces name the leg too", () => {
  for (const host of [UA, HUB]) {
    test(`the assistant's check_flight on ${host}`, async () => {
      for (const fn of ["UA1621", "UA1616"]) {
        const { text, isError } = await mcpTool(app, host, "check_flight", {
          flight_number: fn,
          date: DATE,
        });
        expect(isError).toBe(false);
        const [lead] = text.split("\n\n");
        expect(lead).toStartWith(`⚠️ No Starlink on LAX → MCO: ${fn} on ${DATE} `);
        expect(lead).toMatch(NO_PLANE);
        expect(text).toContain("not a no for the whole flight");
        expect(text).toContain("check_flight with that leg's origin and destination");
        expect(text).not.toMatch(/currently firm/);
      }
    });
  }

  test("the hub's label and its row in Your flights", async () => {
    const body = await any("UA1621");
    expect(checkAnyLead(body, false)?.label).toBe("No Starlink on LAX → MCO");
    expect(checkAnyHtml(body, false)).toMatch(NO_PLANE);
    expect(checkAnyLead(await any("UA1640"), false)?.label).toBe("No Starlink");
  });

  test("the calendar event's title and notes", async () => {
    const event = async (fn: string) =>
      (await bodyOf(app, `/cal/${fn}/${DATE}.ics`, UA)).text
        .replace(/\r\n /g, "")
        .replace(/\\,/g, ",");
    const part = await event("UA1621");
    expect(part).toMatch(/SUMMARY:UA1621 · No Starlink on LAX→MCO \(N1NO, Viasat\)/);
    expect(part).toMatch(
      /That is the LAX → MCO leg only\. This number may also fly MCO → SFO that day/
    );
    expect(await event("UA1640")).toMatch(/SUMMARY:UA1640 · No Starlink \(N1NO, Viasat\)/);
  });
});

describe("the card alone", () => {
  const ctx: AnswerContext = {
    flightNumber: "UA1621",
    date: DATE,
    daysOut: 1,
    nowSec: now,
    airlineName: "United Airlines",
    zoneFor: () => undefined,
    liveTv: null,
    watchEnabled: false,
    routePlannerEnabled: false,
    tailPages: false,
    host: UA,
  };

  test("a hostile airport or tail in legs is printed as text", () => {
    const evil = "<img src=x>";
    const { html } = renderFlightAnswer(
      {
        hasStarlink: false,
        message: "UA1621 is assigned to tail N1NO, verified as Viasat WiFi — not Starlink.",
        legs: [
          {
            origin: "LAX",
            destination: "MCO",
            departure_time: null,
            tail_number: "N1NO",
            hasStarlink: false,
          },
          {
            origin: "MCO",
            destination: evil,
            departure_time: null,
            tail_number: evil,
            hasStarlink: null,
          },
        ],
      },
      ctx
    );
    expect(html).not.toContain("<img");
  });
});
