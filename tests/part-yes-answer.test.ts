/**
 * A yes that is for only some of a number's legs that day, on the two surfaces
 * that still told it as a yes for the whole number: the hub's check, whose
 * label was a plain green "Starlink", and the two check endpoints, which
 * listed the Starlink leg and never said there was another. The flight page
 * and the assistant are tests/mixed-leg-answer.test.ts; the same for a no is
 * tests/part-no-answer.test.ts.
 *
 * `hasStarlink` stays true and every key stays. Seeded on a fresh database; no
 * outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { STORED_SIGHTING_MAX_AGE_SEC, setAssignmentFetcher } from "../src/api/flight-verdict";
import {
  type AnswerContext,
  type CheckFlightBody,
  type WireDayLeg,
  otherLegsClauses,
  renderFlightAnswer,
  restOfDaySentences,
} from "../src/client/flight-answer";
import { type CheckAnyBody, checkAnyHtml, checkAnyLead } from "../src/client/flight-search";
import { hubWords } from "../src/client/recent-checks";
import { logFlightAssignments } from "../src/database/assignment-log";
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
const live = new Map<string, Awaited<ReturnType<AssignmentFetcher>>>();

const starlink = (tail: string, fn: string, [from, to]: Pair, hour: number) =>
  addFlight(db, tail, fn, from, at(hour), { arrivalAirport: to, lastUpdated: now - HOUR });

/** A leg an earlier lookup found on a plane the flight updater doesn't follow. */
const logged = (tail: string, fn: string, [from, to]: Pair, hour: number, seenAt = now - HOUR) =>
  logFlightAssignments(
    db,
    "UA",
    tail,
    [
      {
        flight_number: fn,
        departure_airport: from,
        arrival_airport: to,
        departure_time: at(hour),
        arrival_time: at(hour) + 2 * HOUR,
      },
    ],
    seenAt
  );

/** Days on which the number flew both legs, the second on a Starlink plane every other day. */
function flownTogether(fn: string, legs: Pair[]) {
  for (const daysAgo of [3, 4, 5, 6]) {
    legs.forEach(([from, to], i) => {
      const dep = at(15 + 3 * i) - daysAgo * DAY;
      logFlightAssignments(
        db,
        "UA",
        i > 0 && daysAgo % 2 ? "N2YES" : "N1NO",
        [
          {
            flight_number: fn,
            departure_airport: from,
            arrival_airport: to,
            departure_time: dep,
            arrival_time: dep + 2 * HOUR,
          },
        ],
        dep
      );
    });
  }
}

beforeAll(() => {
  setAssignmentFetcher(async (fn) => live.get(fn) ?? []);
  db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  for (const t of ["N1YES", "N2YES"]) {
    addPlane(db, t, "Starlink", { aircraft: "Boeing 737-900" });
    addFleet(db, t, "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY });
  }
  addFleet(db, "N1NO", "negative", { verifiedWifi: "Viasat", verifiedAt: now - DAY });

  // UA1701: the second leg is known from other days only.
  flownTogether("UA1701", [LAX_MCO, MCO_SFO]);
  starlink("N1YES", "UA1701", LAX_MCO, 15);
  // UA1702: it is held for this date, on a plane without Starlink.
  starlink("N1YES", "UA1702", LAX_MCO, 15);
  logged("N1NO", "UA1702", MCO_SFO, 18);
  // UA1703: held for this date, on a plane read too long ago to name.
  starlink("N1YES", "UA1703", LAX_MCO, 15);
  logged("N1NO", "UA1703", MCO_SFO, 18, now - STORED_SIGHTING_MAX_AGE_SEC - HOUR);
  // UA1704: on a plane no check of ours has read.
  starlink("N1YES", "UA1704", LAX_MCO, 15);
  logged("N7UNK", "UA1704", MCO_SFO, 18);
  // UA1705: three legs, two on Starlink planes.
  starlink("N1YES", "UA1705", ["DEN", "LAX"], 13);
  starlink("N2YES", "UA1705", LAX_MCO, 16);
  logged("N1NO", "UA1705", MCO_SFO, 21);
  // UA1706: nothing in our schedule; a live lookup finds both legs.
  const found = (tail_number: string, [origin, destination]: Pair, hour: number) => ({
    tail_number,
    aircraft_model: "B739",
    origin,
    destination,
    departure_time: at(hour),
    arrival_time: at(hour) + 2 * HOUR,
  });
  live.set("UA1706", [found("N1YES", LAX_MCO, 15), found("N1NO", MCO_SFO, 18)]);
  // The same for two that no other test asks about: we know nothing of UA1714,
  // and that UA1715 flies both legs on other days.
  for (const fn of ["UA1714", "UA1715"]) live.set(fn, live.get("UA1706") ?? []);
  flownTogether("UA1715", [LAX_MCO, MCO_SFO]);
  // UA1710: one leg. UA1711: two, both on Starlink planes.
  starlink("N1YES", "UA1710", LAX_MCO, 15);
  starlink("N1YES", "UA1711", LAX_MCO, 15);
  starlink("N2YES", "UA1711", MCO_SFO, 18);

  // UA1720: its schedule row for a date long over is still held, one leg on a
  // plane without Starlink. The number flew both legs on later days.
  addPlane(db, "N3NEG");
  addFleet(db, "N3NEG", "negative", { verifiedWifi: "Panasonic", verifiedAt: now - DAY });
  flownTogether("UA1720", [LAX_MCO, MCO_SFO]);
  starlink("N3NEG", "UA1720", LAX_MCO, 15 - 7 * 24);

  app = createApp(db);
});
afterAll(() => setAssignmentFetcher(null));

type Body = CheckAnyBody & { legs?: WireDayLeg[]; flights: { tail_number: string }[] };
const api = (fn: string, leg = ""): Promise<Body> =>
  jsonOf(app, `/api/check-flight?flight_number=${fn}&date=${DATE}${leg}`, UA);
const any = (fn: string, leg = ""): Promise<Body> =>
  jsonOf(app, `/api/check-any-flight?flight_number=${fn}&date=${DATE}${leg}`, HUB);

const MAY_FLY =
  /This number may also fly MCO → SFO that day, as on some other days\. We have no aircraft for that leg yet: .+ chance of Starlink if it flies\./;

describe("the check endpoints on a yes for one leg only add", () => {
  test("the other leg known from other days: scheduled false, no plane, its own odds", async () => {
    const own = await api("UA1701", "&origin=MCO&destination=SFO");
    expect(own.hasStarlink).toBeNull();
    for (const body of [await api("UA1701"), await any("UA1701")]) {
      expect(body.hasStarlink).toBe(true);
      expect(body.confidence).toBe("verified");
      expect(body.flights.map((f) => f.tail_number)).toEqual(["N1YES"]);
      const [yes, other] = body.legs ?? [];
      expect(body.legs).toHaveLength(2);
      expect(yes).toEqual({
        origin: "LAX",
        destination: "MCO",
        scheduled: true,
        departure_time: at(15),
        tail_number: "N1YES",
        hasStarlink: true,
      });
      expect(other).toMatchObject({
        origin: "MCO",
        destination: "SFO",
        scheduled: false,
        departure_time: null,
        tail_number: null,
        hasStarlink: null,
      });
      expect(other.probability).toBe(
        (own as { prediction?: { probability: number } }).prediction?.probability
      );
    }
  });

  test.each([
    ["UA1702", { tail_number: "N1NO", hasStarlink: false }],
    ["UA1703", { tail_number: null, hasStarlink: null }],
    ["UA1704", { tail_number: "N7UNK", hasStarlink: null }],
  ])("%s: the other leg is held for this date, so it is scheduled", async (fn, held) => {
    for (const body of [await api(fn), await any(fn)]) {
      expect(body.hasStarlink).toBe(true);
      expect(body.legs?.[1]).toMatchObject({ origin: "MCO", scheduled: true, ...held });
      expect(typeof body.legs?.[1].probability).toBe(held.tail_number ? "undefined" : "number");
    }
  });

  test("three legs, two with Starlink: all three, in the order they fly", async () => {
    const { legs, flights } = await api("UA1705");
    expect(flights).toHaveLength(2);
    expect(legs?.map((l) => [l.origin, l.hasStarlink])).toEqual([
      ["DEN", true],
      ["LAX", true],
      ["MCO", false],
    ]);
  });

  test("a live lookup's yes for one of the two legs it found", async () => {
    const body = await api("UA1706");
    expect((body as { method?: string }).method).toBe("fr24_tail_lookup");
    expect(body.hasStarlink).toBe(true);
    expect(body.legs?.map((l) => [l.tail_number, l.hasStarlink])).toEqual([
      ["N1YES", true],
      ["N1NO", false],
    ]);
  });

  test("a yes for every leg, or for the leg asked, has no new key", async () => {
    for (const fn of ["UA1710", "UA1711"]) {
      expect(Object.keys(await api(fn))).toEqual(["hasStarlink", "confidence", "flights"]);
      const body = await any(fn);
      expect(Object.keys(body)).toEqual([
        "hasStarlink",
        "airline",
        "confidence",
        "reason",
        "flights",
      ]);
      expect(body.reason).toMatch(/^N1YES \(Boeing 737-900\) — LAX → MCO$/);
    }
    for (const body of [
      await api("UA1701", "&origin=LAX&destination=MCO"),
      await any("UA1701", "&origin=LAX&destination=MCO"),
    ]) {
      expect(body.hasStarlink).toBe(true);
      expect(body).not.toHaveProperty("legs");
    }
  });
});

describe("the hub's check names the leg a yes is for", () => {
  test("the label, its colour, and what we hold of the other leg", async () => {
    const body = await any("UA1701");
    expect(checkAnyLead(body, false)).toMatchObject({
      label: "Starlink on LAX → MCO",
      cls: "text-warn",
    });
    const html = checkAnyHtml(body, false);
    expect(html).toStartWith('<span class="text-warn">Starlink on LAX → MCO</span> · ');
    expect(html).not.toContain("text-success");
    expect(readableText(html)).toMatch(MAY_FLY);
    expect(hubWords(body).h).toBe("Starlink on LAX → MCO · United Airlines");
  });

  test("the other leg on a plane without Starlink is told as a no", async () => {
    const text = readableText(checkAnyHtml(await any("UA1702"), false));
    expect(text).toContain("Starlink on LAX → MCO");
    expect(text).toContain("MCO → SFO is on N1NO, without Starlink.");
    expect(text).not.toContain("may also fly");
  });

  test("two Starlink legs of three are both in the label", async () => {
    expect(checkAnyLead(await any("UA1705"), false)?.label).toBe(
      "Starlink on DEN → LAX and LAX → MCO"
    );
  });

  test("a yes for every leg keeps the plain green label", async () => {
    for (const fn of ["UA1710", "UA1711"]) {
      expect(checkAnyLead(await any(fn), false)).toEqual({
        label: "Starlink",
        cls: "text-success",
      });
    }
  });

  test("a community airline's own form names the leg too, and a hostile airport is text", () => {
    const leg = { scheduled: true, departure_time: null, tail_number: "F1" };
    const body: CheckAnyBody = {
      hasStarlink: true,
      reason: "F1",
      legs: [
        { ...leg, origin: "CDG", destination: "<img src=x>", hasStarlink: true },
        { ...leg, origin: "JFK", destination: "CDG", hasStarlink: false },
      ],
    };
    for (const community of [true, false]) {
      const html = checkAnyHtml(body, community);
      expect(html).toContain("Starlink on CDG → &lt;img");
      expect(html).not.toContain("<img");
    }
  });
});

describe("the page once it has checked again", () => {
  /** The card the browser draws over the page as sent, from the new answer. */
  async function redrawn(fn: string) {
    const { text } = await bodyOf(app, `/check-flight/${fn}/${DATE}`, UA);
    const sent = jsonIsland<AnswerContext>(text, "check-flight-config");
    const answer = renderFlightAnswer((await api(fn)) as CheckFlightBody, {
      ...sent,
      zoneFor: () => "America/New_York",
      nowSec: now,
    });
    return { answer, card: readableText(answer.html), sent };
  }

  test("tells the other leg from the new answer, not from the page as sent", async () => {
    for (const fn of ["UA1714", "UA1715"]) {
      const { answer, card, sent } = await redrawn(fn);
      // The page knew no plane for it: nothing at all, or the leg from other days.
      expect(sent.dayLegs?.some((l) => l.tail) ?? false).toBe(false);
      expect(answer.tone).toBe("partial");
      expect(answer.headline).toMatch(/ on LAX → MCO \(N1YES, .+\), not on MCO → SFO \(N1NO\)$/);
      expect(card).toContain("No Starlink");
      expect(card).not.toMatch(/may (also|not) fly/i);
    }
  });

  test("still says when it last read a leg's plane, which only the page knows", async () => {
    const { answer, card } = await redrawn("UA1703");
    expect(answer.headline).toMatch(/; MCO → SFO was on N1NO when we last read it, .+ ago$/);
    expect(card).toMatch(/ chance of Starlink/);
  });
});

describe("a leg known from other days only is never stated as flying", () => {
  test("every surface asked for the number says it may fly", async () => {
    const { text: html } = await bodyOf(app, `/check-flight/UA1701/${DATE}`, UA);
    const { text: assistant } = await mcpTool(app, UA, "check_flight", {
      flight_number: "UA1701",
      date: DATE,
    });
    const page = readableText(html);
    expect(page).toContain("it may also fly MCO → SFO (no aircraft yet)");
    expect(page).toContain("Another leg it may fly that day");
    expect(page).toMatch(/ chance of Starlink, if it flies/);
    expect(assistant).toContain("it may also fly MCO → SFO (no aircraft yet)");
    expect((await any("UA1701")).reason).toMatch(MAY_FLY);
    for (const said of [page, assistant]) {
      expect(said).not.toContain("we have no aircraft for MCO → SFO yet");
      expect(said).not.toContain("The other leg that day");
    }
  });

  test("once the date is over, it may have flown, and no plane is still to come", async () => {
    const past = new Date((at(15) - 7 * DAY) * 1000).toISOString().slice(0, 10);
    const ask = `flight_number=UA1720&date=${past}`;
    const { text: assistant } = await mcpTool(app, UA, "check_flight", {
      flight_number: "UA1720",
      date: past,
    });
    for (const said of [
      (await jsonOf(app, `/api/check-flight?${ask}`, UA)).message,
      (await jsonOf(app, `/api/check-any-flight?${ask}`, HUB)).reason,
      assistant,
    ]) {
      expect(said).toContain(
        "This number may also have flown MCO → SFO that day, as on some other days. We have no aircraft on record for that leg."
      );
      expect(said).not.toMatch(/may also fly|for that leg yet/);
    }
    const leg = { origin: "MCO", destination: "SFO", departure_time: null, starlink: null };
    const over = { ...leg, tail: null, over: true as const };
    expect(restOfDaySentences([{ ...over, dated: true }])).toBe(
      "We have no aircraft on record for MCO → SFO."
    );
    expect(otherLegsClauses([{ ...over, dated: false }], now)).toBe(
      "; it may also have flown MCO → SFO (no aircraft on record)"
    );
    expect(otherLegsClauses([{ ...over, dated: true }], now)).toBe(
      "; we have no aircraft on record for MCO → SFO"
    );
  });

  test("a leg held for the date is stated plainly", () => {
    const leg = { origin: "MCO", destination: "SFO", departure_time: null, starlink: null };
    expect(restOfDaySentences([{ ...leg, tail: null, dated: true }])).toBe(
      "We have no aircraft for MCO → SFO yet."
    );
    expect(restOfDaySentences([{ ...leg, tail: null, dated: false }])).toBe(
      "This number may also fly MCO → SFO that day, as on some other days. We have no aircraft for that leg yet."
    );
  });
});
