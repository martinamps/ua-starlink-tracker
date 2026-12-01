/**
 * Three letters typed into a From/To box (United's home page search, and the
 * planner on every site that has one) are the airport with that code when the
 * code is on record: a hand table or the register places it. The browser's
 * names table holds only the hand-placed codes, so read as text AZO
 * (Kalamazoo) found the Azores, YAK (Yakutat) Yakima and BUS (Batumi) Houston
 * Bush, and the search ran for the wrong airport.
 *
 * The picker is the browser's: its matching (searchAirports, resolveAirport)
 * runs here with the codes its bundle carries. The page and the plan address
 * are read through the app over the snapshot, and assert shapes only.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { clientScriptResponse, clientScriptSrc } from "../src/client/bundle";
import { createApp } from "../src/server/app";
import { codesOnRecordBeyondNames, isAirportOnRecord } from "../src/utils/airport-on-record";
import { resolveAirport, searchAirports } from "../src/utils/airport-search";
import { bodyOf, elementAttrs, jsonOf, openSnapshot, readableText } from "./helpers";

const ON_RECORD = codesOnRecordBeyondNames();
/** What the picker's bundle is built with: the same codes, as a set. */
const picker = new Set(ON_RECORD);
const pickerKnows = (code: string) => picker.has(code);

// Thousands of searches and hundreds of pages a test: seconds on a slow machine.
const SLOW = 60_000;

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const EVERY_THREE = [...LETTERS].flatMap((a) =>
  [...LETTERS].flatMap((b) => [...LETTERS].map((c) => `${a}${b}${c}`))
);

/** The codes whose letters, read as text, settled on another airport or a choice. */
const ONCE_ANOTHER = ON_RECORD.filter((code) => {
  const asText = resolveAirport(code);
  return asText.kind !== "code" || asText.code !== code;
});

const PLANNER_HOSTS = Object.values(SITES)
  .filter((s) => s.features.routePlannerPage && s.scope !== "ALL")
  .map((s) => s.canonicalHost);

describe("a typed code on record is that airport", () => {
  test(
    "the codes are many, and some once found another airport",
    () => {
      expect(ON_RECORD.length).toBeGreaterThan(1000);
      expect(ONCE_ANOTHER.length).toBeGreaterThan(0);
      for (const code of ["AZO", "YAK", "BUS"]) expect(ONCE_ANOTHER).toContain(code);
    },
    SLOW
  );

  test(
    "every one resolves to itself, however it is typed, with no other airport's name",
    () => {
      for (const code of ON_RECORD) {
        for (const typed of [code, code.toLowerCase(), ` ${code} `]) {
          expect(resolveAirport(typed, [], pickerKnows), typed).toEqual({
            kind: "code",
            code,
            name: null,
          });
        }
      }
    },
    SLOW
  );

  test(
    "every one leads the list, and the names that start with its letters follow",
    () => {
      for (const code of ON_RECORD) {
        const withCode = searchAirports(code, 600, [], pickerKnows);
        const asText = searchAirports(code, 600);
        expect(withCode.matches[0], code).toEqual({ code, name: "" });
        expect(withCode.matches.slice(1), code).toEqual(asText.matches);
        expect(withCode.total, code).toBe(asText.total + 1);
      }
    },
    SLOW
  );

  test(
    "typing on searches names, as before",
    () => {
      for (const code of ONCE_ANOTHER) {
        for (const typed of [`${code}x`, `${code} `.repeat(2), `${code.toLowerCase()}a`]) {
          expect(resolveAirport(typed, [], pickerKnows), typed).toEqual(resolveAirport(typed));
        }
      }
    },
    SLOW
  );

  test(
    "three letters that are no code on record, and every table code, read as before",
    () => {
      let unchanged = 0;
      for (const text of EVERY_THREE) {
        if (picker.has(text)) continue;
        expect(resolveAirport(text, [], pickerKnows), text).toEqual(resolveAirport(text));
        unchanged++;
      }
      expect(unchanged).toBe(EVERY_THREE.length - ON_RECORD.length);
    },
    SLOW
  );

  test(
    "the server's rule and the picker's codes are one set",
    () => {
      for (const text of EVERY_THREE) {
        if (picker.has(text)) expect(isAirportOnRecord(text), text).toBe(true);
        else if (isAirportOnRecord(text)) {
          // On record and not the picker's: a code the names table holds, read as its own.
          expect(resolveAirport(text), text).toMatchObject({ kind: "code" });
        }
      }
    },
    SLOW
  );

  test(
    "the picker's bundle carries those codes, and the picker reads them",
    async () => {
      const src = clientScriptSrc("airport-picker");
      expect(src).toBeTruthy();
      const code = await (clientScriptResponse(src as string) as Response).text();
      expect(code).toContain(ON_RECORD.join(" "));
      expect(code).not.toContain("AIRPORT_CODES_ON_RECORD");
    },
    SLOW
  );
});

describe("the planner page and the plan address, for each such code", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });
  // Loopback is exempt from the per-caller limit: this reads hundreds of plans.
  const local = { headers: { "x-forwarded-for": "127.0.0.1" } };
  // Any placed airport that is not the code itself: the sentence is about the code.
  const other = (code: string) => (code === "DEN" ? "ORD" : "DEN");

  test(
    "the box keeps the code, with no other airport's name under it",
    async () => {
      for (const host of PLANNER_HOSTS) {
        for (const code of ONCE_ANOTHER) {
          const path = `/route-planner?origin=${code}&destination=${other(code)}`;
          const { status, text } = await bodyOf(app, path, host, local);
          expect(status, `${host} ${path}`).toBe(200);
          expect(elementAttrs(text, "origin").value, path).toBe(code);
          const hint = text.match(/id="origin-hint"[^>]*>([^<]*)</)?.[1] ?? "";
          expect(hint, `${host} ${path}`).toBe("");
        }
      }
    },
    SLOW
  );

  test(
    "an airport on record is never called one with no record",
    async () => {
      for (const host of PLANNER_HOSTS) {
        for (const code of ONCE_ANOTHER) {
          for (const pair of [
            `origin=${code}&destination=${other(code)}`,
            `origin=${other(code)}&destination=${code}`,
          ]) {
            const json = (await jsonOf(app, `/api/plan-route?${pair}`, host, local)) as {
              message?: string;
            };
            const message = json.message ?? "";
            expect(message, `${host} ${pair}`).not.toContain("No airport on record");
            // The page says what the address says.
            if (message) {
              const { text } = await bodyOf(app, `/route-planner?${pair}`, host, local);
              expect(readableText(text), `${host} ${pair}`).toContain(message);
            }
          }
        }
      }
    },
    SLOW
  );
});
