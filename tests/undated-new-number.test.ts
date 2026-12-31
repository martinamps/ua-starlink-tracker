/**
 * The undated page of a United number we hold a route for but have never
 * seen fly: it gives the estimate the dated answer gives for a new number,
 * in the same sentence, labelled as ours, instead of stopping at "No Starlink
 * history yet". A number with no model at all still says so.
 *
 * Seeded on a fresh database: no outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import type { FlightFacts } from "../src/components/check-flight/types";
import { usualAnswer } from "../src/components/check-flight/usual";
import { coldEstimate, shareLabel } from "../src/components/ui/format";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC } from "../src/database/sql/windows";
import { predictFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const NOW_MS = Date.now();
beforeAll(() => setSystemTime(new Date(NOW_MS)));
afterAll(() => setSystemTime());
const now = Math.floor(NOW_MS / 1000);

let db: Database;
let app: ReturnType<typeof createApp>;

const get = (path: string) =>
  app.dispatch(req(path, UA, { headers: { Accept: "text/html", "x-forwarded-for": "127.0.0.1" } }));

/** The page's first paragraph after its heading: the dek. */
function opening(page: string): string {
  const h1 = page.indexOf("<h1");
  const p = page.indexOf("<p", h1);
  const end = page.indexOf("</p>", p);
  return page
    .slice(page.indexOf(">", p) + 1, end)
    .replace(/<[^>]+>/g, "")
    .replace(/ /g, " ");
}

/** The word the page's view count sends for its undated answer. */
const undatedKind = (page: string) =>
  JSON.parse(page.match(/id="check-flight-undated"[^>]*>([^<]*)</)?.[1] ?? "{}").kind;

/** A date past the schedule window, so the dated answer is the model's. */
const farDate = () => new Date((now + 20 * DAY_SEC) * 1000).toISOString().slice(0, 10);

beforeAll(() => {
  setAssignmentFetcher(async () => []);
  db = makeFreshDb();
  // A mainline and an express number on a route we hold, neither ever seen fly.
  for (const fn of ["UA2987", "UA5987"]) {
    db.query(
      `INSERT OR REPLACE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
       VALUES (?, 'DEN', 'SBA', 9000, ?, ?, 3)`
    ).run(fn, now - 30 * DAY_SEC, now - 3600);
  }
  app = createApp(db);
});

describe("an undated page for a number with no history", () => {
  for (const fn of ["UA2987", "UA5987"]) {
    test(`${fn} opens on the dated answer's new-number estimate`, async () => {
      const res = await get(`/check-flight/${fn}`);
      expect(res.status).toBe(200);
      const page = readableText(await res.text());
      const pred = predictFlight(createReaderFactory(db)("UA"), fn);
      expect(pred.n_observations).toBe(0);
      const sentence = coldEstimate(pred.probability, pred.method, fn);
      expect(opening(page).startsWith(sentence)).toBe(true);
      expect(page).toContain("is our estimate for new");
      expect(page).not.toContain(`No Starlink history for ${fn} yet`);
      // Counted as the odds it now gives, as the dated card is.
      expect(undatedKind(page)).toBe("likely");
    });

    test(`${fn}'s estimate is word for word the dated answer's`, async () => {
      const page = readableText(await (await get(`/check-flight/${fn}`)).text());
      const body = (await (
        await app.dispatch(
          req(`/api/check-flight?flight_number=${fn}&date=${farDate()}`, UA, {
            headers: { "x-forwarded-for": "127.0.0.1" },
          })
        )
      ).json()) as { message?: string; prediction?: { n_observations: number } };
      expect(body.prediction?.n_observations).toBe(0);
      const cold = body.message?.match(/No history for \S+ yet; [^.]+\./)?.[0];
      expect(cold).toBeTruthy();
      expect(opening(page).startsWith(cold as string)).toBe(true);
    });
  }

  test("the mainline and express numbers say which estimate they are", async () => {
    const mainline = opening(readableText(await (await get("/check-flight/UA2987")).text()));
    const express = opening(readableText(await (await get("/check-flight/UA5987")).text()));
    expect(mainline).toMatch(/is our estimate for new mainline flight numbers\./);
    expect(express).toMatch(
      /is our estimate for new flight numbers, which mostly fly older regional jets\./
    );
  });
});

describe("usualAnswer with a cold prediction", () => {
  const facts = (over: Partial<FlightFacts> = {}): FlightFacts => ({
    flightNumber: "UA2987",
    airlineName: "United Airlines",
    observedTotal: 0,
    observedStarlink: 0,
    prediction: null,
    typeRule: null,
    aircraftTypes: [],
    lastStarlink: null,
    routes: [],
    upcoming: [],
    siblings: [],
    ...over,
  });

  test("is the estimate, its figure a share, labelled as ours", () => {
    const a = usualAnswer(
      facts({
        prediction: {
          probability: 0.004,
          n_observations: 0,
          confidence: "low",
          method: "fleet_prior_mainline",
        },
      })
    );
    expect(a.sentence).toBe(
      "No history for UA2987 yet; under 1% is our estimate for new mainline flight numbers."
    );
    expect(a.figure).toBe(shareLabel(0.004));
    expect(a.caption).toMatch(/estimate/i);
    expect(a.kind).toBe("likely");
    expect(a.basis).toBe("estimate");
  });

  test("a prediction without its method still reads as an estimate for new numbers", () => {
    const a = usualAnswer(
      facts({ prediction: { probability: 0.3, n_observations: 0, confidence: "low" } })
    );
    expect(a.sentence).toBe(
      "No history for UA2987 yet; about 30% is our estimate for new flight numbers."
    );
  });

  test("checks of the number's aircraft still come before the estimate", () => {
    const a = usualAnswer(
      facts({
        observedTotal: 2,
        observedStarlink: 1,
        prediction: { probability: 0.3, n_observations: 0, confidence: "low" },
      })
    );
    expect(a.basis).toBe("checks");
  });

  test("with no model at all, it still says there is no history yet", () => {
    const a = usualAnswer(facts());
    expect(a.sentence).toBe("No Starlink history for UA2987 yet.");
    expect(a.kind).toBe("unknown");
    expect(a.basis).toBe("none");
  });
});
