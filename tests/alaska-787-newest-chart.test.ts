// Alaska's 787 page leads with the newest stored chart. The notes under the
// passed 787 goals once typed the chart of December 1, 2026 ("listed no Boeing
// 787 as connected"), which the next refresh would have left standing under
// "1 of 6". The page takes every count of the 787 from one chart, whatever
// that chart holds.

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { factsForCode } from "../src/airlines/rollout-facts";
import { refreshFleetMeta } from "../src/database/database";
import { runAlaskaTrackerSync } from "../src/scripts/alaska-tracker";
import { createApp } from "../src/server/app";
import { bodyOf, makeSyntheticDb, readableText } from "./helpers";

const AS_HOST = SITES.alaska.canonicalHost;
const NOW = "2027-01-05T12:00:00Z";
const DECEMBER = /\bDec(?:ember|\.)? 1, 2026\b/;
const SOON = 'Alaska said Starlink on its 787s would be completed "soon".';

/** Type, aircraft on the roster, connected on the December chart. */
const FLEET: Array<[chart: string, type: string, total: number, connected: number]> = [
  ["Embraer 175", "Embraer E175LR", 3, 3],
  ["Boeing 737-800", "Boeing 737-800", 2, 0],
  ["Boeing 737-8 MAX", "Boeing 737 MAX 8", 4, 2],
  ["Boeing 737-900 ER", "Boeing 737-990ER", 3, 0],
  ["Boeing 737-9 MAX", "Boeing 737 MAX 9", 5, 2],
  ["Boeing 787 Dreamliner", "Boeing 787-9 Dreamliner", 6, 0],
];

const chart = (asOf: string, on787: number) => {
  const rows = FLEET.map(([name, , total, connected]) => {
    const on = name.startsWith("Boeing 787") ? on787 : connected;
    return [name, on === 0 ? "-" : on, on === total ? "Update complete" : total - on];
  });
  return `<p>This chart was last updated on ${asOf}, and is refreshed monthly.</p>
<table aria-label="Starlink tracker"><thead><tr><th>Aircraft type</th><th>Connected</th><th>Pending update</th></tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
};

const dbs: Database[] = [];
afterEach(() => {
  setSystemTime();
});
afterAll(() => {
  for (const d of dbs) d.close();
});

/** The served 787 page once the December chart and then, where given, one of
 * January 4 are stored. */
async function page(january?: number): Promise<string> {
  setSystemTime(new Date(NOW));
  const d = makeSyntheticDb();
  dbs.push(d);
  const now = Math.floor(Date.now() / 1000);
  const q = d.query(
    `INSERT INTO united_fleet (tail_number, aircraft_type, first_seen_source, first_seen_at, last_seen_at, fleet, starlink_status, airline)
     VALUES (?, ?, 'fr24', ?, ?, ?, 'unknown', 'AS')`
  );
  FLEET.forEach(([, type, total], t) => {
    for (let i = 0; i < total; i++)
      q.run(
        `N${t + 1}0${i}AS`,
        type,
        now,
        now,
        type.startsWith("Embraer") ? "horizon" : "mainline"
      );
  });
  refreshFleetMeta(d, "AS");
  const sync = async (html: string) =>
    expect((await runAlaskaTrackerSync(d, async () => html)).outcome).toBe("success");
  await sync(chart("Dec. 1, 2026", 0));
  if (january !== undefined) await sync(chart("Jan. 4, 2027", january));
  const { status, text } = await bodyOf(createApp(d), "/fleet/787", AS_HOST);
  expect(status).toBe(200);
  return readableText(text)
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ");
}

/** The page's sentences that name the December chart and the 787. */
const decemberLines = (text: string) =>
  text
    .split(/(?<=\.)\s+(?=[A-Z])/)
    .filter((s) => DECEMBER.test(s.replace(/&nbsp;/g, " ")) && s.includes("787"));

describe("Alaska's 787 page and its newest chart", () => {
  test("one 787 connected on January 4: no line still says the chart lists none", async () => {
    const text = await page(1);
    expect(text).toContain("1 of 6");
    expect(text).toContain("updated Jan 4, 2027");
    expect(text).toContain(SOON);
    expect(text).not.toMatch(/\bno (?:Boeing )?787\b/i);
    expect(decemberLines(text)).toEqual([]);
  });

  test("none connected on January 4: every 'none' is that chart's", async () => {
    const text = await page(0);
    expect(text).toContain("Alaska's Starlink tracker (Jan 4, 2027) shows no 787 connected yet.");
    expect(text).toContain(SOON);
    expect(decemberLines(text)).toEqual([]);
  });

  test("before the refresh the December chart is the page's own count", async () => {
    const text = await page();
    expect(text).toContain("Alaska's Starlink tracker (Dec 1, 2026) shows no 787 connected yet.");
    expect(decemberLines(text)).not.toEqual([]);
  });

  test("no note under a goal types a count of the 787 from a chart", () => {
    const notes = (factsForCode("AS")?.facts ?? []).flatMap((f) =>
      (f.goals ?? []).flatMap((g) => (g.since ? [g.since] : []))
    );
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.filter((n) => /tracker[^.]*\b787\b/.test(n))).toEqual([]);
  });
});
