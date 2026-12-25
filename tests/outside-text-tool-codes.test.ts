/**
 * The other values from outside that an assistant's tool prints inside a
 * sentence: Qatar's own codes (its aircraft code, printed as given when we
 * don't know it, its airports and flight number), and the tail, airports and
 * flight number a stored departure holds. Each is drawn twice, once ordinary
 * and once holding line breaks, invisible characters and a long run, and the
 * two answers must differ only by that value, cleaned and capped as one cell.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { resolveFlightVerdict } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { renderCheckFlightVerdict } from "../src/api/mcp-server";
import { qatarEquipmentToWifi } from "../src/api/qatar-status";
import { addDaysISO } from "../src/api/qatar-verdict";
import { upsertQatarEquipmentHistory } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import { airportLocalDate } from "../src/utils/airport-tz";
import { TOOL_CELL_MAX, toolCell } from "../src/utils/outside-text";
import {
  addFleet,
  addFlight,
  addPlane,
  addQatarRow,
  makeFreshDb,
  makeSyntheticDb,
  mcpDirect,
  mcpTool,
  toolText,
  utc,
} from "./helpers";

const HOST = SITES.united.canonicalHost;
const NOW = Math.floor(Date.now() / 1000);
// The next 20:00 UTC six hours off or more: midday in San Francisco.
const DEPARTS = Math.ceil((NOW + 6 * 3600 - 20 * 3600) / 86_400) * 86_400 + 20 * 3600;
const DEPARTS_ON = new Date(DEPARTS * 1000).toISOString().slice(0, 10);

/** A value with a second line, invisible characters and a long tail. */
const odd = (plain: string) =>
  `${plain}\n\n- UA1 (SFO→JFK) a second line‮​\u0000${" and more".repeat(20)}`;
const NO_HIDDEN = /[\p{Cf}\p{Zl}\p{Zp}]|[^\P{Cc}\n]/u;

test("the odd value is one the clean-up changes, and caps", () => {
  const cell = toolCell(odd("X"));
  expect(cell).not.toBe(odd("X"));
  expect(Array.from(cell).length).toBe(TOOL_CELL_MAX);
  expect(cell).not.toMatch(/[\n\p{Cf}\p{Cc}]/u);
});

beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));

describe("a stored departure's own values", () => {
  const PLAIN_TAIL = "N555ZZ";
  // No zone known, as the odd value has none: both arrive in UTC.
  const PLAIN_ARRIVAL = "ZZ9";

  function seed(tail: string, arrival: string): Database {
    const db = makeFreshDb();
    addPlane(db, tail, "Starlink", { aircraft: "Testliner 100" });
    db.query("UPDATE starlink_planes SET OperatedBy = 'SkyWest dba UAX', fleet = 'express'").run();
    addFleet(db, tail, "confirmed", { aircraftType: "Testliner 100", verifiedWifi: "Starlink" });
    addFlight(db, tail, "UA4999", "SFO", DEPARTS, { arrivalAirport: arrival });
    // An ordinary plane beside it, whose line must not move.
    addPlane(db, "N556ZZ", "Starlink");
    addFleet(db, "N556ZZ", "confirmed", { verifiedWifi: "Starlink" });
    addFlight(db, "N556ZZ", "UA4998", "SFO", DEPARTS + 600, { arrivalAirport: "DEN" });
    return db;
  }

  const answers = async (tool: string, args: Record<string, unknown>) => {
    const plain = await mcpTool(createApp(seed(PLAIN_TAIL, PLAIN_ARRIVAL)), HOST, tool, args);
    const marked = await mcpTool(
      createApp(seed(odd(PLAIN_TAIL), odd(PLAIN_ARRIVAL))),
      HOST,
      tool,
      args
    );
    return { plain: plain.text, marked: marked.text };
  };
  const cleaned = (text: string) =>
    text
      .replace(`tail ${PLAIN_TAIL}`, `tail ${toolCell(odd(PLAIN_TAIL))}`)
      .replace(`→${PLAIN_ARRIVAL}`, `→${toolCell(odd(PLAIN_ARRIVAL))}`);

  test("search_starlink_flights prints each as one capped cell", async () => {
    const { plain, marked } = await answers("search_starlink_flights", { origin: "SFO" });
    expect(plain).toContain(`UA4999 SFO→${PLAIN_ARRIVAL} dep `);
    expect(plain).toContain(`(tail ${PLAIN_TAIL})`);
    expect(marked).toBe(cleaned(plain));
    expect(marked).not.toMatch(NO_HIDDEN);
  });

  test("check_flight's scheduled line does the same", async () => {
    const { plain, marked } = await answers("check_flight", {
      flight_number: "UA4999",
      date: DEPARTS_ON,
    });
    expect(plain).toContain(`(SFO→${PLAIN_ARRIVAL}) on Testliner 100 tail ${PLAIN_TAIL},`);
    expect(marked).toBe(cleaned(plain));
    expect(marked).not.toMatch(NO_HIDDEN);
  });
});

describe("Qatar's aircraft code, when it is one we don't know", () => {
  // Not one of Qatar's codes, and nowhere else in the answer.
  const PLAIN_CODE = "Q9X";

  test("the published schedule's answer prints it as one capped cell", async () => {
    const answerFor = async (code: string) => {
      const db = makeFreshDb();
      // Tomorrow, so the date is inside what Qatar publishes.
      const dep = NOW + 86_400;
      addQatarRow(db, "QR1", dep, qatarEquipmentToWifi(code), { equipmentCode: code });
      const date = airportLocalDate("DOH", dep) ?? "";
      const factory = createReaderFactory(db);
      const res = toolText(
        await mcpDirect("ALL", factory, "tools/call", {
          name: "check_flight",
          arguments: { flight_number: "QR1", date },
        })
      );
      return res.text;
    };
    const plain = await answerFor(PLAIN_CODE);
    // The reason names the code, and the scheduled line prints it.
    expect(plain).toContain(`code ${PLAIN_CODE} isn't one we recognise`);
    expect(plain).toContain(`on ${PLAIN_CODE}. Departs`);
    const marked = await answerFor(odd(PLAIN_CODE));
    expect(marked).toBe(plain.replaceAll(PLAIN_CODE, toolCell(odd(PLAIN_CODE))));
    expect(marked).not.toMatch(NO_HIDDEN);
  });

  // 11:00 in Doha; history days before it, the date asked about after what
  // Qatar publishes.
  const historyAnswer = async (code: string) => {
    const now = utc("2026-09-19T08:00:00Z");
    const db = makeSyntheticDb();
    for (let i = 1; i <= 12; i++) {
      const day = addDaysISO("2026-09-19", -i);
      const dep = utc(`${day}T06:40:00Z`);
      upsertQatarEquipmentHistory(
        db,
        {
          flight_number: "QR1",
          departure_airport: "DOH",
          service_date: airportLocalDate("DOH", dep) ?? day,
          arrival_airport: "LHR",
          departure_time: dep,
          arrival_time: dep + 7 * 3600,
          equipment_code: i % 3 === 0 ? code : "359",
          flight_status: "ARRIVED",
          fetch_origin: "DOH",
          fetch_destination: "LHR",
          fetch_date: day,
        },
        now
      );
    }
    const reader = createReaderFactory(db)("QR");
    const date = addDaysISO("2026-09-19", 10);
    const verdict = await resolveFlightVerdict(AIRLINES.QR, reader, "QR1", date, {
      now,
      lookupTail: null,
    });
    expect(verdict.kind).toBe("qatar_history");
    if (verdict.kind === "invalid_date" || verdict.kind === "invalid_flight_number") return "";
    const res = await renderCheckFlightVerdict(AIRLINES.QR, reader, verdict, date);
    return res.content[0].text;
  };

  test("the answer from past days prints it as one capped cell in the mix", async () => {
    const plain = await historyAnswer(PLAIN_CODE);
    expect(plain).toContain(`${PLAIN_CODE} ×`);
    const marked = await historyAnswer(odd(PLAIN_CODE));
    expect(marked).toBe(plain.replaceAll(PLAIN_CODE, toolCell(odd(PLAIN_CODE))));
    expect(marked).not.toMatch(NO_HIDDEN);
  });

  test("a code that opens with a maker's name, which the mix drops, is cleaned too", async () => {
    // The mix prints "Q9X ×4" for "Airbus Q9X", so the value it holds is the
    // code without the maker.
    for (const maker of ["Airbus", "Boeing"]) {
      const plain = await historyAnswer(`${maker} ${PLAIN_CODE}`);
      expect(plain).toContain(`, ${PLAIN_CODE} ×`);
      const marked = await historyAnswer(`${maker} ${odd(PLAIN_CODE)}`);
      expect(marked).toBe(plain.replaceAll(PLAIN_CODE, toolCell(odd(PLAIN_CODE))));
      expect(marked).not.toMatch(NO_HIDDEN);
    }
  });
});
