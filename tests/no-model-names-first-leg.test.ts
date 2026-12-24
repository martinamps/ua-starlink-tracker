/**
 * A community carrier's unequipped plane is answered by name (no_model,
 * assigned_unconfirmed). On a number that flies two legs in a day (CDG→NCE→CDG,
 * a plane change at NCE, neither plane equipped) that answer names the first
 * leg flown and its plane, the rule a firm no already keeps. The schedule
 * hands rows back by when each plane was last read, so it used to name
 * whichever leg was read last.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, COMMUNITY_SOURCE_UPDATED_META } from "../src/airlines/registry";
import { resolveFlightVerdict } from "../src/api/check-flight-core";
import { setAssignmentFetcher, setRouteFetcher } from "../src/api/flight-verdict";
import { renderCheckFlightVerdict } from "../src/api/mcp-server";
import { departureLocalDate } from "../src/database/assignment-log";
import { setMeta } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { DAY_SEC, unixNow } from "../src/database/sql/windows";
import { communityWireFields } from "../src/server/community-wire";
import { addFleet, addFlight, makeFreshDb } from "./helpers";

const AF = AIRLINES.AF;

const now = unixNow();
const tomorrow = Math.floor(now / DAY_SEC) * DAY_SEC + DAY_SEC;
const FIRST = tomorrow + 8 * 3600;
const SECOND = tomorrow + 13 * 3600;
const date = departureLocalDate("CDG", FIRST);
const seenAt = now - 3600;

const FIRST_TAIL = "F-GSQA";
const SECOND_TAIL = "F-GSQB";
const REREAD_TAIL = "F-GSQC";

describe("a community carrier's unequipped answer names the first leg flown", () => {
  let db: Database;
  const reader = () => createReaderFactory(db)("AF");
  const verdictOn = (leg?: { origin?: string; destination?: string }) =>
    resolveFlightVerdict(AF, reader(), "AF7710", date, {
      lookupTail: null,
      ...(leg ? { leg } : {}),
    });
  const tailOf = (v: Awaited<ReturnType<typeof verdictOn>>) => {
    if (v.kind !== "no_model" || v.answer.kind !== "assigned_unconfirmed") throw new Error(v.kind);
    return v.answer.tail;
  };

  beforeAll(() => {
    setAssignmentFetcher(async () => []);
    setRouteFetcher(async () => []);
    db = makeFreshDb();
    for (const tail of [FIRST_TAIL, SECOND_TAIL, REREAD_TAIL]) {
      addFleet(db, tail, null, { airline: "AF", aircraftType: "Boeing 777-228(ER)" });
    }
    setMeta(db, COMMUNITY_SOURCE_UPDATED_META, new Date(now * 1000).toISOString(), "AF");
    // The second leg's plane was read more recently, so the schedule hands it back first.
    addFlight(db, FIRST_TAIL, "AF7710", "CDG", FIRST, {
      airline: "AF",
      arrivalAirport: "NCE",
      lastUpdated: seenAt - 600,
    });
    addFlight(db, SECOND_TAIL, "AF7710", "NCE", SECOND, {
      airline: "AF",
      arrivalAirport: "CDG",
      lastUpdated: seenAt,
    });
  });
  afterAll(() => {
    setAssignmentFetcher(null);
    setRouteFetcher(null);
    db.close();
  });

  test("the verdict names the first leg's plane", async () => {
    expect(tailOf(await verdictOn())).toBe(FIRST_TAIL);
  });

  test("the wire fields and the assistant tool name it too", async () => {
    const v = await verdictOn();
    if (v.kind !== "no_model") throw new Error(v.kind);
    const wire = JSON.stringify(communityWireFields(v.answer));
    expect(wire).toContain(FIRST_TAIL);
    expect(wire).not.toContain(SECOND_TAIL);
    const text = (await renderCheckFlightVerdict(AF, reader(), v, date)).content[0].text;
    expect(text).toContain(FIRST_TAIL);
    expect(text).not.toContain(SECOND_TAIL);
  });

  test("a leg asked for still answers that leg", async () => {
    expect(tailOf(await verdictOn({ origin: "CDG" }))).toBe(FIRST_TAIL);
    expect(tailOf(await verdictOn({ origin: "NCE" }))).toBe(SECOND_TAIL);
  });

  test("inside the first leg the newest read still leads", async () => {
    addFlight(db, REREAD_TAIL, "AF7710", "CDG", FIRST, {
      airline: "AF",
      arrivalAirport: "NCE",
      lastUpdated: seenAt + 60,
    });
    expect(tailOf(await verdictOn())).toBe(REREAD_TAIL);
  });
});
