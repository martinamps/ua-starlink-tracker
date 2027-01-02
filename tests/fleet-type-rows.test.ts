/**
 * A type's row on /fleet, its card further down, the ItemList naming it and
 * the row on another type page's "Other aircraft" list give the number the
 * type's own page leads with. Alaska's 737 MAX 9 page said "24 of 80, per
 * Alaska" while /fleet's row said 0 of 80 (6 Dec 2026): the rows read the
 * tails named here, the page read Alaska's chart.
 */

import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { officialCountFor } from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { airlineRowsNote } from "../src/components/fleet/type-bars";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeSyntheticDb, openSnapshot, req } from "./helpers";

const ALASKA = SITES.alaska.canonicalHost;
const UNITED = SITES.united.canonicalHost;
const NOW = Math.floor(Date.now() / 1000);

const MAX9 = 30;
const MAX8 = 6;

/** Alaska's MAX 9s, none named with Starlink, and six MAX 8s, two named. */
function alaska(chart: { max9: number; asOf: string } | null): Database {
  const db = makeSyntheticDb();
  for (let i = 0; i < MAX9; i++) {
    addFleet(db, `N9${String(i).padStart(2, "0")}AK`, null, {
      airline: "AS",
      aircraftType: "Boeing 737 MAX 9",
    });
  }
  for (let i = 0; i < MAX8; i++) {
    const tail = `N8${String(i).padStart(2, "0")}AK`;
    const lit = i < 2;
    addFleet(db, tail, lit ? "confirmed" : null, {
      airline: "AS",
      aircraftType: "Boeing 737 MAX 8",
      verifiedWifi: lit ? "Starlink" : null,
    });
    if (lit) addPlane(db, tail, "Starlink", { airline: "AS", aircraft: "Boeing 737 MAX 8" });
  }
  if (chart) {
    const row = db.query(
      `INSERT INTO fleet_progress (airline, segment, type_code, total, starlink_complete, in_mod,
         verification_needed, sheet_updated, fetched_at)
       VALUES ('AS', 'mainline_nb', ?, ?, ?, 0, 0, ?, ?)`
    );
    row.run("39M", MAX9, chart.max9, chart.asOf, NOW - 3600);
    row.run("38M", MAX8, 2, chart.asOf, NOW - 3600);
  }
  return db;
}

const html = async (app: ReturnType<typeof createApp>, path: string, host: string) =>
  (await (await app.dispatch(req(path, host))).text())
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'");

/** Each type row's spoken figure: "737 MAX 9: 24 of 30 with Starlink (80%)". */
function rowFigures(page: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of page.matchAll(/aria-label="([^":]+): (\d+ of \d+) with Starlink/g)) {
    if (!out.has(m[1])) out.set(m[1], m[2]);
  }
  return out;
}

function itemList(page: string): string[] {
  for (const m of page.matchAll(
    /<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g
  )) {
    const block = JSON.parse(m[1]);
    if (block["@type"] === "ItemList") {
      return block.itemListElement.map((i: { name: string }) => i.name);
    }
  }
  return [];
}

describe("a type row gives its page's count", () => {
  test("Alaska's chart counts MAX 9s we can't name: the row, card and ItemList say so", async () => {
    const db = alaska({ max9: 24, asOf: "2026-12-01" });
    const app = createApp(db);
    const page = await html(app, "/fleet/737-max-9", ALASKA);
    expect(page).toContain("24 of 30");
    expect(page).toMatch(/per Alaska/);

    const fleet = await html(app, "/fleet", ALASKA);
    expect(rowFigures(fleet).get("737 MAX 9")).toBe("24 of 30");
    // The row and the card both say whose count it is.
    expect(fleet).toMatch(
      /737 MAX 9: 24 of 30 with Starlink \(80%\)\. Alaska's own count, Dec 1, 2026/
    );
    // The bars' figure and the card's.
    expect(fleet.match(/24\/30/g)?.length).toBeGreaterThanOrEqual(2);
    expect(fleet).toContain(
      "The 737 MAX 9 row gives Alaska's own count (Dec 1, 2026), as its type page does."
    );
    expect(itemList(fleet)).toContain("737 MAX 9: 24 of 30 with Starlink, per Alaska");
    // A row counted tail by tail keeps its count and says nothing more.
    expect(rowFigures(fleet).get("737 MAX 8")).toBe("2 of 6");

    const sibling = await html(app, "/fleet/737-max-8", ALASKA);
    expect(rowFigures(sibling).get("737 MAX 9")).toBe("24 of 30");
    db.close();
  });

  test("with no stored chart the hand-copied figure leads both, dated as the page dates it", async () => {
    const db = alaska(null);
    const app = createApp(db);
    const page = await html(app, "/fleet/737-max-9", ALASKA);
    const fleet = await html(app, "/fleet", ALASKA);
    const row = rowFigures(fleet).get("737 MAX 9");
    // Alaska's 24 of its 80, not of the 30 this list holds.
    const typed = officialCountFor("AS", "737-max-9");
    expect(row).toBe(`${typed?.count} of ${typed?.total}`);
    expect(page).toContain(row as string);
    expect(fleet).toContain(`737 MAX 9: ${row} with Starlink`);
    expect(fleet).toMatch(/737 MAX 9: [^"]*\. Alaska's own count, Dec 1, 2026/);
    db.close();
  });

  test("United's rows are its tails, as before: no row names an airline's count", async () => {
    const db = openSnapshot();
    const fleet = await html(createApp(db), "/fleet", UNITED);
    expect(fleet).not.toMatch(/own count, [A-Z][a-z]{2} \d/);
    expect(itemList(fleet).some((n) => n.includes(", per "))).toBe(false);
    db.close();
  });
});

describe("airlineRowsNote", () => {
  const per = { count: 24, total: 80, owner: "Alaska", asOf: "2026-12-01", rosterShort: false };
  test("one row, then two", () => {
    expect(airlineRowsNote([])).toBeNull();
    expect(airlineRowsNote([{ label: "737 MAX 9", per }])).toBe(
      "The 737 MAX 9 row gives Alaska's own count (Dec 1, 2026), as its type page does. Alaska doesn't say which aircraft, so the squares further down light only those we name by tail."
    );
    expect(
      airlineRowsNote([
        { label: "737 MAX 9", per },
        { label: "737-800", per },
      ])
    ).toBe(
      "The 737 MAX 9 and 737-800 rows give Alaska's own counts (Dec 1, 2026), as their type pages do. Alaska doesn't say which aircraft, so the squares further down light only those we name by tail."
    );
    // The pages are named only where every row has one to agree with.
    expect(
      airlineRowsNote([
        { label: "737 MAX 9", per },
        { label: "737-700", per, noPage: true },
      ])
    ).toBe(
      "The 737 MAX 9 and 737-700 rows give Alaska's own counts (Dec 1, 2026). Alaska doesn't say which aircraft, so the squares further down light only those we name by tail."
    );
  });
});
