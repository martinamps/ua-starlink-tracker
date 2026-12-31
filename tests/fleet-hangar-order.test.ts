/**
 * Where /fleet puts its hangar ("Every aircraft", one square per plane), and
 * what it folds on a phone, as the HTML says it. The hangar follows the type
 * list straight away: per type, then per aircraft. The pipeline's hangar
 * notes and latest changes are folds a phone closes, open in the HTML, so a
 * crawler and a page with no script still read every row. How a phone
 * meets it is tests/fleet-hangar-in-browser.test.ts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { HANGAR_ID } from "../src/client/view-count";
import { computeFleetMovements } from "../src/database/database";
import { getSheetModNotes } from "../src/database/sheet-mod-notes";
import { createApp } from "../src/server/app";
import { seedFullFleet } from "./fixtures/full-fleet";
import { bodyOf, makeFreshDb, openSnapshot, readableText } from "./helpers";

const UNITED = SITES.united.canonicalHost;
const FLEET_SITES = Object.values(SITES).filter((s) => s.features.fleetPage);

const mainOf = (html: string) => html.slice(html.indexOf("<main"), html.indexOf("</main>"));
/** Each <h2> in the page's main, in order, as read. */
const headings = (html: string) =>
  [...mainOf(html).matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/g)].map((m) =>
    readableText(m[1].replace(/<[^>]+>/g, "")).trim()
  );
/** The <details> whose summary carries `title`, opening tag to its close. */
function foldOf(html: string, title: string): { open: string; body: string } | null {
  const at = html.indexOf(`>${title}</span>`);
  if (at < 0) return null;
  const start = html.lastIndexOf("<details", at);
  if (start < 0 || html.indexOf("</details>", start) < at) return null;
  return {
    open: html.slice(start, html.indexOf(">", start) + 1),
    body: html.slice(start, html.indexOf("</details>", at)),
  };
}

describe("United's fleet list at full size", () => {
  let html: string;
  let db: ReturnType<typeof makeFreshDb>;
  beforeAll(async () => {
    db = makeFreshDb();
    seedFullFleet(db);
    const res = await bodyOf(createApp(db), "/fleet", UNITED);
    expect(res.status).toBe(200);
    html = res.text;
  });

  test("the hangar follows the type list, ahead of the air, the pace and the pipeline", () => {
    const h = headings(html);
    const types = h.indexOf("Starlink by aircraft type");
    expect(types).toBeGreaterThan(-1);
    expect(h[types + 1]).toBe("Every aircraft");
    for (const later of ["Install pipeline", "Tail registry"]) {
      expect(h.indexOf(later), later).toBeGreaterThan(types + 1);
    }
    // Its section carries the id the fleet bundle watches.
    const hangarAt = html.indexOf(`<section id="${HANGAR_ID}"`);
    expect(hangarAt).toBeGreaterThan(-1);
    expect(html.indexOf("Every aircraft", hangarAt)).toBeLessThan(
      html.indexOf("</section>", hangarAt)
    );
    expect(html.split(`id="${HANGAR_ID}"`)).toHaveLength(2);
  });

  test("the hangar notes and the latest changes are folds, open in the HTML, every row kept", () => {
    const notes = getSheetModNotes(db, "UA");
    const moves = computeFleetMovements(db, ["UA"]);
    expect(notes.length).toBeGreaterThan(20);
    expect(moves.length).toBeGreaterThan(5);
    for (const [title, count, tails] of [
      [
        "In the hangar, per the fleet sheet's notes",
        `${notes.length} aircraft`,
        notes.map((n) => n.tail),
      ],
      ["Latest changes", `${moves.length} changes`, moves.map((m) => m.tail)],
    ] as const) {
      const fold = foldOf(html.replace(/&#x27;/g, "'"), title);
      expect(fold, title).not.toBeNull();
      expect(fold?.open).toContain(" open=");
      expect(fold?.open).toContain("data-fold-narrow");
      expect(readableText(fold?.body ?? "")).toContain(count);
      for (const tail of tails) expect(fold?.body).toContain(`href="#t-${tail}"`);
    }
  });

  test("the folds and the hangar come after the type list's last row", () => {
    const hangar = html.indexOf(`id="${HANGAR_ID}"`);
    expect(hangar).toBeLessThan(html.indexOf("In the hangar, per the fleet sheet"));
    expect(hangar).toBeLessThan(html.indexOf(">Latest changes<"));
  });
});

describe("every site's fleet list", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });

  test.each(FLEET_SITES.map((s) => [s.key, s.canonicalHost]))(
    "%s: served, and where it draws a hangar, it follows the type list",
    async (_key, host) => {
      const { status, text } = await bodyOf(app, "/fleet", host);
      expect(status).toBe(200);
      const h = headings(text);
      const hangar = h.indexOf("Every aircraft");
      if (hangar < 0) return;
      const types = h.indexOf("Starlink by aircraft type");
      if (types >= 0) expect(hangar).toBe(types + 1);
      expect(text).toContain(`id="${HANGAR_ID}"`);
      // A pipeline list a phone folds stays open in the HTML.
      for (const m of text.matchAll(/<details[^>]*data-fold-narrow[^>]*>/g)) {
        expect(m[0]).toContain(" open=");
      }
    }
  );
});
