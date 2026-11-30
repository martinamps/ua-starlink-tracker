/**
 * One stage per airline: the pill on an airline's own hub page and its row on
 * /airlines must not name two different stages. Air France once read "Mostly
 * done" on its page and "Installing" on the list. Shapes only: whatever the
 * snapshot's shares make the tracked stages, the two surfaces must agree.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { AIRLINE_FACTS } from "../src/airlines/rollout-facts";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

let app: ReturnType<typeof createApp>;

beforeAll(() => {
  app = createApp(openSnapshot());
});

const hub = SITES.airline;
const page = async (path: string) => {
  const res = await app.dispatch(
    req(path, hub.canonicalHost, { headers: { Accept: "text/html" } })
  );
  expect(res.status).toBe(200);
  return res.text();
};

const STAGES = ["Announced", "Trial", "Installing", "Mostly done", "Complete", "Not Starlink"];
const leadingStage = (label: string) => STAGES.find((s) => label.startsWith(s));
const decodeHtml = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

/** slug → the stage its /airlines row shows (the drawn copy under the name). */
async function listStages(): Promise<Map<string, string>> {
  const body = await page("/airlines");
  const rows = new Map<string, string>();
  for (const row of body.split("<tr").slice(1)) {
    const slug = row.match(/href="\/airlines\/([^"/]+)"/)?.[1];
    const label = row.match(/data-label="([^"]+)"/)?.[1];
    if (slug && label) rows.set(slug, decodeHtml(label));
  }
  return rows;
}

/** The status pill on an airline's own page: the first wrapping pill. */
function pagePill(body: string): string | undefined {
  const m = body.match(/<span class="max-w-full shrink-0 rounded-2xl[^"]*"[^>]*>([^<]+)<\/span>/);
  return m ? decodeHtml(m[1]) : undefined;
}

describe("airline stage agreement", () => {
  test("every airline's page pill names the stage its /airlines row shows", async () => {
    const rows = await listStages();
    expect(rows.size).toBeGreaterThan(10);
    const splits: string[] = [];
    for (const [slug, listed] of rows) {
      const pill = pagePill(await page(`/airlines/${slug}`));
      expect(pill, `/airlines/${slug} has a status pill`).toBeDefined();
      const named = leadingStage(pill as string);
      // A label with no stage word ("A350 fleet done") describes scope only.
      if (named && named !== leadingStage(listed)) {
        splits.push(`${slug}: page "${pill}", list "${listed}"`);
      }
    }
    expect(splits).toEqual([]);
  });

  test("the hub home files no Mostly done airline under Installing", async () => {
    const rows = await listStages();
    const body = decodeHtml((await page("/")).replace(/<!-- -->/g, ""));
    const installing = body.match(/Installing: ([^.]*)\./)?.[1] ?? "";
    const mostly = body.match(/Mostly done: ([^.]*)\./)?.[1] ?? "";
    const listedMostly = [...rows].filter(([, l]) => l === "Mostly done");
    for (const [slug] of listedMostly) {
      // The home names airlines by their facts entry's shortName.
      const name = AIRLINE_FACTS.find((e) => e.slug === slug)?.shortName;
      if (!name) continue;
      expect(installing.split(/, | and /), `${slug} filed under Installing`).not.toContain(name);
      expect(mostly, `${slug} under Mostly done`).toContain(name);
    }
  });
});
