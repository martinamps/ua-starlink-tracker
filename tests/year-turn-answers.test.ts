/**
 * Three airline phrases inside pinned flight answers named a time by a word
 * that goes false when 2026 ends: Qatar's 787-9 installs "(due end-2026)",
 * Delta's "early next year" and SAS's "before the end of the year". Each now
 * names its year and whose word it is, and Qatar's, which this site words,
 * reads the same on both sides. Clocks either side of the
 * year's last second; a fresh app at each, so no page cache carries a clock
 * over. The golden pins the same answers at its own clock of September 2026.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  AIRLINES,
  QATAR_787_INSTALLS,
  QATAR_A321_REPORT,
  SITES,
  qatarPhaseNote,
  qatarProgrammeState,
  rollingLabelOverride,
  wifiPhaseFamilies,
} from "../src/airlines/registry";
import { statementAnswer } from "../src/airlines/statement-rule";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { qatarEquipmentToWifi } from "../src/api/qatar-status";
import {
  QATAR_FAMILY_SENTENCE,
  QATAR_ROLLING_NOTE,
  QATAR_SOME_ROLLING_NOTE,
  qatarRollingRouteWords,
} from "../src/api/qatar-verdict";
import { plainWords } from "../src/client/flight-search";
import {
  recordQatarFetchCoverage,
  upsertQatarEquipmentHistory,
  upsertQatarSchedule,
} from "../src/database/database";
import { createApp } from "../src/server/app";
import { jsonOf, makeFreshDb, mcpReq, mcpTool, readableText, req, toolText, utc } from "./helpers";

const BEFORE_TURN = "2026-12-31T23:59:59Z";
const AFTER_TURN = "2027-01-01T00:00:00Z";
/** The A321neo's sentence, which follows the 787-9's wherever types are listed. */
const A321_LINE = `The new A321neo (A321LR) isn't confirmed: ${QATAR_A321_REPORT}.`;
const DEFAULT_NOTE = "A date named here has passed, and we hold no later word on it.";
/** A time named with no year, which reads as another year once one turns. */
const YEARLESS =
  /\b(next year|this year|(end of|later in|within|during|early in) the year|coming (days|weeks|months))\b/i;
/** Words that put the end of 2026 ahead of the reader. */
const AHEAD = /\bdue\b|\bexpects?\b|\bwill\b|\bunder way\b|\byet\b/;
/** Words that claim an install is going on now. */
const PRESENT = /under way|mid-rollout|mid-installation|still being fitted|being fitted now/;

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

describe("Qatar's 787-9: three dated statements, and one wording on both sides of the year's end", () => {
  const full = qatarProgrammeState(wifiPhaseFamilies("QR") ?? {}, []);

  test("the words: Qatar's goal, the report as a report, and no word from Qatar", () => {
    expect(QATAR_787_INSTALLS).toBe(
      "installs were on track to finish by the end of 2026, Qatar said in August 2026, and One Mile at a Time reported on December 23, 2026 that all of Qatar's 787s have Starlink, but we hold no word from Qatar that they are finished"
    );
    expect(QATAR_ROLLING_NOTE).toBe(
      `Qatar's 787-9 Starlink ${QATAR_787_INSTALLS}; this aircraft may or may not be equipped.`
    );
    expect(qatarPhaseNote(full)).toBe(
      `777, A350 and 787-8 fleets done; 787-9 ${QATAR_787_INSTALLS}. ${A321_LINE} The A380, A330, A320, 737 and freighters are not in the announced programme.`
    );
    expect(QATAR_FAMILY_SENTENCE).toBe(
      "Qatar reports its 777, A350 and 787-8 fleets fitted; its 787-9s aren't all confirmed; its new A321neo (A321LR) isn't confirmed either way; A380, A330, A320 and 737 aren't in the program."
    );
    expect(QATAR_SOME_ROLLING_NOTE).toBe(`787-9 ${QATAR_787_INSTALLS}.`);
    expect(qatarRollingRouteWords(2)).toEqual({
      count: ", 2 more on the 787-9",
      sentence: ` Qatar's 787-9 Starlink ${QATAR_787_INSTALLS}.`,
    });
    expect(qatarRollingRouteWords(0)).toEqual({ count: "", sentence: "" });
    for (const words of [QATAR_ROLLING_NOTE, qatarPhaseNote(full), QATAR_FAMILY_SENTENCE]) {
      expect(words).not.toMatch(PRESENT);
      expect(words).not.toMatch(AHEAD);
      // The article's own count isn't Qatar's, and Qatar's plan is smaller.
      expect(words).not.toContain("180");
    }
  });

  test("a scheduled 787-9 is a maybe at every door, the same before and after", async () => {
    const at = async (iso: string) => {
      const { app } = qatarApp(iso, "2027-01-01");
      const query = "flight_number=QR9&date=2027-01-01";
      const args = { flight_number: "QR9", date: "2027-01-01" };
      return {
        any: await jsonOf(app, `/api/check-any-flight?${query}`, hub),
        // Qatar's own site answers the same flight with the same note.
        own: await jsonOf(app, `/api/check-flight?${query}`, qrHost),
        tool: await mcpTool(app, hub, "check_flight", args),
      };
    };
    const before = await at(BEFORE_TURN);
    expect(before.any.hasStarlink).toBeNull();
    for (const text of [before.any.reason, before.own.reason, before.tool.text]) {
      expect(text).toContain(QATAR_ROLLING_NOTE);
    }
    expect(before.tool.text).toStartWith("Maybe — ");
    expect(await at(AFTER_TURN)).toEqual(before);
  });

  test("Qatar's site: first line, header strip, status tile, answers and structured data", async () => {
    // The strip colours the type's name, so its label is counted with tags out.
    const count = (text: string, words: string) =>
      text.replace(/<[^>]+>/g, "").split(words).length - 1;
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      const { html, text } = await page(qatarApp(iso, "2027-01-01").app, "/", qrHost);
      const structured = [
        ...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g),
      ]
        .map((m) => m[1])
        .join("\n");
      expect(text, iso).toContain(
        `aren't confirmed. Its 787-9 ${QATAR_787_INSTALLS}. ${A321_LINE} The A380, A330, A320 and 737 are not in the programme.`
      );
      const which = `its Boeing 787-8 fleet since August 2026. The 787-9 ${QATAR_787_INSTALLS}. ${A321_LINE} The A380, A330, A320, 737 and freighters are not in the programme.`;
      const mine = `A 787-9 may or may not: its ${QATAR_787_INSTALLS}. ${A321_LINE} The A380, A330, A320 and 737 don't.`;
      for (const answer of [which, mine]) {
        expect(text, iso).toContain(answer);
        expect(structured, iso).toContain(answer);
      }
      expect(count(text, "787-9 not confirmed finished"), iso).toBe(2);
      for (const words of [text, structured]) {
        expect(words, iso).not.toMatch(
          /787-9 installing|is fitting its|being fitted now|under way/
        );
      }
    }
  });

  test("the hub's home and Qatar page and both llms.txt carry the rollout line", async () => {
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      const { app } = qatarApp(iso, "2027-01-01");
      const line = qatarPhaseNote();
      expect(line, iso).toBe(AIRLINES.QR.rollout.phaseNote);
      expect(line, iso).toContain(QATAR_787_INSTALLS);
      for (const [path, host] of [
        ["/", hub],
        ["/airlines/qatar", hub],
        ["/llms.txt", hub],
        ["/llms.txt", qrHost],
      ] as const) {
        const { text } = await page(app, path, host);
        expect(text, `${iso} ${host}${path}`).toContain(line);
      }
    }
  });

  test("with the 787-9 marked done, no line names the goal or its report", () => {
    const finished = qatarProgrammeState(
      { ...(wifiPhaseFamilies("QR") ?? {}), "B787-9": "confirmed" },
      []
    );
    const note = qatarPhaseNote(finished);
    expect(note).toContain(A321_LINE);
    expect(note.replace(A321_LINE, "")).not.toContain("2026");
  });

  // The words name the 787-9 by hand. When the phase table stops listing it as
  // the one type begun and not confirmed finished, rewrite them.
  test("the 787-9 is the one type the phase table still lists as rolling", () => {
    expect(full.installing).toEqual(["787-9"]);
  });
});

/**
 * The answers built from a flight's past days, the ones with no aircraft to
 * name, and the assistant's route line, reached through the app at both clocks.
 */
describe("Qatar's other 787-9 lines read the same at either clock", () => {
  // Doha is three hours ahead, so both clocks read January 1 there and the
  // same stored days answer the same dates either side of the turn.
  const NEXT_DAY = "2027-01-02";
  const WEEKS_OUT = "2027-01-20";
  const SEASONS_OUT = "2027-12-01";
  const LONG_PAST = "2026-12-20";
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

  /** Every door says `words`, claims no install under way, and answers the
   * same at both clocks. */
  async function expectSame(flight: string, date: string, words: string, more?: Seed) {
    const b = await answers(historyApp(BEFORE_TURN, more), flight, date);
    for (const [door, text] of [
      ["check-any-flight", b.any.reason],
      ["check-flight", b.own.reason],
      ["check_flight", b.check.text],
      ["predict_flight_starlink", b.predict.text],
    ] as const) {
      expect(text, `${flight} ${date} ${door}`).toContain(words);
      expect(text, `${flight} ${date} ${door}`).not.toMatch(PRESENT);
    }
    expect(await answers(historyApp(AFTER_TURN, more), flight, date)).toEqual(b);
    return b;
  }

  test("past days, most of them 787-9s: the answer carries the 787-9 note", async () => {
    const { any } = await expectSame("QR21", WEEKS_OUT, QATAR_ROLLING_NOTE);
    expect(any.reason).toBe(
      `Qatar publishes the aircraft type about 6 days before departure. QR21 over its last 20 operating days (flown and scheduled): 787-9 ×20 — mostly 787-9. ${QATAR_ROLLING_NOTE}`
    );
    expect(any.probability ?? null).toBeNull();
  });

  test("past days, some of them 787-9s: the odds, then the note", async () => {
    const { any } = await expectSame("QR23", WEEKS_OUT, QATAR_SOME_ROLLING_NOTE);
    expect(any.reason).toBe(
      `Qatar publishes the aircraft type about 6 days before departure. QR23 over its last 20 operating days (flown and scheduled): A350-900 ×12, 787-9 ×8 — 12 on types Qatar reports fully fitted with Starlink (at least 41%). ${QATAR_SOME_ROLLING_NOTE}`
    );
  });

  test("past days with no 787-9 say nothing of its installs", async () => {
    const { any, check } = await expectSame(
      "QR7",
      WEEKS_OUT,
      "QR7 over its last 20 operating days"
    );
    for (const text of [any.reason, check.text]) {
      expect(text).not.toContain("787-9");
      expect(text).not.toContain("2026");
    }
  });

  test.each([
    ["QR8888", NEXT_DAY, "We haven't observed QR8888 on the Qatar routes we track yet", undefined],
    ["QR9", LONG_PAST, "No Qatar schedule on record for QR9 on this date.", undefined],
    ["QR23", SEASONS_OUT, "More than a schedule season ahead", undefined],
    ["QR7", NEXT_DAY, "Not in Qatar's published schedule for this date", routeRead],
    ["QR31", WEEKS_OUT, "Qatar cancelled QR31 on every recent operating day", cancelledDays],
  ] as const)(
    "with no aircraft to name, %s on %s closes with the programme by type",
    async (flight, date, opens, more) => {
      const { any } = await expectSame(flight, date, QATAR_FAMILY_SENTENCE, more);
      expect(any.reason).toStartWith(opens);
      expect(any.reason).toEndWith(QATAR_FAMILY_SENTENCE);
    }
  );

  test("the assistant's route line", async () => {
    const route = { origin: "DOH", destination: "LHR" };
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      const { text } = await mcpTool(historyApp(iso), hub, "predict_route_starlink", route);
      expect(text, iso).toContain(
        `- **Qatar Airways**: 1 of 2 scheduled departures in the next ~6 days on Starlink-fitted aircraft types, 1 more on the 787-9. Flights on a fitted type: QR1. Not confirmed: QR9 (787-9). Qatar's 787-9 Starlink ${QATAR_787_INSTALLS}. Starlink follows the aircraft type`
      );
    }
  });
});

/**
 * Qatar's forecast by flight number names every type's phase in a sentence
 * shared with Hawaiian, which says "mid-installation" of a type begun and not
 * finished. It is what /api/predict-flight on Qatar's site and
 * predict_flight_starlink on Qatar's scope answer every QR flight with. The
 * word stays Hawaiian's, whose answers the golden pins.
 */
describe("Qatar's forecast by type says what is held of the 787-9", () => {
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

  test("the override is Qatar's alone", () => {
    expect(rollingLabelOverride("QR")).toBe(QATAR_787_INSTALLS);
    for (const code of Object.keys(AIRLINES).filter((c) => c !== "QR")) {
      expect(rollingLabelOverride(code), code).toBeNull();
    }
  });

  test("every door, word for word, at either clock", async () => {
    const want = `Starlink on Qatar Airways is determined by aircraft type — B777/A350/B787-8: Starlink (rollout complete); B787-9: ${QATAR_787_INSTALLS}; A321: not confirmed either way; B777F/B747F/A380/A330/A320/B737: no Starlink`;
    const b = await qatarDoors(BEFORE_TURN);
    expect(b.undated.message).toBe(
      `${want}. Check a specific flight and date to see which aircraft type is scheduled.`
    );
    for (const text of [b.dated.message, b.own.text, b.ownDated.text, b.scoped.text]) {
      expect(text).toContain(want);
    }
    expect(await qatarDoors(AFTER_TURN)).toEqual(b);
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

  // The hub's page rewrites "mid-installation" for a traveller. These words are
  // already a traveller's, so they pass through as written.
  test("the page's plain-words rules leave the 787-9's words as they are", async () => {
    const said = (await qatarDoors(AFTER_TURN)).undated.message as string;
    expect(plainWords(said)).toContain(`B787-9: ${QATAR_787_INSTALLS}; `);
    expect(plainWords(`B787: ${WORD}; `)).toContain("being fitted now");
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
