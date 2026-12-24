/**
 * Three airline phrases inside pinned flight answers named a time by a word
 * that goes false when 2026 ends: Qatar's 787-9 installs "(due end-2026)",
 * Delta's "early next year" and SAS's "before the end of the year". Each now
 * names its year and whose word it is, and Qatar's, which this site words,
 * says from January 1 that no later word is held. Clocks either side of the
 * year's last second; a fresh app at each, so no page cache carries a clock
 * over. The golden pins the same answers at its own clock of September 2026.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  AIRLINES,
  QATAR_787_GOAL_SAID,
  QATAR_787_NO_LATER_WORD,
  QATAR_A321_REPORT,
  SITES,
  qatar787GoalPassed,
  qatarPhaseNote,
  qatarProgrammeState,
  rollingLabelOverride,
  wifiPhaseFamilies,
} from "../src/airlines/registry";
import { statementAnswer } from "../src/airlines/statement-rule";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { qatarEquipmentToWifi } from "../src/api/qatar-status";
import {
  type QatarVerdict,
  qatarFamilySentence,
  qatarHistoryReason,
  qatarRollingNote,
  qatarRollingRouteWords,
  qatarSomeRollingNote,
} from "../src/api/qatar-verdict";
import { plainWords } from "../src/client/flight-search";
import {
  recordQatarFetchCoverage,
  upsertQatarEquipmentHistory,
  upsertQatarSchedule,
} from "../src/database/database";
import {
  type CarrierPrediction,
  describeCarrierPrediction,
} from "../src/scripts/starlink-predictor";
import { createApp } from "../src/server/app";
import { flightDateWindow } from "../src/utils/airport-tz";
import { jsonOf, makeFreshDb, mcpReq, mcpTool, readableText, req, toolText, utc } from "./helpers";

const BEFORE_TURN = "2026-12-31T23:59:59Z";
const AFTER_TURN = "2027-01-01T00:00:00Z";
const ms = (iso: string) => Date.parse(iso);
/** The A321neo's sentence, which follows the 787-9's wherever types are listed. */
const A321_LINE = `The new A321neo (A321LR) isn't confirmed: ${QATAR_A321_REPORT}.`;
const DEFAULT_NOTE = "A date named here has passed, and we hold no later word on it.";
/** A time named with no year, which reads as another year once one turns. */
const YEARLESS =
  /\b(next year|this year|(end of|later in|within|during|early in) the year|coming (days|weeks|months))\b/i;
/** Words that put the end of 2026 ahead of the reader. */
const AHEAD = /\bdue\b|\bexpects?\b|\bwill\b|\bunder way\b|\byet\b/;

const hub = SITES.airline.canonicalHost;
const qrHost = "qatarstarlinktracker.com";
type Db = ReturnType<typeof makeFreshDb>;

afterEach(() => setSystemTime());

/** A fresh app whose only Qatar flight is a 787-9 on `date`. */
function qatarApp(nowIso: string, date: string): { app: ReturnType<typeof createApp> } {
  setSystemTime(new Date(nowIso));
  const db = makeFreshDb();
  const dep = utc(`${date}T06:40:00Z`);
  upsertQatarSchedule(db, {
    flight_number: "QR9",
    scheduled_date: date,
    departure_airport: "DOH",
    arrival_airport: "LHR",
    departure_time: dep,
    arrival_time: dep + 7 * 3600,
    equipment_code: "789",
    wifi_verdict: qatarEquipmentToWifi("789"),
    flight_status: "SCHEDULED",
    last_updated: utc(nowIso),
  });
  return { app: createApp(db) };
}

async function page(app: ReturnType<typeof createApp>, path: string, host: string) {
  const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
  expect(res.status, `${host}${path}`).toBe(200);
  const html = (await res.text()).replace(/<!-- -->/g, "");
  return { html, text: readableText(html) };
}

/** Keys at every depth, so a changed value never hides a changed shape. */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shapeOf);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, shapeOf(v)])
    );
  }
  return typeof value;
}

describe("Qatar's 787 goal is said as Qatar's, and as passed from January 1, 2027", () => {
  const full = qatarProgrammeState(wifiPhaseFamilies("QR") ?? {}, []);

  test("the goal's day ends with 2026, UTC", () => {
    expect(qatar787GoalPassed(ms(BEFORE_TURN))).toBe(false);
    expect(qatar787GoalPassed(ms(AFTER_TURN))).toBe(true);
    expect(QATAR_787_GOAL_SAID).toContain("Qatar said in August 2026");
  });

  test("the flight note", () => {
    expect(qatarRollingNote(ms(BEFORE_TURN))).toBe(
      "Qatar's 787-9 Starlink installs are under way (on track to finish by the end of 2026, Qatar said in August 2026); this aircraft may or may not be equipped yet."
    );
    const after = qatarRollingNote(ms(AFTER_TURN));
    expect(after).toBe(
      "Qatar's 787-9 Starlink installs were on track to finish by the end of 2026, Qatar said in August 2026, and we hold no later word from Qatar that they are finished; this aircraft may or may not be equipped."
    );
    expect(after).not.toMatch(AHEAD);
  });

  test("the rollout line", () => {
    expect(qatarPhaseNote(full, ms(BEFORE_TURN))).toBe(
      `777, A350 and 787-8 fleets done; 787-9 installs under way (on track to finish by the end of 2026, Qatar said in August 2026). ${A321_LINE} The A380, A330, A320, 737 and freighters are not in the announced programme.`
    );
    const after = qatarPhaseNote(full, ms(AFTER_TURN));
    expect(after).toBe(
      `777, A350 and 787-8 fleets done; 787-9 installs were on track to finish by the end of 2026, Qatar said in August 2026, and we hold no later word from Qatar that they are finished. ${A321_LINE} The A380, A330, A320, 737 and freighters are not in the announced programme.`
    );
    expect(after).not.toMatch(AHEAD);
  });

  test("neither wording calls the goal this site's, at either clock", () => {
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      for (const words of [qatarRollingNote(ms(iso)), qatarPhaseNote(full, ms(iso))]) {
        expect(words, iso).not.toMatch(/due (by|end)|end-2026/);
        expect(words, iso).toContain(QATAR_787_GOAL_SAID);
      }
    }
  });

  test("/api/check-any-flight and check_flight for a 787-9: the words turn, the shape does not", async () => {
    const before = qatarApp(BEFORE_TURN, "2027-01-01");
    const b = await jsonOf(
      before.app,
      "/api/check-any-flight?flight_number=QR9&date=2027-01-01",
      hub
    );
    const bTool = await mcpTool(before.app, hub, "check_flight", {
      flight_number: "QR9",
      date: "2027-01-01",
    });
    // Qatar's own site answers the same flight with the same note.
    const own = "/api/check-flight?flight_number=QR9&date=2027-01-01";
    const ownBefore = await jsonOf(before.app, own, qrHost);
    expect(b.hasStarlink).toBeNull();
    expect(b.reason).toContain(qatarRollingNote(ms(BEFORE_TURN)));
    expect(bTool.text).toContain(qatarRollingNote(ms(BEFORE_TURN)));
    expect(ownBefore.reason).toContain(qatarRollingNote(ms(BEFORE_TURN)));

    const after = qatarApp(AFTER_TURN, "2027-01-01");
    const a = await jsonOf(
      after.app,
      "/api/check-any-flight?flight_number=QR9&date=2027-01-01",
      hub
    );
    const aTool = await mcpTool(after.app, hub, "check_flight", {
      flight_number: "QR9",
      date: "2027-01-01",
    });
    expect(a.reason).toContain(qatarRollingNote(ms(AFTER_TURN)));
    expect(a.reason).not.toMatch(AHEAD);
    expect(aTool.text).toContain(qatarRollingNote(ms(AFTER_TURN)));
    expect(aTool.text).not.toContain("under way");
    expect(aTool.isError).toBe(bTool.isError);
    expect(shapeOf(a)).toEqual(shapeOf(b));

    const ownAfter = await jsonOf(after.app, own, qrHost);
    expect(ownAfter.reason).toContain(qatarRollingNote(ms(AFTER_TURN)));
    expect(shapeOf(ownAfter)).toEqual(shapeOf(ownBefore));
  });

  test("Qatar's site: the flight question, visible and in its structured data", async () => {
    for (const [iso, said, not] of [
      [
        BEFORE_TURN,
        `A 787-9 may or may not yet: its installs were ${QATAR_787_GOAL_SAID}. ${A321_LINE} The A380`,
        QATAR_787_NO_LATER_WORD,
      ],
      [
        AFTER_TURN,
        `A 787-9 may or may not: its installs were ${QATAR_787_GOAL_SAID}, and ${QATAR_787_NO_LATER_WORD}. ${A321_LINE} The A380`,
        "may or may not yet",
      ],
    ] as const) {
      const { app } = qatarApp(iso, "2027-01-01");
      const home = await page(app, "/", qrHost);
      expect(home.text, iso).toContain(said);
      expect(home.text, iso).not.toContain(not);
      expect(home.text, iso).not.toContain("expects to finish");
      const ld = [
        ...home.html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
      ]
        .map((m) => m[1])
        .join("\n");
      expect(ld, iso).toContain(said.replace(" The A380", ""));
      expect(ld, iso).not.toContain(not);
    }
  });

  // Four more places on Qatar's page spoke of the 787-9 in the present with no
  // date: its first line, the header strip, the status tile and the first
  // answer. Each turns by the same rule, and its two short labels say only that
  // a finish isn't confirmed.
  test("Qatar's site: the first line, the header strip, the status tile and the first answer", async () => {
    const dated = `787-9 installs were ${QATAR_787_GOAL_SAID}, and ${QATAR_787_NO_LATER_WORD}.`;
    // The strip colours the type's name, so its label is counted with tags out.
    const count = (text: string, words: string) =>
      text.replace(/<[^>]+>/g, "").split(words).length - 1;
    const structured = (html: string) =>
      [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map((m) => m[1])
        .join("\n");

    const before = await page(qatarApp(BEFORE_TURN, "2027-01-01").app, "/", qrHost);
    expect(before.text).toContain(
      `aren't confirmed, and is fitting its 787-9s now. ${A321_LINE} The A380, A330, A320 and 737 are not in the programme.`
    );
    const beforeAnswer = `its Boeing 787-8 fleet since August 2026. The 787-9 fleet is being fitted now. ${A321_LINE} The A380, A330, A320, 737 and freighters are not in the programme.`;
    expect(before.text).toContain(beforeAnswer);
    expect(structured(before.html)).toContain(beforeAnswer);
    expect(count(before.text, "787-9 installing")).toBe(2);
    expect(before.text).not.toContain("not confirmed finished");
    expect(before.html).not.toContain(QATAR_787_NO_LATER_WORD);

    const after = await page(qatarApp(AFTER_TURN, "2027-01-01").app, "/", qrHost);
    expect(after.text).toContain(
      `aren't confirmed. Its ${dated} ${A321_LINE} The A380, A330, A320 and 737 are not in the programme.`
    );
    const afterAnswer = `its Boeing 787-8 fleet since August 2026. The ${dated} ${A321_LINE} The A380, A330, A320, 737 and freighters are not in the programme.`;
    expect(after.text).toContain(afterAnswer);
    expect(structured(after.html)).toContain(afterAnswer);
    expect(count(after.text, "787-9 not confirmed finished")).toBe(2);
    for (const words of [after.text, structured(after.html)]) {
      expect(words).not.toMatch(/787-9 installing|is fitting its|being fitted now|under way/);
    }
  });

  test("the hub's Qatar page and both llms.txt carry the rollout line of the day", async () => {
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      const { app } = qatarApp(iso, "2027-01-01");
      const line = qatarPhaseNote();
      expect(line, iso).toBe(AIRLINES.QR.rollout.phaseNote);
      expect(line.includes(QATAR_787_NO_LATER_WORD), iso).toBe(iso === AFTER_TURN);
      for (const [path, host] of [
        ["/airlines/qatar", hub],
        ["/llms.txt", hub],
        ["/llms.txt", qrHost],
      ] as const) {
        const { text } = await page(app, path, host);
        expect(text, `${iso} ${host}${path}`).toContain(line);
        expect(text, `${iso} ${host}${path}`).not.toContain("installs due");
      }
    }
  });

  test("with the 787-9 marked done, no line names the goal", () => {
    const finished = qatarProgrammeState(
      { ...(wifiPhaseFamilies("QR") ?? {}), "B787-9": "confirmed" },
      []
    );
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      const note = qatarPhaseNote(finished, ms(iso));
      expect(note, iso).toContain(A321_LINE);
      expect(note.replace(A321_LINE, ""), iso).not.toContain("2026");
    }
  });
});

/**
 * Three more Qatar lines spoke of the 787-9's installs in the present and
 * named no date: "787-9 installs are under way" closing every answer with no
 * aircraft to name, "787-9 installs are mid-rollout." under a flight's past
 * days, and "more on a type still being fitted" in the assistant's route
 * line. None was false at midnight, but from January 1 each stood beside a
 * scheduled 787-9's "we hold no later word from Qatar that they are finished"
 * and said more than that. Each now turns by the same clock rule.
 *
 * The answer built from a flight's past days is reached here through the app:
 * with its note pinned to the before-turn words the whole suite once passed at
 * a January clock.
 */
describe("Qatar's other 787-9 lines turn with the same clock", () => {
  // Doha is three hours ahead, so both clocks read January 1 there and the
  // same stored days answer the same dates either side of the turn.
  const NEXT_DAY = "2027-01-02";
  const WEEKS_OUT = "2027-01-20";
  const SEASONS_OUT = "2027-12-01";
  const LONG_PAST = "2026-12-20";
  const DATED_NOTE =
    "installs were on track to finish by the end of 2026, Qatar said in August 2026, and we hold no later word from Qatar that they are finished";
  /** The present-tense words, none of which may outlive the goal's day. */
  const PRESENT = /under way|mid-rollout|mid-installation|still being fitted|being fitted now/;
  type Seed = (db: Db, now: number) => void;

  /** Schedule for tomorrow: QR9 on a 787-9, QR1 on an A350. Twenty past days:
   * QR21 all 787-9, QR23 eight 787-9 and twelve A350, QR7 all A350. `more`
   * adds what one answer needs and the others must not see. */
  function historyApp(nowIso: string, more?: Seed): ReturnType<typeof createApp> {
    setSystemTime(new Date(nowIso));
    const db = makeFreshDb();
    const now = utc(nowIso);
    for (const [fn, eq] of [
      ["QR9", "789"],
      ["QR1", "359"],
    ] as const) {
      const dep = utc(`${NEXT_DAY}T06:40:00Z`);
      upsertQatarSchedule(db, {
        flight_number: fn,
        scheduled_date: NEXT_DAY,
        departure_airport: "DOH",
        arrival_airport: "LHR",
        departure_time: dep,
        arrival_time: dep + 7 * 3600,
        equipment_code: eq,
        wifi_verdict: qatarEquipmentToWifi(eq),
        flight_status: "SCHEDULED",
        last_updated: now,
      });
    }
    for (let i = 0; i < 20; i++) {
      const date = `2026-12-${String(11 + i).padStart(2, "0")}`;
      for (const [fn, eq] of [
        ["QR21", "789"],
        ["QR23", i % 5 < 2 ? "789" : "359"],
        ["QR7", "359"],
      ] as const) {
        const dep = utc(`${date}T06:40:00Z`);
        upsertQatarEquipmentHistory(
          db,
          {
            flight_number: fn,
            departure_airport: "DOH",
            service_date: date,
            arrival_airport: "LHR",
            departure_time: dep,
            arrival_time: dep + 7 * 3600,
            equipment_code: eq,
            flight_status: "ARRIVED",
            fetch_origin: "DOH",
            fetch_destination: "LHR",
            fetch_date: date,
          },
          now
        );
      }
    }
    more?.(db, now);
    return createApp(db);
  }

  /** DOH to LHR read for the asked day and the day before, so a flight with
   * past days there and no row on the asked day is absent, not unread. */
  const routeRead: Seed = (db, now) => {
    for (const date of ["2027-01-01", NEXT_DAY]) {
      recordQatarFetchCoverage(db, "DOH", "LHR", date, now);
    }
  };

  /** QR31, cancelled on each of its twenty past days. */
  const cancelledDays: Seed = (db, now) => {
    for (let i = 0; i < 20; i++) {
      const date = `2026-12-${String(11 + i).padStart(2, "0")}`;
      const dep = utc(`${date}T06:40:00Z`);
      upsertQatarEquipmentHistory(
        db,
        {
          flight_number: "QR31",
          departure_airport: "DOH",
          service_date: date,
          arrival_airport: "LHR",
          departure_time: dep,
          arrival_time: dep + 7 * 3600,
          equipment_code: "789",
          flight_status: "CANCELLED",
          fetch_origin: "DOH",
          fetch_destination: "LHR",
          fetch_date: date,
        },
        now
      );
    }
  };

  /** One flight and date through every door a flight answer leaves by. */
  async function answers(app: ReturnType<typeof createApp>, flight: string, date: string) {
    const query = `flight_number=${flight}&date=${date}`;
    const any = await jsonOf(app, `/api/check-any-flight?${query}`, hub);
    const own = await jsonOf(app, `/api/check-flight?${query}`, qrHost);
    const args = { flight_number: flight, date };
    const check = await mcpTool(app, hub, "check_flight", args);
    const predict = await mcpTool(app, hub, "predict_flight_starlink", args);
    return { any, own, check, predict };
  }

  /** Before the turn every door says `before`; after it, `after` and no
   * present-tense word; and no door's shape moves. */
  async function expectTurn(
    flight: string,
    date: string,
    before: string,
    after: string,
    more?: Seed
  ) {
    const b = await answers(historyApp(BEFORE_TURN, more), flight, date);
    for (const [door, text] of [
      ["check-any-flight", b.any.reason],
      ["check-flight", b.own.reason],
      ["check_flight", b.check.text],
      ["predict_flight_starlink", b.predict.text],
    ] as const) {
      expect(text, `${flight} ${date} ${door}, before`).toContain(before);
      expect(text, `${flight} ${date} ${door}, before`).not.toContain(QATAR_787_NO_LATER_WORD);
    }
    const a = await answers(historyApp(AFTER_TURN, more), flight, date);
    for (const [door, text] of [
      ["check-any-flight", a.any.reason],
      ["check-flight", a.own.reason],
      ["check_flight", a.check.text],
      ["predict_flight_starlink", a.predict.text],
    ] as const) {
      expect(text, `${flight} ${date} ${door}, after`).toContain(after);
      expect(text, `${flight} ${date} ${door}, after`).not.toMatch(PRESENT);
    }
    expect(shapeOf(a.any)).toEqual(shapeOf(b.any));
    expect(shapeOf(a.own)).toEqual(shapeOf(b.own));
    expect(a.check.isError).toBe(b.check.isError);
    expect(a.predict.isError).toBe(b.predict.isError);
    return { b, a };
  }

  test("the three lines, word for word, either side of the turn", () => {
    expect(qatarFamilySentence(ms(BEFORE_TURN))).toBe(
      "Qatar reports its 777, A350 and 787-8 fleets fitted; 787-9 installs are under way; its new A321neo (A321LR) isn't confirmed either way; A380, A330, A320 and 737 aren't in the program."
    );
    expect(qatarFamilySentence(ms(AFTER_TURN))).toBe(
      `Qatar reports its 777, A350 and 787-8 fleets fitted; 787-9 ${DATED_NOTE}; its new A321neo (A321LR) isn't confirmed either way; A380, A330, A320 and 737 aren't in the program.`
    );
    expect(qatarSomeRollingNote(ms(BEFORE_TURN))).toBe("787-9 installs are mid-rollout.");
    expect(qatarSomeRollingNote(ms(AFTER_TURN))).toBe(`787-9 ${DATED_NOTE}.`);
    expect(qatarRollingRouteWords(2, ms(BEFORE_TURN))).toEqual({
      count: ", 2 more on a type still being fitted",
      sentence: "",
    });
    expect(qatarRollingRouteWords(2, ms(AFTER_TURN))).toEqual({
      count: ", 2 more on the 787-9",
      sentence: ` Qatar's 787-9 Starlink ${DATED_NOTE}.`,
    });
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      expect(qatarRollingRouteWords(0, ms(iso)), iso).toEqual({ count: "", sentence: "" });
    }
    for (const words of [
      qatarFamilySentence(ms(AFTER_TURN)),
      qatarSomeRollingNote(ms(AFTER_TURN)),
      qatarRollingRouteWords(2, ms(AFTER_TURN)).count,
      qatarRollingRouteWords(2, ms(AFTER_TURN)).sentence,
    ]) {
      expect(words).not.toMatch(AHEAD);
      expect(words).not.toMatch(PRESENT);
    }
    expect(DATED_NOTE).toBe(`installs were ${QATAR_787_GOAL_SAID}, and ${QATAR_787_NO_LATER_WORD}`);
  });

  test("past days, most of them 787-9s: the answer carries the flight note of the day", async () => {
    const { b, a } = await expectTurn(
      "QR21",
      WEEKS_OUT,
      qatarRollingNote(ms(BEFORE_TURN)),
      qatarRollingNote(ms(AFTER_TURN))
    );
    expect(b.any.reason).toBe(
      `Qatar publishes the aircraft type about 6 days before departure. QR21 over its last 20 operating days (flown and scheduled): 787-9 ×20 — mostly 787-9. ${qatarRollingNote(ms(BEFORE_TURN))}`
    );
    expect(a.any.reason).toBe(
      `Qatar publishes the aircraft type about 6 days before departure. QR21 over its last 20 operating days (flown and scheduled): 787-9 ×20 — mostly 787-9. Qatar's 787-9 Starlink ${DATED_NOTE}; this aircraft may or may not be equipped.`
    );
    expect(a.any.reason).not.toMatch(AHEAD);
  });

  test("past days, some of them 787-9s: mid-rollout before, the dated note after", async () => {
    const { b, a } = await expectTurn(
      "QR23",
      WEEKS_OUT,
      "787-9 installs are mid-rollout.",
      `787-9 ${DATED_NOTE}.`
    );
    const lead =
      "Qatar publishes the aircraft type about 6 days before departure. QR23 over its last 20 operating days (flown and scheduled): A350-900 ×12, 787-9 ×8 — 12 on types Qatar reports fully fitted with Starlink (at least 41%).";
    expect(b.any.reason).toBe(`${lead} 787-9 installs are mid-rollout.`);
    expect(a.any.reason).toBe(`${lead} 787-9 ${DATED_NOTE}.`);
    expect(a.any.probability).toBe(b.any.probability);
  });

  test("past days with no 787-9 say nothing of its installs at either clock", async () => {
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      const { any, check } = await answers(historyApp(iso), "QR7", WEEKS_OUT);
      for (const text of [any.reason, check.text]) {
        expect(text, iso).toContain("QR7 over its last 20 operating days");
        expect(text, iso).not.toContain("787-9");
        expect(text, iso).not.toContain("2026");
      }
    }
  });

  test("the reason follows the clock it is handed, whatever verdict it is built from", () => {
    const window = flightDateWindow(WEEKS_OUT);
    if (!window) throw new Error(`${WEEKS_OUT} is a real date`);
    const base: Extract<QatarVerdict, { kind: "qatar_history" }> = {
      kind: "qatar_history",
      window,
      normalized: "QR23",
      daysOut: 19,
      basis: "history",
      nDays: 20,
      nFlown: 20,
      nScheduled: 0,
      yesDays: 12,
      rollingDays: 8,
      noDays: 0,
      unknownDays: 0,
      probability: 0.41,
      grade: "medium",
      mix: [
        { equipment_code: "359", aircraft_type: "Airbus A350-900", class: "yes", count: 12 },
        { equipment_code: "789", aircraft_type: "Boeing 787-9", class: "rolling", count: 8 },
      ],
      season: { query: "W26", used: "W26", shifted: false, tooFar: false },
      mostlyRolling: false,
    };
    const some = (iso: string) => qatarHistoryReason(base, ms(iso));
    const most = (iso: string) => qatarHistoryReason({ ...base, mostlyRolling: true }, ms(iso));
    const far = (iso: string) =>
      qatarHistoryReason({ ...base, season: { ...base.season, tooFar: true } }, ms(iso));
    expect(some(BEFORE_TURN)).toEndWith(" 787-9 installs are mid-rollout.");
    expect(some(AFTER_TURN)).toEndWith(` 787-9 ${DATED_NOTE}.`);
    expect(most(BEFORE_TURN)).toEndWith(`— mostly 787-9. ${qatarRollingNote(ms(BEFORE_TURN))}`);
    expect(most(AFTER_TURN)).toEndWith(`— mostly 787-9. ${qatarRollingNote(ms(AFTER_TURN))}`);
    expect(far(BEFORE_TURN)).toEndWith(qatarFamilySentence(ms(BEFORE_TURN)));
    expect(far(AFTER_TURN)).toEndWith(qatarFamilySentence(ms(AFTER_TURN)));
    for (const words of [some(AFTER_TURN), most(AFTER_TURN), far(AFTER_TURN)]) {
      expect(words).not.toMatch(PRESENT);
    }
  });

  // The last two rows had no test: with either answer pinned to the
  // before-turn sentence the whole suite once passed at a January clock.
  test.each([
    ["QR8888", NEXT_DAY, "We haven't observed QR8888 on the Qatar routes we track yet", undefined],
    ["QR9", LONG_PAST, "No Qatar schedule on record for QR9 on this date.", undefined],
    ["QR23", SEASONS_OUT, "More than a schedule season ahead", undefined],
    ["QR7", NEXT_DAY, "Not in Qatar's published schedule for this date", routeRead],
    ["QR31", WEEKS_OUT, "Qatar cancelled QR31 on every recent operating day", cancelledDays],
  ] as const)(
    "with no aircraft to name, %s on %s closes with the sentence of the day",
    async (flight, date, opens, more) => {
      const { b, a } = await expectTurn(
        flight,
        date,
        qatarFamilySentence(ms(BEFORE_TURN)),
        qatarFamilySentence(ms(AFTER_TURN)),
        more
      );
      expect(b.any.reason).toStartWith(opens);
      expect(a.any.reason).toStartWith(opens);
      expect(b.any.reason).toEndWith(
        "787-9 installs are under way; its new A321neo (A321LR) isn't confirmed either way; A380, A330, A320 and 737 aren't in the program."
      );
      expect(a.any.reason).toEndWith(
        `787-9 ${DATED_NOTE}; its new A321neo (A321LR) isn't confirmed either way; A380, A330, A320 and 737 aren't in the program.`
      );
    }
  );

  test("the assistant's route line", async () => {
    const route = { origin: "DOH", destination: "LHR" };
    const b = await mcpTool(historyApp(BEFORE_TURN), hub, "predict_route_starlink", route);
    expect(b.text).toContain(
      "- **Qatar Airways**: 1 of 2 scheduled departures in the next ~6 days on Starlink-fitted aircraft types, 1 more on a type still being fitted (QR9, QR1). Starlink follows the aircraft type"
    );
    expect(b.text).not.toContain(QATAR_787_NO_LATER_WORD);
    const a = await mcpTool(historyApp(AFTER_TURN), hub, "predict_route_starlink", route);
    expect(a.text).toContain(
      `- **Qatar Airways**: 1 of 2 scheduled departures in the next ~6 days on Starlink-fitted aircraft types, 1 more on the 787-9 (QR9, QR1). Qatar's 787-9 Starlink ${DATED_NOTE}. Starlink follows the aircraft type`
    );
    expect(a.text).not.toMatch(PRESENT);
    expect(a.isError).toBe(b.isError);
  });

  // The after-turn words name the 787-9 by hand. When the phase table stops
  // listing it as the one type installing, rewrite them: no clock does that.
  test("the 787-9 is the one type the phase table still lists as installing", () => {
    expect(qatarProgrammeState(wifiPhaseFamilies("QR") ?? {}, []).installing).toEqual(["787-9"]);
  });
});

/**
 * One more line: Qatar's forecast by flight number, which names every type's
 * phase in a sentence shared with Hawaiian, said "B787-9: mid-installation"
 * at every clock. It is what /api/predict-flight on Qatar's site and
 * predict_flight_starlink on Qatar's scope answer every QR flight with. The
 * word stays Hawaiian's, whose 787s it is true of and whose answers the
 * golden pins, and turns for Qatar alone.
 */
describe("Qatar's forecast by type turns with the same clock; Hawaiian's does not", () => {
  const DATED_NOTE = `installs were ${QATAR_787_GOAL_SAID}, and ${QATAR_787_NO_LATER_WORD}`;
  const WORD = "mid-installation";
  const haHost = SITES.hawaiian.canonicalHost;
  const uaHost = SITES.united.canonicalHost;

  function freshApp(nowIso: string): ReturnType<typeof createApp> {
    setSystemTime(new Date(nowIso));
    return createApp(makeFreshDb());
  }

  /** predict_flight_starlink, with the connector's scope set by its address. */
  async function predictTool(
    app: ReturnType<typeof createApp>,
    host: string,
    args: Record<string, unknown>,
    query = ""
  ) {
    const params = { name: "predict_flight_starlink", arguments: args };
    const res = await app.dispatch(mcpReq(host, "tools/call", params, { query }));
    expect(res.status, `${host}/mcp${query}`).toBe(200);
    return toolText(await res.json());
  }

  /** A QR flight through every door that answers it by the type sentence. */
  async function qatarDoors(nowIso: string) {
    const app = freshApp(nowIso);
    const rest = "/api/predict-flight?flight_number=QR9";
    return {
      undated: await jsonOf(app, rest, qrHost),
      dated: await jsonOf(app, `${rest}&date=2027-01-20`, qrHost),
      own: await predictTool(app, qrHost, { flight_number: "QR9" }),
      ownDated: await predictTool(app, qrHost, { flight_number: "QR9", date: "2027-01-20" }),
      scoped: await predictTool(app, uaHost, { flight_number: "QR9" }, "?scope=QR"),
    };
  }

  test("the override is Qatar's alone, and only once the goal's day is over", () => {
    expect(rollingLabelOverride("QR", ms(BEFORE_TURN))).toBeNull();
    expect(rollingLabelOverride("QR", ms(AFTER_TURN))).toBe(DATED_NOTE);
    for (const code of Object.keys(AIRLINES).filter((c) => c !== "QR")) {
      for (const iso of [BEFORE_TURN, AFTER_TURN, "2030-01-01T00:00:00Z"]) {
        expect(rollingLabelOverride(code, ms(iso)), `${code} ${iso}`).toBeNull();
      }
    }
  });

  test("every door: the 787-9's label turns, and nothing else in the answer moves", async () => {
    const b = await qatarDoors(BEFORE_TURN);
    const a = await qatarDoors(AFTER_TURN);
    const texts = (d: Awaited<ReturnType<typeof qatarDoors>>) =>
      [
        ["predict-flight", d.undated.message],
        ["predict-flight, dated", d.dated.message],
        ["predict_flight_starlink", d.own.text],
        ["predict_flight_starlink, dated", d.ownDated.text],
        ["predict_flight_starlink, ?scope=QR", d.scoped.text],
      ] as const;
    const after = texts(a);
    for (const [i, [door, before]] of texts(b).entries()) {
      expect(before, `${door}, before`).toContain(`; B787-9: ${WORD}; `);
      expect(before, `${door}, before`).not.toContain(QATAR_787_NO_LATER_WORD);
      expect(after[i][1], `${door}, after`).toBe(before.replace(WORD, DATED_NOTE));
      expect(after[i][1], `${door}, after`).toContain(`; B787-9: ${DATED_NOTE}; `);
      expect(after[i][1], `${door}, after`).not.toMatch(
        /mid-installation|under way|being fitted|\bdue\b/
      );
    }
    expect(shapeOf(a.undated)).toEqual(shapeOf(b.undated));
    expect(shapeOf(a.dated)).toEqual(shapeOf(b.dated));
    for (const door of ["own", "ownDated", "scoped"] as const) {
      expect(a[door].isError, door).toBe(b[door].isError);
    }
  });

  test("the sentence, word for word, either side of the turn", async () => {
    const lead =
      "Starlink on Qatar Airways is determined by aircraft type — B777/A350/B787-8: Starlink (rollout complete); B787-9: ";
    const rest =
      "; A321: not confirmed either way; B777F/B747F/A380/A330/A320/B737: no Starlink. Check a specific flight and date to see which aircraft type is scheduled.";
    expect((await qatarDoors(BEFORE_TURN)).undated.message).toBe(`${lead}${WORD}${rest}`);
    expect((await qatarDoors(AFTER_TURN)).undated.message).toBe(
      `${lead}installs were on track to finish by the end of 2026, Qatar said in August 2026, and we hold no later word from Qatar that they are finished${rest}`
    );
  });

  test("Hawaiian's 787s stay mid-installation, byte for byte, at either clock", async () => {
    const doors = async (iso: string) => {
      const app = freshApp(iso);
      return {
        predict: await jsonOf(app, "/api/predict-flight?flight_number=HA50", haHost),
        check: await jsonOf(app, "/api/check-flight?flight_number=HA50&date=2027-01-20", haHost),
        any: await jsonOf(app, "/api/check-any-flight?flight_number=HA50&date=2027-01-20", hub),
        tool: await mcpTool(app, haHost, "check_flight", {
          flight_number: "HA50",
          date: "2027-01-20",
        }),
      };
    };
    const b = await doors(BEFORE_TURN);
    const a = await doors(AFTER_TURN);
    for (const text of [b.predict.message, b.check.message, b.any.reason, b.tool.text]) {
      expect(text).toContain(`; B787: ${WORD}; `);
      expect(text).not.toContain("Qatar");
    }
    expect(a).toEqual(b);
  });

  // No served Qatar answer reaches the type sentence's dated form today: a
  // dated ask is answered from the schedule first. So no door above would
  // fail if the label turned for undated asks alone. This holds that form
  // itself, built from the answer the doors serve.
  test("the dated form of the type sentence turns too, word for word", async () => {
    const table = wifiPhaseFamilies("QR") ?? {};
    const answer: CarrierPrediction = {
      kind: "type_split",
      groups: (["confirmed", "rolling", "unconfirmed", "negative"] as const)
        .map((phase) => ({
          phase,
          families: Object.keys(table).filter((f) => table[f] === phase),
        }))
        .filter((g) => g.families.length > 0),
    };
    const DATE = "2027-01-20";
    const DATED_TAIL = `No aircraft schedule is on file for this flight on ${DATE} yet`;
    const said = async (iso: string) => {
      const served = (await qatarDoors(iso)).undated.message as string;
      setSystemTime(new Date(iso));
      // The hand-built answer is the one the doors serve: its undated form
      // is their sentence, byte for byte.
      expect(describeCarrierPrediction(AIRLINES.QR, answer), iso).toBe(served);
      return describeCarrierPrediction(AIRLINES.QR, answer, { date: DATE });
    };
    const before = await said(BEFORE_TURN);
    expect(before).toContain(`; B787-9: ${WORD}; `);
    expect(before).toContain(DATED_TAIL);
    const after = await said(AFTER_TURN);
    expect(after).toBe(before.replace(WORD, DATED_NOTE));
    expect(after).toContain(`; B787-9: ${DATED_NOTE}; `);
    expect(after).toContain(DATED_TAIL);
    expect(after).not.toMatch(/mid-installation|under way|being fitted|\bdue\b/);
  });

  // The hub's page rewrites "mid-installation" for a traveller. The dated
  // words are already a traveller's, so they pass through as written.
  test("the page's plain-words rules leave the dated label as it is", async () => {
    const said = (await qatarDoors(AFTER_TURN)).undated.message as string;
    const plain = plainWords(said);
    expect(plain).toContain(`B787-9: ${DATED_NOTE}; `);
    expect(plain).not.toMatch(/being fitted now|mid-installation/);
    expect(plainWords((await qatarDoors(BEFORE_TURN)).undated.message)).toContain(
      "B787-9: being fitted now; "
    );
  });
});

describe("Delta's letter names its year", () => {
  test("a Delta lookup says early 2027 at either side of the turn, with no new key", () => {
    for (const iso of [BEFORE_TURN, AFTER_TURN, "2027-04-30T23:59:59Z"]) {
      setSystemTime(new Date(iso));
      const info = untrackedAirlineInfo("DL100");
      expect(info?.as_of, iso).toBe("2026-11-21");
      expect(info?.fact, iso).toContain("in early 2027 Delta will offer free Wi-Fi");
      expect(info?.summary, iso).not.toMatch(YEARLESS);
      expect("date_passed" in (info as object), iso).toBe(false);
    }
  });

  test("once early 2027 is over, the answer says no later word is held", () => {
    setSystemTime(new Date("2027-05-01T00:00:00Z"));
    const info = untrackedAirlineInfo("DL100");
    expect(info?.date_passed).toBe(DEFAULT_NOTE);
    expect(info?.summary).toContain(`.) ${DEFAULT_NOTE} ${info?.caveat}`);
  });

  test("no Delta fact names a time with no year", () => {
    setSystemTime(new Date(AFTER_TURN));
    const info = untrackedAirlineInfo("DL100");
    expect(info?.fact).not.toMatch(YEARLESS);
  });
});

describe("an airline's statement names its year", () => {
  test("SAS: further installations were planned before the end of 2026", () => {
    const cfg = AIRLINES.SK;
    if (!cfg.statementRule) throw new Error("SAS is answered by its statement");
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      const answer = statementAnswer(
        { name: cfg.name, iata: cfg.iata, statementRule: cfg.statementRule },
        { today: iso.slice(0, 10), date: iso.slice(0, 10) }
      );
      expect(answer.outcome, iso).toBe("needs_type");
      expect(answer.sentence, iso).toContain(
        "SAS said on Sep 1, 2026 that all 81 of its A320neo aircraft are equipped with Starlink."
      );
      expect(answer.sentence, iso).toContain(
        "with further installations planned before the end of 2026."
      );
      // The plan's time runs out with 2026, so the answer says what came of it.
      expect(answer.sentence, iso).toContain(
        "On Dec 8, 2026, as Drive Tesla Canada reported, SAS said that its first A350 had completed its Starlink installation."
      );
    }
  });

  test("no statement rule's own words name a time with no year", () => {
    const yearless: string[] = [];
    for (const cfg of Object.values(AIRLINES)) {
      const rule = cfg.statementRule;
      if (!rule) continue;
      const words = [
        rule.claim,
        rule.by === "fleet" ? "" : rule.beyond,
        rule.by === "type" ? (rule.unclearNote ?? "") : "",
        (rule.by === "type" ? rule.caution : "") ?? "",
        (rule.by === "fleet" ? rule.except?.notice : "") ?? "",
        rule.validThroughReason,
      ];
      for (const w of words) if (YEARLESS.test(w)) yearless.push(`${cfg.iata}: ${w}`);
    }
    expect(yearless, "write the year into these words").toEqual([]);
  });
});
