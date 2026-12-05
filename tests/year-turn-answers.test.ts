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
  SITES,
  qatar787GoalPassed,
  qatarPhaseNote,
  qatarProgrammeState,
  wifiPhaseFamilies,
} from "../src/airlines/registry";
import { statementAnswer } from "../src/airlines/statement-rule";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { qatarEquipmentToWifi } from "../src/api/qatar-status";
import { qatarRollingNote } from "../src/api/qatar-verdict";
import { upsertQatarSchedule } from "../src/database/database";
import { createApp } from "../src/server/app";
import { jsonOf, makeFreshDb, mcpTool, readableText, req, utc } from "./helpers";

const BEFORE_TURN = "2026-12-31T23:59:59Z";
const AFTER_TURN = "2027-01-01T00:00:00Z";
const ms = (iso: string) => Date.parse(iso);
const DEFAULT_NOTE = "A date named here has passed, and we hold no later word on it.";
/** A time named with no year, which reads as another year once one turns. */
const YEARLESS =
  /\b(next year|this year|(end of|later in|within|during|early in) the year|coming (days|weeks|months))\b/i;
/** Words that put the end of 2026 ahead of the reader. */
const AHEAD = /\bdue\b|\bexpects?\b|\bwill\b|\bunder way\b|\byet\b/;

const hub = SITES.airline.canonicalHost;
const qrHost = "qatarstarlinktracker.com";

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
      "777, A350 and 787-8 fleets done; 787-9 installs under way (on track to finish by the end of 2026, Qatar said in August 2026). The A380, A330, narrowbodies and freighters are not in the announced programme."
    );
    const after = qatarPhaseNote(full, ms(AFTER_TURN));
    expect(after).toBe(
      "777, A350 and 787-8 fleets done; 787-9 installs were on track to finish by the end of 2026, Qatar said in August 2026, and we hold no later word from Qatar that they are finished. The A380, A330, narrowbodies and freighters are not in the announced programme."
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
        `A 787-9 may or may not yet: its installs were ${QATAR_787_GOAL_SAID}. The A380`,
        QATAR_787_NO_LATER_WORD,
      ],
      [
        AFTER_TURN,
        `A 787-9 may or may not: its installs were ${QATAR_787_GOAL_SAID}, and ${QATAR_787_NO_LATER_WORD}. The A380`,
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
      expect(qatarPhaseNote(finished, ms(iso)), iso).not.toContain("2026");
    }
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
        ("caution" in rule ? rule.caution : "") ?? "",
        rule.validThroughReason,
      ];
      for (const w of words) if (YEARLESS.test(w)) yearless.push(`${cfg.iata}: ${w}`);
    }
    expect(yearless, "write the year into these words").toEqual([]);
  });
});
