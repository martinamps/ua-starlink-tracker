/**
 * A counted, unsettled listing's note on /fleet/{tail} agrees with the checks
 * the same page lists: a plane with one Starlink read is never told "our own
 * check has not confirmed it". Seeded on a fresh database.
 */

import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES } from "../src/airlines/registry";
import { buildTailPage } from "../src/api/tail-page";
import { logVerification } from "../src/database/database";
import { createReaderFactory } from "../src/database/reader";
import { addFleet, addPlane, makeFreshDb } from "./helpers";

const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

let db: Database;

function addCheck(tail: string, provider: string, daysAgo: number) {
  logVerification(db, {
    tail_number: tail,
    source: "united",
    checked_at: now - daysAgo * DAY,
    has_starlink: provider === "Starlink",
    wifi_provider: provider,
    aircraft_type: "Airbus A321neo",
    flight_number: "UA100",
    error: null,
    tail_confirmed: 1,
    airline: "UA",
  });
}

const model = (tail: string) => {
  const m = buildTailPage(AIRLINES.UA, createReaderFactory(db)("UA"), tail);
  if (!m) throw new Error(`no page for ${tail}`);
  return m;
};

beforeAll(() => {
  db = makeFreshDb();
  // Listed by the sheet, one Starlink read, not settled.
  addPlane(db, "N1ONE", null, { aircraft: "Airbus A321neo" });
  addFleet(db, "N1ONE", "unknown", { verifiedWifi: null, verifiedAt: null });
  addCheck("N1ONE", "Starlink", 1);
  // Listed, two Starlink reads, not settled.
  addPlane(db, "N2TWO", null);
  addFleet(db, "N2TWO", "unknown", { verifiedWifi: null, verifiedAt: null });
  addCheck("N2TWO", "Starlink", 2);
  addCheck("N2TWO", "Starlink", 1);
  // Listed, never checked.
  addPlane(db, "N3NIL", null);
  addFleet(db, "N3NIL", "unknown", { verifiedWifi: null, verifiedAt: null });
});

describe("a counted listing our checks have not settled", () => {
  test("one Starlink read is said as one, never as unconfirmed", () => {
    const m = model("N1ONE");
    expect(m.kind).toBe("listed");
    expect(m.evidence.find((f) => f.label === "Checks on record")?.value).toStartWith(
      "1 of 1 read Starlink"
    );
    expect(m.note).toBe(
      "The community fleet sheet has listed this aircraft with Starlink since January 1, 2026. One check of ours on united.com read Starlink on it. Our checks of united.com have not settled on Starlink for this aircraft yet. It is in our count."
    );
    expect(m.note).not.toContain("has not confirmed");
  });

  test("several reads are counted", () => {
    expect(model("N2TWO").note).toContain(" 2 checks of ours on united.com read Starlink on it.");
  });

  test("a plane with no check keeps the plain wording", () => {
    expect(model("N3NIL").note).toBe(
      "The community fleet sheet has listed this aircraft with Starlink since January 1, 2026. We haven't verified it on united.com yet. It is in our count."
    );
  });
});
