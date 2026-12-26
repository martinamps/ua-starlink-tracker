/**
 * What United's methodology page says of a reported aircraft, held to the
 * one definition of "equipped" and to the pages that render each case.
 *
 * The page once said every reported aircraft "counts toward the total". It
 * does only where our checks hold nothing against it. Each case on the page
 * is seeded here as the rows the importer writes, and the count, the tail
 * page and the newly-equipped page have to agree with the sentence the page
 * prints for it.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ReportedCase,
  UA_REPORTED_CASES,
  reportedCaseSentence,
  reportedCasesReadme,
} from "../src/components/methodology-page";
import { countStarlinkPlanes } from "../src/database/database";
import { isEquipped, tailEvidence } from "../src/database/sql/equipped";
import { createApp } from "../src/server/app";
import {
  addFleet,
  addPlane,
  makeSyntheticDb,
  openSnapshot,
  readableText,
  req,
  stampShopExit,
} from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const TAIL = "N777ZZ";
const VERIFIED_TAIL = "N12345";

const text = async (db: Database, path: string) => {
  const res = await createApp(db).dispatch(req(path, UA_HOST));
  expect(res.status).toBe(200);
  return readableText(await res.text()).replace(/<!--.*?-->/g, "");
};

/** The case as stored rows: a sheet listing no check of ours has settled, the
 * roster's status, and the sheet's hangar note where the case has one. */
function seed(c: ReportedCase): Database {
  const db = makeSyntheticDb();
  // One verified aircraft beside it, so the site has a count to show.
  addPlane(db, VERIFIED_TAIL, "Starlink");
  addFleet(db, VERIFIED_TAIL, "confirmed", { verifiedWifi: "Starlink" });
  addPlane(db, TAIL, c.evidence.listed?.verified_wifi ?? null);
  if (c.evidence.fleet) addFleet(db, TAIL, c.evidence.fleet.starlink_status, { verifiedAt: null });
  if (c.evidence.shopExit) {
    // A ferry out of Melbourne the day before, on a 737 MAX 9 listed the same hour.
    const at = Math.floor(Date.now() / 1000) - 86400;
    db.query(
      "UPDATE united_fleet SET aircraft_type = 'Boeing 737 MAX 9' WHERE tail_number = ?"
    ).run(TAIL);
    stampShopExit(db, TAIL, { at, station: "MLB", family: "B737-MAX9", listedAt: at - 3600 });
  }
  // Held by the listing rule itself, or by the sheet's hangar note: with that
  // note the plane's page says where it is, and so does every row naming it.
  if (c.hold) {
    db.query("UPDATE starlink_planes SET listing_hold = ? WHERE TailNumber = ?").run(c.hold, TAIL);
  } else if (c.evidence.inMod) {
    db.query(
      `INSERT INTO sheet_mod_notes (airline, tail_number, station, started, unsure, holds_until, read_at)
       VALUES ('UA', ?, 'TPA', date('now', '-2 days'), 0, date('now', '+7 days'), unixepoch())`
    ).run(TAIL);
  }
  return db;
}

describe("a reported United aircraft, case by case", () => {
  test("the page's cases include one that counts and one that does not", () => {
    const counted = UA_REPORTED_CASES.map((c) => isEquipped(tailEvidence(c.evidence)));
    expect(counted).toContain(true);
    expect(counted).toContain(false);
  });

  test.each(UA_REPORTED_CASES.map((c) => [c.when, c] as const))(
    "%s: the count and the tail page agree with the page's sentence",
    async (_when, c) => {
      const db = seed(c);
      const counts = isEquipped(tailEvidence(c.evidence));
      const sentence = reportedCaseSentence(c);
      expect(countStarlinkPlanes(db, "UA")).toBe(counts ? 2 : 1);

      const tailPage = await text(db, `/fleet/${TAIL}`);
      if (counts) {
        expect(sentence).toContain('it is in our count, shown as "Probably"');
        expect(tailPage).toContain(`${TAIL} probably has Starlink.`);
        expect(tailPage).toContain("It is in our count.");
      } else {
        expect(sentence).toContain("it is not in our count until");
        expect(tailPage).not.toContain("It is in our count.");
        expect(tailPage).toMatch(/not in our count/i);
        if (c.shown.includes("Not confirmed")) {
          expect(await text(db, "/newly-equipped")).toMatch(
            new RegExp(`${TAIL}[\\s\\S]{0,600}Not confirmed: `)
          );
        } else {
          expect(tailPage).toContain("being fitted with Starlink");
        }
      }
    }
  );

  test("the methodology page prints each case's sentence, and the road that needs no listing", async () => {
    const page = await text(openSnapshot(), "/methodology");
    for (const c of UA_REPORTED_CASES) expect(page).toContain(reportedCaseSentence(c));
    expect(page).toContain("verified and counted before the spreadsheet lists it");
    expect(page).not.toContain("It counts toward the total and waits for our own check");
  });

  test("the README gives the same cases, built from the cases and the rule", () => {
    const readme = readFileSync(join(import.meta.dir, "..", "README.md"), "utf8");
    // Not fixed strings: the expected text is made from the page's own cases
    // and isEquipped, so a change to either leaves the README failing here.
    expect(readme).toContain(reportedCasesReadme());
    expect(readme).toContain("verified and counted before the sheet lists it");
  });
});
