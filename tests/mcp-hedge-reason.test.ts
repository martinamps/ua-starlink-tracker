/**
 * predict_flight_starlink's reason for a medium grade on five or more flights
 * names what lowered it. A number priced from its own history is graded on
 * the age of that history; one priced from its route's flights is graded on
 * their recency-weighted size. UA876 (HND-SFO, 6 flights, 5 of them that
 * week) was once told its history was old.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { departureLocalDate } from "../src/database/assignment-log";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { oddsLeg, predictLegOrFlight } from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, mcpReq } from "./helpers";

const UA = "unitedstarlinktracker.com";
const STARLINK = ["N801UA", "N802UA", "N803UA"];
const OTHER = ["N901UA", "N902UA"];
const OLD_HISTORY = "Most of its history is old";
const WEIGHTED_SAMPLE = "newest weighted most, and together they weigh as fewer than 5";

describe("predict_flight_starlink: the reason a figure is graded medium", () => {
  const now = unixNow();
  let db: Database;
  let app: ReturnType<typeof createApp>;

  const flown = (fn: string, tail: string, dep: number, pair: [string, string]) =>
    db
      .query(
        `INSERT INTO flight_assignment_log
           (airline, flight_number, dep_date, departure_airport, arrival_airport, tail_number,
            starlink, departure_time, arrival_time, first_seen, last_seen)
         VALUES ('UA', ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`
      )
      .run(
        fn,
        departureLocalDate(pair[0], dep),
        pair[0],
        pair[1],
        tail,
        dep,
        dep + 9 * 3600,
        dep,
        dep
      );
  const checked = (fn: string, tail: string, t: number, yes: boolean) =>
    db
      .query(
        `INSERT INTO starlink_verification_log (tail_number, source, checked_at, has_starlink, wifi_provider, flight_number, tail_confirmed, airline)
         VALUES (?, 'united', ?, ?, ?, ?, 1, 'UA')`
      )
      .run(tail, t, yes ? 1 : 0, yes ? "Starlink" : "Viasat", fn);

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    db = makeFreshDb();
    for (const t of STARLINK) {
      addPlane(db, t, "Starlink", { aircraft: "Airbus A321-271NX" });
      addFleet(db, t, "confirmed", { aircraftType: "Airbus A321-271NX", verifiedWifi: "Starlink" });
    }
    for (const t of OTHER)
      addFleet(db, t, "negative", { aircraftType: "Boeing 757-224", verifiedWifi: "Viasat" });
    // A census-sized roster, so the number's own model is the type-aware one
    // that grades on the age of its history.
    for (let i = 0; i < AIRLINES.UA.minFleetSanity; i++)
      addFleet(db, `N${1000 + i}CE`, null, { aircraftType: "Boeing 757-224" });

    // Route-priced: five departures in the past week and one six weeks ago,
    // on its one pair. Weighted by a 7-day half-life they count as under five.
    for (const [i, d] of [1, 2, 3, 4, 5, 45].entries()) {
      const yes = i !== 2;
      flown("UA876", (yes ? STARLINK : OTHER)[i % 2], now - d * DAY_SEC, ["HND", "SFO"]);
      checked("UA876", (yes ? STARLINK : OTHER)[i % 2], now - d * DAY_SEC, yes);
    }

    // Number-priced: no departure logged, eight checks six to eight weeks old,
    // each worth under half a fresh one.
    for (let k = 0; k < 8; k++) {
      const yes = k !== 3;
      checked("UA902", (yes ? STARLINK : OTHER)[k % 2], now - (42 + 2 * k) * DAY_SEC, yes);
    }
    app = createApp(db);
  });
  afterAll(() => setAssignmentFetcher(null));

  const reader = () => createReaderFactory(db)("UA");
  const predict = async (fn: string) => {
    const r = await app.dispatch(
      mcpReq(UA, "tools/call", {
        name: "predict_flight_starlink",
        arguments: { flight_number: fn },
      })
    );
    const body = (await r.json()) as { result: { content: Array<{ text: string }> } };
    return body.result.content.map((c) => c.text).join("\n");
  };

  test("route-priced medium odds name the weighted sample, not old history", async () => {
    const leg = oddsLeg(reader(), "UA876");
    expect(leg).not.toBeNull();
    const pred = predictLegOrFlight(reader(), "UA876");
    expect(pred.confidence).toBe("medium");
    expect(pred.n_observations).toBeGreaterThanOrEqual(5);
    expect(pred.n_recent_observations).toBe(5);
    expect(leg?.n_effective).toBeLessThan(5);

    const text = await predict("UA876");
    expect(text).toContain("medium confidence");
    expect(text).toContain(WEIGHTED_SAMPLE);
    expect(text).not.toContain(OLD_HISTORY);
  });

  test("number-priced medium odds on old checks say the history is old", async () => {
    expect(oddsLeg(reader(), "UA902")).toBeNull();
    const pred = predictLegOrFlight(reader(), "UA902");
    expect(pred.method).toBe("flight_history_smoothed");
    expect(pred.confidence).toBe("medium");
    expect(pred.n_observations).toBeGreaterThanOrEqual(5);
    expect(pred.n_recent_observations).toBe(0);

    const text = await predict("UA902");
    expect(text).toContain("medium confidence");
    expect(text).toContain(`${OLD_HISTORY}, so the estimate may lag recent installs.`);
    expect(text).not.toContain(WEIGHTED_SAMPLE);
  });
});
