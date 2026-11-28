/**
 * Home's by-type block answers "which planes?" from /fleet's own type rows, so
 * the two pages can never disagree: every type home shows has /fleet's label,
 * link and n-of-total, and every type /fleet shows with Starlink is on home.
 * Shapes and equality, not values: the snapshot's counts drift.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot, sectionOf } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const UNITED = SITES.united.canonicalHost;
const BLOCK = 'id="home-type-shares"';

interface Row {
  label: string;
  href: string | null;
  n: number | null;
  total: number | null;
  status: boolean;
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"');
const num = (s: string) => Number(s.replace(/,/g, ""));

/** ShareBarRow's rows: the label's link, and the meter's spoken figure. */
function rowsOf(html: string): Row[] {
  const rows: Row[] = [];
  const re =
    /<li class="grid grid-cols-\[minmax\(0,5\.5rem\)[^"]*">(?:<a href="([^"]+)"[^>]*>|<span[^>]*>)([^<]+)<\/(?:a|span)>.*?aria-label="([^"]+)"/gs;
  for (const m of html.matchAll(re)) {
    const label = decode(m[2]);
    const spoken = decode(m[3]);
    const fig = spoken.match(/: ([\d,]+) of ([\d,]+) with Starlink/);
    rows.push({
      label,
      href: m[1] ?? null,
      n: fig ? num(fig[1]) : null,
      total: fig ? num(fig[2]) : null,
      status: !fig,
    });
  }
  return rows;
}

function homeBlock(html: string): string {
  const start = html.indexOf(BLOCK);
  if (start < 0) throw new Error("home has no by-type block");
  const end = html.indexOf("</section>", start);
  return html.slice(start, end).replace(/<!-- -->/g, "");
}

describe("home's by-type block", () => {
  test("every type on home has /fleet's label, link and count, and none is missed", async () => {
    const home = await bodyOf(app, "/", UNITED);
    const fleet = await bodyOf(app, "/fleet", UNITED);
    expect(home.status).toBe(200);
    expect(fleet.status).toBe(200);

    const block = homeBlock(home.text);
    const onHome = rowsOf(block);
    const onFleet = rowsOf(sectionOf(fleet.text, "Starlink by aircraft type"));
    expect(onHome.length).toBeGreaterThan(0);
    expect(onFleet.length).toBeGreaterThanOrEqual(onHome.length);

    const fleetByLabel = new Map(onFleet.map((r) => [r.label, r]));
    expect(fleetByLabel.size).toBe(onFleet.length);
    for (const r of onHome) {
      const f = fleetByLabel.get(r.label);
      expect(f).toBeDefined();
      expect(r).toEqual({ ...(f as Row) });
      expect(r.n).toBeGreaterThan(0);
    }

    const lit = onFleet.filter((r) => !r.status && (r.n ?? 0) > 0).map((r) => r.label);
    expect(onHome.map((r) => r.label).sort()).toEqual([...lit].sort());

    // The rest of /fleet's counted types are named, once each, on the "Not yet" line.
    const notYet = block.match(/Not yet: ([^<]+)<\/p>/);
    const dark = onFleet.filter((r) => !r.status && r.n === 0).map((r) => r.label);
    if (dark.length === 0) {
      expect(notYet).toBeNull();
    } else {
      expect(notYet).not.toBeNull();
      expect(
        decode((notYet as RegExpMatchArray)[1])
          .split(", ")
          .sort()
      ).toEqual([...dark].sort());
    }
  });

  test("it links to /fleet and sits inside the rollout panel, after the headline stat", async () => {
    const { text } = await bodyOf(app, "/", UNITED);
    const panel = text.indexOf('aria-label="Rollout progress"');
    const stat = text.indexOf('id="starlink-stat"');
    const block = text.indexOf(BLOCK);
    expect(panel).toBeGreaterThan(-1);
    expect(stat).toBeGreaterThan(panel);
    expect(block).toBeGreaterThan(stat);
    expect(text.indexOf("</section>", panel)).toBeGreaterThan(block);
    expect(homeBlock(text)).toContain('href="/fleet"');
    expect(text.split(BLOCK).length).toBe(2);
  });

  test("other homes draw no by-type block", async () => {
    for (const site of Object.values(SITES)) {
      if (!site.live || site.canonicalHost === UNITED) continue;
      const { text } = await bodyOf(app, "/", site.canonicalHost);
      expect(text).not.toContain(BLOCK);
    }
  });
});
