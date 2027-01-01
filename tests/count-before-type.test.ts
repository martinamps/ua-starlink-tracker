/**
 * A count never stands right before a type that begins with a digit: "24 737
 * MAX 9s" reads as 24,737. Read off the pages that word such counts, for a
 * fleet in the live site's shape: United's full list, and Alaska's with its
 * chart. Qatar's flight answers ("48 of Qatar's 57 777-300ERs") are pinned by
 * the contract goldens and stay as they are.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { afterCount } from "../src/airlines/aircraft-families";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { utcDay } from "../src/database/chart-bounds";
import { refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { seedFullFleet } from "./fixtures/full-fleet";
import { bodyOf, makeFreshDb, mcpTool, readableText } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

/** Type, its name on the chart (null: left out of it), listed, connected. */
const ALASKA: Array<[type: string, chart: string | null, listed: number, connected: number]> = [
  ["Embraer E175LR", "Embraer 175", 93, 93],
  ["Boeing 737 MAX 8", "Boeing 737-8 MAX", 20, 12],
  ["Boeing 737 MAX 9", "Boeing 737-9 MAX", 80, 24],
  ["Boeing 737-800", "Boeing 737-800", 59, 0],
  ["Boeing 737-900ER", "Boeing 737-900 ER", 79, 0],
  ["Boeing 737-700", null, 11, 0],
  ["Boeing 787-9 Dreamliner", "Boeing 787 Dreamliner", 6, 0],
];

const NUMBER_THEN_TYPE = /(?<![\d.,:/A-Z-])\d{1,3}(?:,\d{3})* 7\d7(?!\d)/g;
/** What a reader meets: scripts and styles out, a block's end a full stop. */
const read = (html: string) =>
  readableText(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/g, " ")
      .replace(/<\/(?:p|div|li|t[dhr]|h\d|dt|dd|section|option|button)>/g, " | ")
      .replace(/<!-- -->|<[^>]+>/g, "")
  ).replace(/\s+/g, " ");
const faults = (text: string) =>
  [...text.matchAll(NUMBER_THEN_TYPE)].map((m) =>
    text.slice(Math.max(0, m.index - 40), m.index + 30)
  );

describe("a count before a type that begins with a digit", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    db = makeFreshDb();
    seedFullFleet(db);
    const now = Math.floor(Date.now() / 1000);
    const row = db.query(
      `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
       VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
    );
    let n = 100;
    for (const [type, , listed] of ALASKA) {
      const fleet = type.startsWith("Embraer") ? "horizon" : "mainline";
      for (let i = 0; i < listed; i++) row.run(`N${n++}AS`, type, now, now, fleet);
    }
    const updated = new Date(Date.now() - 20 * 86400_000);
    const month = updated.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
    const rows = ALASKA.flatMap(([, name, listed, connected]) =>
      name
        ? [
            `<tr><td>${name}</td><td>${connected || "-"}</td><td>${listed - connected || "Update complete"}</td></tr>`,
          ]
        : []
    );
    await runAlaskaTrackerSync(
      db,
      async () =>
        `<p>This chart was last updated on ${month} ${updated.getUTCDate()}, ${updated.getUTCFullYear()}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.join("")}</tbody></table>`
    );
    for (const airline of ["UA", "AS"]) refreshFleetMeta(db, airline);
    app = createApp(db);
  });
  afterAll(() => db.close());

  test("the maker's name goes between them, and only there", () => {
    expect(afterCount("737 MAX 9s")).toBe("Boeing 737 MAX 9s");
    expect(afterCount("787-9")).toBe("Boeing 787-9");
    for (const name of ["A321neos", "E175s", "CRJ550s"]) expect(afterCount(name)).toBe(name);
  });

  test("the reader sees the fault, and not a type after other words", () => {
    expect(faults("Alaska counts 24 737 MAX 9s that")).toHaveLength(1);
    expect(faults("4 of its 1,080 787s")).toHaveLength(1);
    expect(faults("24 Boeing 737 MAX 9s, 737-800: 0 of 59 737-less, A321 737")).toHaveLength(1);
    expect(faults("UA24 737, 2026-12-31 737, 12:20 737")).toEqual([]);
  });

  // Figures this file seeds are named; those typed in the airline facts change.
  test.each([
    [HUB, "/airlines/alaska", / 24 Boeing 737 MAX 9s that we/],
    [HUB, "/airlines/alaska", /leaves out the 11 Boeing 737-700s/],
    [HUB, "/airlines/alaska", /\d Boeing 737-9 MAX were connected/],
    [HUB, "/airlines", /Boeing 787s/],
    [HUB, "/llms.txt", /\d Boeing 7\d7s/],
    [AS, "/", / 24 Boeing 737 MAX 9s that we/],
    [AS, "/fleet", /24 of its 80 Boeing 737 MAX 9s/],
    [AS, "/fleet/737-max-9", /24 of 80 Alaska 737 MAX 9s/],
    [AS, "/fleet/737-max-9", /24 of 80 Boeing 737 MAX 9s/],
    [AS, "/timeline", /already counted [^|]*\d Boeing 737 MAX 8/],
    [AS, "/llms.txt", / 24 Boeing 737 MAX 9s that we/],
    [UA, "/fleet/737-max-9", /77 of 193 United 737 MAX 9s/],
    [UA, "/fleet/757", /None of the 61 United 757s/],
    [UA, "/fleet/crj-550", /of United's 106 CRJ550s/],
  ])("%s%s says %s, and no bare pair", async (host, path, said) => {
    const { status, text } = await bodyOf(app, path, host);
    expect(status).toBe(200);
    // The head's descriptions are read too: search results print them.
    const head = [...text.matchAll(/ content="([^"]*)"/g)].map((m) => m[1]).join("\n");
    const words = `${read(text)}\n${readableText(head)}`;
    expect(words).toMatch(said);
    expect(faults(words)).toEqual([]);
  });

  test("the assistants' flight and airline answers", async () => {
    const day = utcDay(Date.now() + 20 * 86400_000);
    for (const [host, tool, args] of [
      [HUB, "get_airline_starlink_status", { airline: "Alaska" }],
      [AS, "get_fleet_stats", {}],
      [AS, "check_flight", { flight_number: "AS200", date: day }],
    ] as const) {
      const { text } = await mcpTool(app, host, tool, args);
      expect(faults(text), tool).toEqual([]);
    }
  });

  test("no typed airline fact or label pairs them", () => {
    const typed = AIRLINE_FACTS.flatMap((e) => [
      e.summary,
      e.statusLabel,
      e.chartClause ?? "",
      ...e.facts.map((f) => f.fact),
    ]);
    expect(typed.flatMap(faults)).toEqual([]);
  });
});
