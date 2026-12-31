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

const STAGES = [
  "Announced",
  "Trial",
  "Installing",
  "Mostly done",
  "Complete",
  "Partner-operated",
  "Not Starlink",
  "No deal announced",
];
const leadingStage = (label: string) => STAGES.find((s) => label.startsWith(s));
const decodeHtml = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");

/** slug → the stage its /airlines row shows (the drawn copy under the name). */
async function listStages(): Promise<Map<string, string>> {
  return new Map([...(await listRows())].map(([slug, r]) => [slug, r.label]));
}

async function listRows(): Promise<Map<string, { label: string; style: string }>> {
  const body = await page("/airlines");
  const rows = new Map<string, { label: string; style: string }>();
  for (const row of body.split("<tr").slice(1)) {
    const slug = row.match(/href="\/airlines\/([^"/]+)"/)?.[1];
    const pill = row.match(
      /<span class="(?:shrink-0 whitespace-nowrap rounded-full|max-w-full shrink-0 rounded-2xl|inline-block max-w-full rounded-xl)[^"]*" style="([^"]+)">([^<]+)<\/span>/
    );
    if (slug && pill) rows.set(slug, { label: decodeHtml(pill[2]), style: pill[1] });
  }
  return rows;
}

/** The status pill on an airline's own page: the first wrapping pill. */
function pagePill(body: string): string | undefined {
  return pagePillParts(body)?.label;
}

function pagePillParts(body: string): { label: string; style: string } | undefined {
  const m = body.match(
    /<span class="max-w-full shrink-0 rounded-2xl[^"]*" style="([^"]+)"[^>]*>([^<]+)<\/span>/
  );
  return m ? { label: decodeHtml(m[2]), style: m[1] } : undefined;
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

  test("every airline's page pill has its /airlines row's colour", async () => {
    const rows = await listRows();
    const splits: string[] = [];
    for (const [slug, row] of rows) {
      const pill = pagePillParts(await page(`/airlines/${slug}`));
      if (pill && pill.style !== row.style) splits.push(`${slug}: "${pill.label}"`);
    }
    expect(splits).toEqual([]);
  });

  test("the hub home's airline groups follow each airline's /airlines stage", async () => {
    const rows = await listStages();
    const body = decodeHtml((await page("/")).replace(/<!-- -->/g, ""));
    const nav = body.match(/<nav[^>]*aria-label="Airlines"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
    const groups = nav.split("<h2").slice(1);
    expect(groups.length).toBeGreaterThan(1);
    const flyingGroup = groups[0];
    const flyingLinks = [...flyingGroup.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
    // The first group is what the subtitle counts.
    const count = Number(body.match(/(\d+) airlines fly Starlink or are installing it/)?.[1]);
    expect(flyingLinks.length).toBe(count);
    for (const g of groups) {
      for (const [, slug] of g.matchAll(/href="\/airlines\/([^"/]+)"/g)) {
        const listed = leadingStage(rows.get(slug) ?? "");
        if (!listed) continue;
        const flying = ["Installing", "Mostly done", "Complete", "Partner-operated"].includes(
          listed
        );
        expect(g === flyingGroup, `${slug} (${listed}) in the right group`).toBe(flying);
      }
    }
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
