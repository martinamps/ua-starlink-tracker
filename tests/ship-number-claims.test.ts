/**
 * One ship number on two tails. The community sheet had 7496 on N17496 and on
 * N37498 on 23 Dec 2026, so a united.com page for #7496 could be read as the
 * wrong plane, and N37498's page showed another plane's number.
 */
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { getShipToTailMap } from "../src/database/database";
import { settleShipNumbers, syncShipNumbers } from "../src/scripts/sync-ship-numbers";
import { addFleet, makeSyntheticDb } from "./helpers";

let quiet: Array<{ mockRestore(): void }> = [];
beforeEach(() => {
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const q of quiet) q.mockRestore();
});

const fleet = (...tails: string[]) => {
  const db = makeSyntheticDb();
  for (const t of tails) addFleet(db, t, "negative", { aircraftType: "Boeing 737 MAX 9" });
  return db;
};
const sheet = (rows: Array<[string, string]>) =>
  ["Model,Reg #,AC #", ...rows.map(([tail, ship]) => `737-9,${tail},${ship}`)].join("\n");
const numbers = (db: Database) =>
  Object.fromEntries(
    (
      db.query("SELECT tail_number, ship_number FROM united_fleet ORDER BY tail_number").all() as {
        tail_number: string;
        ship_number: string | null;
      }[]
    ).map((r) => [r.tail_number, r.ship_number])
  );
const BOTH: Array<[string, string]> = [
  ["N17496", "7496"],
  ["N37498", "7496"],
];

test("the number stays with the tail it fits, whichever row comes last", async () => {
  for (const rows of [BOTH, [...BOTH].reverse()]) {
    const db = fleet("N17496", "N37498");
    const read = { db, fetchSheet: async () => sheet(rows) };
    await syncShipNumbers(read);
    expect(numbers(db)).toEqual({ N17496: "7496", N37498: null });
    expect(getShipToTailMap(db).get("7496")).toBe("N17496");
    // Said the same way again, the sheet changes nothing.
    expect((await syncShipNumbers(read)).status).toBe("noop");
    db.close();
  }
});

test("a number both tails already hold is settled even when one's tab fails to load", async () => {
  const db = fleet("N17496", "N37498");
  db.query("UPDATE united_fleet SET ship_number = '7496'").run();
  let call = 0;
  await syncShipNumbers({
    db,
    fetchSheet: async () => {
      if (call++ > 0) throw new Error("HTTP 503");
      return sheet([["N37498", "7496"]]);
    },
  });
  expect(numbers(db)).toEqual({ N17496: "7496", N37498: null });
  db.close();
});

test("a tail the sheet has dropped gives its number up to the tail that has it now", async () => {
  // The dropped tail's digits fit, the listed one's don't: the sheet decides.
  const db = fleet("N38720", "N420UA", "N38721");
  db.query("UPDATE united_fleet SET ship_number = '4720' WHERE tail_number = 'N38720'").run();
  db.query("UPDATE united_fleet SET ship_number = '4721' WHERE tail_number = 'N38721'").run();
  await syncShipNumbers({ db, fetchSheet: async () => sheet([["N420UA", "4720"]]) });
  expect(numbers(db)).toEqual({ N38720: null, N38721: "4721", N420UA: "4720" });
  db.close();
});

test("once the sheet gives the tail its own number, it is shown", async () => {
  const db = fleet("N17496", "N37498");
  await syncShipNumbers({ db, fetchSheet: async () => sheet(BOTH) });
  await syncShipNumbers({
    db,
    fetchSheet: async () =>
      sheet([
        ["N17496", "7496"],
        ["N37498", "7498"],
      ]),
  });
  expect(numbers(db)).toEqual({ N17496: "7496", N37498: "7498" });
  db.close();
});

test("a number that fits neither claimant is held by neither; a lone one needs no fit", () => {
  const settled = settleShipNumbers(
    new Map([
      ["N801UA", "4001"],
      ["N802UA", "4001"],
      ["N420UA", "4720"],
    ])
  );
  expect(Object.fromEntries(settled)).toEqual({ N801UA: null, N802UA: null, N420UA: "4720" });
});

test("a ship number is digits: a footnote mark is dropped, other text is not stored", async () => {
  const db = fleet("N17496", "N37498", "N38479");
  db.query("UPDATE united_fleet SET ship_number = 'TBD' WHERE tail_number = 'N37498'").run();
  await syncShipNumbers({
    db,
    fetchSheet: async () =>
      sheet([
        ["N17496", "7496"],
        ["N37498", "see note"],
        ["N38479", "3479*"],
      ]),
  });
  expect(numbers(db)).toEqual({ N17496: "7496", N37498: null, N38479: "3479" });
  db.close();
});
