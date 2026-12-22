/**
 * Odds after a live lookup that was refused or failed.
 *
 * For a near date with no Starlink plane on our own list, the live lookup is
 * what names the plane. When it can't be made, the answer is the flight's
 * ordinary odds, which count neither: graded "high", our extension showed
 * them as "Starlink ~76%". They are graded "low", which it does not show.
 * The extension's own code reads the server's real answers here.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import extLib from "../chrome-extension/lib.js";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { FR24_QUEUE_SHED_MESSAGE, Fr24UnavailableError } from "../src/api/flightradar24-api";
import { FR24_OUTAGE_NOTE, FR24_SHED_NOTE } from "../src/api/lookup-notes";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { jsonOf, makeFreshDb } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const FLIGHT = "UA100";
const isoDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

let db: Database;
let app: ReturnType<typeof createApp>;

beforeAll(() => {
  db = makeFreshDb();
  // Forty days of our own checks of the flight's planes, four in five with Starlink.
  const checked = db.query(
    `INSERT INTO starlink_verification_log
       (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
     VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
  );
  for (let d = 40; d >= 1; d--) {
    const on = d % 5 !== 0;
    checked.run(
      `N${2000 + d}`,
      unixNow() - d * DAY_SEC,
      on ? 1 : 0,
      on ? "Starlink" : "Viasat",
      FLIGHT
    );
  }
  app = createApp(db);
});
afterEach(() => setAssignmentFetcher(null));
afterAll(() => db.close());

const answers = (fail: string | null) =>
  setAssignmentFetcher(async () => {
    if (fail !== null) throw new Fr24UnavailableError(fail);
    return [];
  });

const check = (days: number, leg = "") =>
  jsonOf(
    app,
    `/api/check-flight?flight_number=${FLIGHT}&date=${isoDay(unixNow() + days * DAY_SEC)}${leg}`,
    UA_HOST
  );

/** What build 2.5.0 makes of the answer, on a card that holds this one flight. */
const onCard = (body: unknown) => {
  const claim = { ...extLib.normalizeClaim(body), flightNumber: FLIGHT };
  return { ...extLib.combineClaims([claim]), oneFlight: true };
};

describe("odds for a near flight whose live lookup was refused", () => {
  test("a lookup that names no plane yet keeps the odds and their grade, and the extension shows them", async () => {
    answers(null);
    const body = await check(1);
    expect(body.prediction.confidence).toBe("high");
    expect(body.prediction.probability).toBeGreaterThan(extLib.FLIGHT_ODDS_BADGE_THRESHOLD);
    expect(extLib.shouldBadge(onCard(body))).toBe(true);
  });

  for (const [what, message, note] of [
    ["refused by our own queue", FR24_QUEUE_SHED_MESSAGE, FR24_SHED_NOTE],
    ["failed at FR24", "FR24 assignments error: 503", FR24_OUTAGE_NOTE],
  ] as const) {
    for (const days of [1, 2]) {
      test(`${what}, ${days} day${days > 1 ? "s" : ""} ahead: the same answer, graded low, and no badge`, async () => {
        answers(null);
        const asked = await check(days);
        // The guards' own memory of the last answer goes with the fetcher.
        answers(message);
        const refused = await check(days);
        expect(refused.message).toContain(note);
        // Only the grade and the sentence that says why differ.
        expect(refused).toEqual({
          ...asked,
          prediction: { ...asked.prediction, confidence: "low" },
          message: refused.message,
        });
        expect(extLib.shouldBadge(onCard(refused))).toBe(false);
      });
    }
  }

  test("asked for one leg, a refused lookup's odds are graded low too", async () => {
    answers(FR24_QUEUE_SHED_MESSAGE);
    const body = await check(1, "&origin=SFO&destination=EWR");
    expect(body.prediction.confidence).toBe("low");
  });

  test("a date too far out to look up keeps its grade: nothing was refused", async () => {
    answers(FR24_QUEUE_SHED_MESSAGE);
    const body = await check(20);
    expect(body.prediction.confidence).toBe("high");
    expect(extLib.shouldBadge(onCard(body))).toBe(true);
  });
});
