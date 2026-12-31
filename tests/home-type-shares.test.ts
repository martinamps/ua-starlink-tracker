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
const ALASKA = SITES.alaska.canonicalHost;
// Alaska's own chart counts aircraft of types we can't name a tail for, so
// its home must not call those types "not yet". With a chart on file the line
// says what the chart does of each type (alaska-opening-by-type.test.ts);
// without one, that we can name none.
const DARK_LABELS: Record<string, string[]> = {
  [UNITED]: ["Not yet"],
  [ALASKA]: ["None named by tail yet", "None yet, by Alaska's count"],
};
const BLOCK = 'id="home-type-shares"';

interface Row {
  label: string;
  href: string | null;
  n: number | null;
  total: number | null;
  status: boolean;
  /** A status that is the airline's own count ("4 connected, per Alaska"),
   * where its type page gives that count and no share. */
  airlineCount: boolean;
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
    /<div class="share-bar-grid [^"]*">(?:<a href="([^"]+)"[^>]*>|<span[^>]*>)([^<]+)<\/(?:a|span)>.*?aria-label="([^"]+)"/gs;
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
      airlineCount: !fig && /: [\d,]+ connected, per /.test(spoken),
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
  test.each([UNITED, ALASKA])(
    "%s: every type on home has /fleet's label, link and count, and none is missed",
    async (host) => {
      const home = await bodyOf(app, "/", host);
      const fleet = await bodyOf(app, "/fleet", host);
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
        if (!r.airlineCount) expect(r.n).toBeGreaterThan(0);
      }

      const lit = onFleet
        .filter((r) => r.airlineCount || (!r.status && (r.n ?? 0) > 0))
        .map((r) => r.label);
      expect(onHome.map((r) => r.label).sort()).toEqual([...lit].sort());

      // The rest of /fleet's counted types are named, once each, on one line
      // under this host's own label, and under no other host's.
      const notYet = decode(block).match(/<p[^>]*>(No[^:<]* yet[^:<]*): (.+?)<\/p>/s);
      const dark = onFleet.filter((r) => !r.status && r.n === 0);
      if (dark.length === 0) {
        expect(notYet).toBeNull();
      } else {
        expect(notYet).not.toBeNull();
        const [, label, names] = notYet as RegExpMatchArray;
        expect(DARK_LABELS[host]).toContain(label);
        expect(
          names
            .replace(/<[^>]+>/g, "")
            .replace(/\.$/, "")
            .split(/, |\. (?:None named by tail yet: |Alaska's count leaves out the )/)
            .sort()
        ).toEqual(dark.map((r) => r.label).sort());
        // A link on that line goes where /fleet's row for the type goes.
        for (const m of names.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)) {
          expect(dark.find((r) => r.label === decode(m[2]))?.href).toBe(m[1]);
        }
      }
    }
  );

  test.each([UNITED, ALASKA])(
    "%s: it links to /fleet and sits inside the rollout panel, after the headline stat",
    async (host) => {
      const { text } = await bodyOf(app, "/", host);
      const panel = text.indexOf('aria-label="Rollout progress"');
      const stat = text.indexOf('id="starlink-stat"');
      const block = text.indexOf(BLOCK);
      expect(panel).toBeGreaterThan(-1);
      expect(stat).toBeGreaterThan(panel);
      expect(block).toBeGreaterThan(stat);
      expect(text.indexOf("</section>", panel)).toBeGreaterThan(block);
      expect(homeBlock(text)).toContain('href="/fleet"');
      expect(text.split(BLOCK).length).toBe(2);
    }
  );

  test("other homes draw no by-type block", async () => {
    for (const site of Object.values(SITES)) {
      if (!site.live || site.canonicalHost === UNITED || site.canonicalHost === ALASKA) continue;
      const { text } = await bodyOf(app, "/", site.canonicalHost);
      expect(text).not.toContain(BLOCK);
    }
  });
});
