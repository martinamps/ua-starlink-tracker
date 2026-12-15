import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  answerTurn,
  datedAnswer,
  firmSide,
  flightAnswerKey,
  starlinkFlip,
} from "../src/components/check-flight/answer-key";
import type { AssignedDeparture, FlightFacts } from "../src/components/check-flight/types";
import { getSitemapFlights, updateFlights } from "../src/database/database";
import { flightAnswerChanges, recordFlightAnswers } from "../src/database/flight-answers";
import { unixNow } from "../src/database/sql/windows";
import { createApp } from "../src/server/app";
import { TEST_DB, addPlane, makeFreshDb, makeSyntheticDb } from "./helpers";

const assigned: AssignedDeparture = {
  hasStarlink: true,
  verified: true,
  tail: "N12345",
  aircraft: "Boeing 737-900",
  wifi: null,
  origin: "SFO",
  destination: "EWR",
  departure: 1_800_000_000,
  departureZone: "America/Los_Angeles",
  seenAt: 1_799_990_000,
};

function facts(over: Partial<FlightFacts> = {}): FlightFacts {
  return {
    flightNumber: "UA1",
    airlineName: "United",
    observedTotal: 40,
    observedStarlink: 5,
    prediction: { probability: 0.12, n_observations: 40, confidence: "medium" },
    aircraftTypes: ["Boeing 737-900"],
    lastStarlink: null,
    routes: [
      {
        departure_airport: "SFO",
        arrival_airport: "EWR",
        times: 40,
        dur_sec: 19800,
        last_seen_at: 1_799_990_000,
        linkable: true,
      },
    ],
    upcoming: [],
    nextAssigned: assigned,
    siblings: [],
    notObservedSince: null,
    ...over,
  };
}

describe("a flight page's answer key", () => {
  const base = flightAnswerKey(facts());

  test("another plane with the same answer, a later day or a fresh refresh is no change", () => {
    const next = {
      ...assigned,
      tail: "N54321",
      aircraft: "Boeing 737 MAX 9",
      departure: assigned.departure + 86400,
      seenAt: assigned.seenAt + 86400,
    };
    expect(flightAnswerKey(facts({ nextAssigned: next }))).toBe(base);
  });

  test("odds that drift inside their band, and a longer check tally, are no change", () => {
    expect(
      flightAnswerKey(
        facts({
          prediction: { probability: 0.14, n_observations: 41, confidence: "medium" },
          observedTotal: 41,
          observedStarlink: 6,
        })
      )
    ).toBe(base);
  });

  test("a different answer, Wi-Fi, leg, odds band or quiet note is a change", () => {
    const changed = [
      facts({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } }),
      facts({ nextAssigned: { ...assigned, verified: false } }),
      facts({ nextAssigned: null }),
      facts({ nextAssigned: { ...assigned, origin: "DEN" } }),
      facts({ prediction: { probability: 0.8, n_observations: 40, confidence: "medium" } }),
      facts({ routes: [{ ...facts().routes[0], departure_airport: "LAX" }] }),
      facts({ notObservedSince: 1_799_000_000 }),
    ];
    for (const f of changed) expect(flightAnswerKey(f)).not.toBe(base);
  });
});

describe("whether a changed key turned the answer", () => {
  const base = flightAnswerKey(facts());
  const key = (over: Partial<FlightFacts>) => flightAnswerKey(facts(over));

  test("the next plane flipping between Starlink and not is the most telling", () => {
    const no = key({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } });
    expect(answerTurn(base, no)).toBe(0);
    expect(answerTurn(no, base)).toBe(0);
  });

  test("then the firm lead's other turns, the usual band, and the quiet note alone", () => {
    const likely = key({ nextAssigned: { ...assigned, verified: false } });
    const band = key({
      prediction: { probability: 0.8, n_observations: 40, confidence: "medium" },
    });
    const quiet = key({ notObservedSince: 1_799_000_000 });
    expect(answerTurn(base, likely)).toBe(1);
    expect(answerTurn(base, band)).toBe(2);
    expect(answerTurn(base, quiet)).toBe(3);
    const ranks = [answerTurn(base, likely), answerTurn(base, band), answerTurn(base, quiet)];
    expect(ranks).toEqual([...ranks].sort());
  });

  test("a key's firm lead names its side, and a key with none names none", () => {
    const no = key({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } });
    const likely = key({ nextAssigned: { ...assigned, verified: false } });
    expect(firmSide(base)).toBe("starlink");
    expect(firmSide(likely)).toBe("starlink");
    expect(firmSide(no)).toBe("not");
    expect(firmSide(key({ nextAssigned: null }))).toBeNull();
    expect(firmSide("{not json")).toBeNull();
    expect(firmSide("null")).toBeNull();
  });

  test("a new leg or route alone, or the same key, turns nothing", () => {
    const leg = key({ nextAssigned: { ...assigned, origin: "DEN" } });
    const route = key({ routes: [{ ...facts().routes[0], departure_airport: "LAX" }] });
    expect(leg).not.toBe(base);
    expect(answerTurn(base, leg)).toBeNull();
    expect(answerTurn(base, route)).toBeNull();
    expect(answerTurn(base, base)).toBeNull();
  });

  test("a word that changes with the leg is rotation, not a turn", () => {
    const otherLeg = { ...assigned, origin: "DEN", destination: "SFO" };
    const likelyThere = key({ nextAssigned: { ...otherLeg, verified: false } });
    const noThere = key({
      nextAssigned: { ...otherLeg, hasStarlink: false, wifi: "non-Starlink" },
    });
    expect(answerTurn(base, likelyThere)).toBeNull();
    expect(answerTurn(likelyThere, base)).toBeNull();
    expect(answerTurn(base, noThere)).toBeNull();
    expect(answerTurn(noThere, base)).toBeNull();
  });

  test("a firm lead that appears or goes is no turn", () => {
    const none = key({ nextAssigned: null });
    const no = key({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } });
    for (const firm of [base, no]) {
      expect(answerTurn(firm, none)).toBeNull();
      expect(answerTurn(none, firm)).toBeNull();
    }
  });

  test("the usual band and the quiet note still count when the leg or lead moves too", () => {
    const band: Partial<FlightFacts> = {
      prediction: { probability: 0.8, n_observations: 40, confidence: "medium" },
    };
    const quiet: Partial<FlightFacts> = { notObservedSince: 1_799_000_000 };
    const legBand = key({ ...band, nextAssigned: { ...assigned, origin: "DEN", verified: false } });
    expect(answerTurn(base, legBand)).toBe(2);
    expect(answerTurn(base, key({ ...band, nextAssigned: null }))).toBe(2);
    expect(answerTurn(base, key({ ...quiet, nextAssigned: null }))).toBe(3);
  });

  test("only a Starlink flip on the same leg is handed to IndexNow", () => {
    const no = key({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } });
    expect(starlinkFlip(base, no)).toBe(0);
    expect(starlinkFlip(no, base)).toBe(0);
    for (const other of [
      key({ nextAssigned: { ...assigned, verified: false } }),
      key({ prediction: { probability: 0.8, n_observations: 40, confidence: "medium" } }),
      key({ notObservedSince: 1_799_000_000 }),
      key({ nextAssigned: { ...assigned, origin: "DEN", hasStarlink: false } }),
      key({ nextAssigned: null }),
    ]) {
      expect(answerTurn(base, other) === 0).toBe(false);
      expect(starlinkFlip(base, other)).toBeNull();
    }
  });

  test("keys that are not keys never pass for news", () => {
    for (const [a, b] of [
      ["", base],
      [base, "not json"],
      ["null", base],
      ["1", "2"],
      ["{}", "{}"],
    ]) {
      expect(answerTurn(a, b)).toBeNull();
    }
  });
});

describe("recording which answers turned", () => {
  const db = makeFreshDb();
  afterAll(() => db.close());
  const yes = flightAnswerKey(facts());
  const no = flightAnswerKey(
    facts({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } })
  );
  const quiet = flightAnswerKey(facts({ notObservedSince: 1_799_000_000 }));
  const leg = flightAnswerKey(facts({ nextAssigned: { ...assigned, origin: "DEN" } }));

  test("a first sighting, the same answer or a new leg is not handed on; a turn is, most telling first", () => {
    const first = recordFlightAnswers(
      db,
      "UA",
      [
        { flight_number: "UA1", answer: yes },
        { flight_number: "UA2", answer: yes },
        { flight_number: "UA3", answer: yes },
        { flight_number: "UA4", answer: yes },
      ],
      1_800_000_000,
      answerTurn
    );
    expect(first.turned).toEqual([]);
    const next = recordFlightAnswers(
      db,
      "UA",
      [
        { flight_number: "UA1", answer: quiet },
        { flight_number: "UA2", answer: no },
        { flight_number: "UA3", answer: yes },
        { flight_number: "UA4", answer: leg },
      ],
      1_800_003_600,
      answerTurn
    );
    expect(next.changed).toBe(3);
    expect(next.turned).toEqual(["UA2", "UA1"]);
  });

  test("without a rule for turns, nothing is handed on", () => {
    const r = recordFlightAnswers(db, "UA", [{ flight_number: "UA2", answer: yes }], 1_800_007_200);
    expect(r.changed).toBe(1);
    expect(r.turned).toEqual([]);
  });
});

describe("dating a page by its answer, not by the leg it shows", () => {
  const key = (over: Partial<FlightFacts>) => flightAnswerKey(facts(over));
  const yesHere = flightAnswerKey(facts());
  const noHere = key({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } });
  const otherLeg = { ...assigned, origin: "EWR", destination: "SFO" };
  const noThere = key({ nextAssigned: { ...otherLeg, hasStarlink: false, wifi: "non-Starlink" } });
  const yesThere = key({ nextAssigned: otherLeg });
  const none = key({ nextAssigned: null });
  /** Feeds keys in turn as hourly passes would; which ones moved the date. */
  const run = (keys: string[]) => {
    let state: string | null = null;
    return keys.map((k) => {
      const r = datedAnswer(state, k);
      state = r.state;
      return r.moved;
    });
  };

  test("a first sighting moves nothing", () => {
    expect(datedAnswer(null, yesHere).moved).toBe(false);
  });

  test("the shown leg rotating, or its lead coming and going, holds the date", () => {
    expect(run([yesHere, noThere, yesHere, none, noThere, none, yesHere])).toEqual(
      Array(7).fill(false)
    );
  });

  test("the next plane on a leg turning moves it, also across a rotation", () => {
    expect(run([yesHere, noHere])).toEqual([false, true]);
    // answerTurn reads consecutive keys only, so it misses this one.
    expect(answerTurn(noThere, noHere)).toBeNull();
    expect(run([yesHere, noThere, noHere])).toEqual([false, false, true]);
    expect(run([yesHere, none, noHere])).toEqual([false, false, true]);
  });

  test("verified to likely, the usual band and the quiet note move it", () => {
    const likely = key({ nextAssigned: { ...assigned, verified: false } });
    const band = key({
      prediction: { probability: 0.8, n_observations: 40, confidence: "medium" },
    });
    const quiet = key({ notObservedSince: 1_799_000_000 });
    for (const k of [likely, band, quiet]) expect(run([yesHere, k])).toEqual([false, true]);
  });

  test("a leg first seen after the others sets its word without moving the date", () => {
    expect(run([yesHere, noThere, yesThere])).toEqual([false, false, true]);
    const third = key({ nextAssigned: { ...assigned, origin: "DEN", hasStarlink: false } });
    expect(run([yesHere, third, yesHere])).toEqual([false, false, false]);
  });

  test("a key that does not parse moves nothing and keeps what was known", () => {
    const first = datedAnswer(null, yesHere);
    const junk = datedAnswer(first.state, "not json");
    expect(junk).toEqual({ state: first.state, moved: false });
    expect(datedAnswer("not json", noHere).moved).toBe(false);
  });

  test("a number that has flown many legs keeps only its latest few", () => {
    let state: string | null = null;
    for (let i = 0; i < 40; i++) {
      const k = key({ nextAssigned: { ...assigned, origin: `A${i}` } });
      state = datedAnswer(state, k).state;
    }
    expect(Object.keys(JSON.parse(state ?? "{}").legs).length).toBeLessThanOrEqual(8);
  });
});

describe("a sitemap date across a leg rotation", () => {
  const otherLeg = { ...assigned, origin: "EWR", destination: "SFO" };
  const yesHere = flightAnswerKey(facts());
  const noThere = flightAnswerKey(
    facts({ nextAssigned: { ...otherLeg, hasStarlink: false, wifi: "non-Starlink" } })
  );
  const noHere = flightAnswerKey(
    facts({ nextAssigned: { ...assigned, hasStarlink: false, wifi: "non-Starlink" } })
  );
  const t0 = 1_800_000_000;
  const pass = (
    db: ReturnType<typeof makeFreshDb>,
    answer: string,
    at: number,
    dateOf?: typeof datedAnswer
  ) => recordFlightAnswers(db, "UA", [{ flight_number: "UA9", answer }], at, answerTurn, dateOf);

  test("main's rule, the bare key, moves the date on every rotation", () => {
    const db = makeFreshDb();
    pass(db, yesHere, t0);
    pass(db, noThere, t0 + 3600);
    expect(flightAnswerChanges(db, "UA").get("UA9")).toBe(t0 + 3600);
    pass(db, yesHere, t0 + 7200);
    expect(flightAnswerChanges(db, "UA").get("UA9")).toBe(t0 + 7200);
    db.close();
  });

  test("dated by the answer, it holds through rotations and moves on a real turn", () => {
    const db = makeFreshDb();
    pass(db, yesHere, t0, datedAnswer);
    const r = pass(db, noThere, t0 + 3600, datedAnswer);
    pass(db, yesHere, t0 + 7200, datedAnswer);
    expect(r).toMatchObject({ changed: 1, dated: 0 });
    expect(flightAnswerChanges(db, "UA").has("UA9")).toBe(false);
    pass(db, noThere, t0 + 10_800, datedAnswer);
    const turned = pass(db, noHere, t0 + 14_400, datedAnswer);
    expect(turned).toMatchObject({ changed: 1, dated: 1 });
    expect(flightAnswerChanges(db, "UA").get("UA9")).toBe(t0 + 14_400);
    db.close();
  });

  test("a row from before the dated column takes the current answer without moving", () => {
    const db = makeFreshDb();
    pass(db, yesHere, t0);
    db.run("UPDATE flight_page_answers SET dated_answer = NULL, changed_at = ?", [t0 - 86400]);
    expect(pass(db, noHere, t0 + 3600, datedAnswer).dated).toBe(0);
    expect(flightAnswerChanges(db, "UA").get("UA9")).toBe(t0 - 86400);
    expect(pass(db, yesHere, t0 + 7200, datedAnswer).dated).toBe(1);
    db.close();
  });
});

describe("recording answers on a copy of the snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "flight-answers-"));
  const path = join(dir, "db.sqlite");
  copyFileSync(TEST_DB, path);
  const db = new Database(path);
  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a second pass over unchanged data changes no date", async () => {
    const app = createApp(db);
    const before = getSitemapFlights(db, "UA").map((f) => [f.flight_number, f.changed_at]);
    const first = await app.recordFlightAnswers();
    const ua = first.find((r) => r.airline === "UA");
    expect(ua?.seen).toBe(before.length);
    // Every key is new, and a first sighting claims no change.
    expect(ua?.changed).toBe(0);
    const second = await app.recordFlightAnswers();
    expect(second.find((r) => r.airline === "UA")?.changed).toBe(0);
    for (const r of [...first, ...second]) {
      expect(r.turned).toEqual([]);
      expect(Object.keys(r.sides)).toEqual(r.turned);
    }
    const after = getSitemapFlights(db, "UA").map((f) => [f.flight_number, f.changed_at]);
    expect(after).toEqual(before);
  });
  test("the job dates by the answer: a stored lead on another leg moves no date", async () => {
    const app = createApp(db);
    await app.recordFlightAnswers();
    const row = db
      .query("SELECT flight_number, answer FROM flight_page_answers WHERE airline = 'UA' LIMIT 1")
      .get() as { flight_number: string; answer: string };
    const elsewhere = { ...JSON.parse(row.answer), firm: ["no", "", "XXX", "YYY"] };
    db.run(
      "UPDATE flight_page_answers SET answer = ?, changed_at = ? WHERE airline = 'UA' AND flight_number = ?",
      [JSON.stringify(elsewhere), 1_700_000_000, row.flight_number]
    );
    const pass = (await app.recordFlightAnswers()).find((r) => r.airline === "UA");
    expect(pass).toMatchObject({ changed: 1, dated: 0 });
    expect(flightAnswerChanges(db, "UA").get(row.flight_number)).toBe(1_700_000_000);
  });
});

// Through createApp's own pass, not recordFlightAnswers with a dateOf picked by
// the test: app.ts had a datedAnswer of its own (the dated page's answer, now
// datedPageAnswer), and the pass once handed recordFlightAnswers that one,
// which stored no dated answer and dated nothing, while every test that gave the helper
// answer-key's datedAnswer passed.
describe("the hourly pass, as the server runs it", () => {
  const db = makeSyntheticDb();
  afterAll(() => db.close());
  const departs = unixNow() + 86400;
  const fly = (tail: string) =>
    updateFlights(db, tail, [
      {
        flight_number: "UA123",
        departure_airport: "SFO",
        arrival_airport: "EWR",
        departure_time: departs,
        arrival_time: departs + 5 * 3600,
      },
    ]);
  const stored = () =>
    db
      .query(
        "SELECT answer, dated_answer, changed_at FROM flight_page_answers WHERE airline = 'UA' AND flight_number = 'UA123'"
      )
      .get() as { answer: string; dated_answer: string | null; changed_at: number | null };
  const ua = async () =>
    (await createApp(db).recordFlightAnswers()).find((r) => r.airline === "UA");
  addPlane(db, "N11111", "Starlink");
  addPlane(db, "N22222", "Thales");

  test("a first pass stores the dated answer and moves no date", async () => {
    fly("N11111");
    expect(await ua()).toMatchObject({ changed: 0, dated: 0 });
    const row = stored();
    const firm = JSON.parse(row.answer).firm;
    expect(firm).toMatchObject(["yes", expect.any(String), "SFO", "EWR"]);
    expect(JSON.parse(row.dated_answer ?? "null")?.legs).toEqual({
      "SFO-EWR": [firm[0], firm[1]],
    });
    expect(row.changed_at).toBeNull();
  });

  test("a row from before dated_answer is reseeded without a move", async () => {
    // As every row stands on the first pass after this fix deploys.
    db.run("UPDATE flight_page_answers SET dated_answer = NULL");
    expect(await ua()).toMatchObject({ dated: 0 });
    expect(stored().dated_answer).not.toBeNull();
    expect(stored().changed_at).toBeNull();
  });

  test("the next plane on the same leg turning moves the date", async () => {
    fly("N22222");
    updateFlights(db, "N11111", []);
    const before = unixNow();
    const pass = await ua();
    expect(pass).toMatchObject({ changed: 1, dated: 1, turned: ["UA123"] });
    expect(pass?.sides).toEqual({ UA123: "not" });
    expect(stored().changed_at).toBeGreaterThanOrEqual(before);
    expect(flightAnswerChanges(db, "UA").get("UA123")).toBe(stored().changed_at ?? -1);
    expect(await ua()).toMatchObject({ changed: 0, dated: 0 });
  });
});
