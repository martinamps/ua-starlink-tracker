/**
 * A hub /airlines/{slug} link pasted into a chat, forum or post previews as
 * that airline: og/twitter title is the page's own H1, the description is
 * the dated summary under it (cut clean, never mid-word), and the picture is
 * drawn for that airline. Coverage comes from the registry and the facts
 * roster; shapes only, no value pins.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES, airlineSlug, hubContentAirlines } from "../src/airlines/registry";
import { contentOnlyFacts, factsForCode, factsStamp } from "../src/airlines/rollout-facts";
import {
  cutClean,
  factsAirlinePreview,
  pictureCaption,
  pictureSentence,
  previewDescription,
} from "../src/api/airline-preview";
import { parseSharePicturePath } from "../src/api/share-picture";
import { factsPageStage } from "../src/components/atoms";
import { createApp } from "../src/server/app";
import { SHARE_CARD_HEIGHT, SHARE_CARD_WIDTH, sentenceLines } from "../src/share/card";
import { openSnapshot, req } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const YEAR = /\b(?:19|20)\d{2}\b/;

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const decode = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

async function head(path: string, host = HUB) {
  const res = await app.dispatch(req(path, host));
  const html = await res.text();
  const meta = (attr: string, name: string) => {
    const m = html.match(new RegExp(`<meta ${attr}="${name}" content="([^"]*)"`))?.[1];
    return m === undefined ? null : decode(m);
  };
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? "";
  return {
    status: res.status,
    h1: decode(h1.replace(/<[^>]+>/g, "").replace(/<!-- -->/g, "")).trim(),
    ogTitle: meta("property", "og:title"),
    ogDescription: meta("property", "og:description"),
    twitterTitle: meta("name", "twitter:title"),
    twitterDescription: meta("name", "twitter:description"),
    description: meta("name", "description"),
    ogImage: meta("property", "og:image"),
    twitterImage: meta("name", "twitter:image"),
    alt: meta("property", "og:image:alt"),
  };
}

/** Width and height from a PNG's IHDR. */
function pngSize(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  expect([...bytes.slice(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

const pages = () => [
  ...hubContentAirlines()
    .filter((cfg) => !cfg.communitySource)
    .map((cfg) => {
      const facts = factsForCode(cfg.code);
      return {
        slug: airlineSlug(cfg),
        names: [cfg.name, cfg.shortName, facts?.titleName ?? cfg.shortName],
        summary: facts?.summary ?? cfg.rollout.phaseNote,
        factsDate: facts ? factsStamp(facts).date : null,
      };
    }),
  ...contentOnlyFacts().map((e) => ({
    slug: e.slug,
    names: [e.name, e.shortName, e.titleName ?? e.shortName],
    summary: e.summary,
    factsDate: factsStamp(e).date as string | null,
  })),
];

describe("hub airline link previews", () => {
  test("every page's title is its own H1 and names the airline", async () => {
    for (const p of pages()) {
      const h = await head(`/airlines/${p.slug}`);
      expect(h.status, p.slug).toBe(200);
      expect(h.ogTitle, p.slug).toBe(h.h1);
      expect(h.twitterTitle, p.slug).toBe(h.ogTitle);
      expect(
        // A group page names its lead brand ("Frontier + Cebu Pacific").
        p.names.some((n) => h.ogTitle?.includes(n.split(" + ")[0] as string)),
        `${p.slug}: ${h.ogTitle}`
      ).toBe(true);
    }
  });

  test("every description is the page's summary, dated, and cut clean", async () => {
    for (const p of pages()) {
      const h = await head(`/airlines/${p.slug}`);
      const d = h.ogDescription ?? "";
      expect(h.twitterDescription, p.slug).toBe(d);
      // Search snippets read the same words.
      expect(h.description, p.slug).toBe(d);
      expect(d.length, p.slug).toBeLessThanOrEqual(158);
      expect(d, p.slug).toMatch(YEAR);
      // Its head is the summary's own words; a cut ends on a clause or word.
      const own = d.replace(/ (?:Updated|Checked) [A-Z][a-z]{2} (?:\d{1,2}, )?\d{4}\.$/, "");
      if (own.endsWith("…")) {
        const kept = own.slice(0, -1);
        expect(p.summary.startsWith(kept), p.slug).toBe(true);
        expect(p.summary.charAt(kept.length), `${p.slug}: cut mid-word`).toMatch(/[\s,;:.]/);
      } else {
        expect(p.summary.startsWith(own), `${p.slug}: ${own}`).toBe(true);
      }
    }
  });

  test("every page shares its own picture, a 1200x630 PNG of that airline", async () => {
    const seen = new Set<string>();
    for (const p of pages()) {
      const h = await head(`/airlines/${p.slug}`);
      const url = new URL(h.ogImage ?? "");
      expect(url.host, p.slug).toBe(HUB);
      expect(url.pathname, p.slug).toBe(`/static/share/airline/${p.slug}.png`);
      const d = url.searchParams.get("d") ?? "";
      expect(d, p.slug).toMatch(/^\d{4}-\d{2}(?:-\d{2})?$/);
      // Never older than the dated sentence the picture prints.
      if (p.factsDate) expect(d >= p.factsDate, `${p.slug}: ${d} < ${p.factsDate}`).toBe(true);
      expect(h.twitterImage, p.slug).toBe(h.ogImage);
      expect((h.alt ?? "").length, p.slug).toBeGreaterThan(0);
      seen.add(url.pathname);

      const res = await app.dispatch(req(`${url.pathname}${url.search}`, HUB));
      expect(res.status, p.slug).toBe(200);
      expect(res.headers.get("content-type"), p.slug).toBe("image/png");
      expect(res.headers.get("cache-control") ?? "", p.slug).toMatch(/max-age=\d+/);
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(pngSize(bytes), p.slug).toEqual({
        width: SHARE_CARD_WIDTH,
        height: SHARE_CARD_HEIGHT,
      });
    }
    expect(seen.size).toBe(pages().length);
  });

  test("an address no page has, or another host, gets the site's card", async () => {
    for (const [path, host] of [
      ["/static/share/airline/nowhere.png", HUB],
      ["/static/share/airline/United.png", HUB],
      ["/static/share/airline/united.png", SITES.united.canonicalHost],
    ] as const) {
      const res = await app.dispatch(req(path, host));
      expect(res.status, `${host}${path}`).toBe(302);
      expect(res.headers.get("location") ?? "", path).toMatch(/^\/static\/social-image/);
    }
    expect(parseSharePicturePath("/share/airline/united.png")?.kind).toBe("airline");
    expect(parseSharePicturePath("/share/airline/united-.png")).toBeNull();
    expect(parseSharePicturePath("/share/airline/../x.png")).toBeNull();
  });
});

describe("picture captions", () => {
  test("a caption's detail opens with a word, never the label's punctuation", () => {
    const labels = contentOnlyFacts().map((e) => factsPageStage(e));
    labels.push({ stage: "Installing", label: "Installing; British Airways gives no count" });
    labels.push({ stage: "Complete", label: "Complete (Airbus fleet)" });
    for (const l of labels) {
      const caption = pictureCaption(l);
      const detail = caption.split(" · ")[1];
      if (detail !== undefined) expect(detail, `${l.label} → ${caption}`).toMatch(/^[\p{L}\p{N}]/u);
      expect(caption, l.label).not.toMatch(/[·;:,(]\s*$/);
    }
    expect(
      pictureCaption({ stage: "Installing", label: "Installing; British Airways gives no count" })
    ).toBe("Starlink rollout · British Airways gives no count");
    expect(pictureCaption({ stage: "Complete", label: "Complete (Airbus fleet)" })).toBe(
      "Starlink rollout · Airbus fleet"
    );
  });

  test("an airline that has no Starlink is not captioned as a rollout", () => {
    for (const e of contentOnlyFacts()) {
      const { answer } = factsAirlinePreview(e);
      const no = answer.figure === "Not Starlink" || answer.figure === "No deal announced";
      expect(answer.caption?.startsWith(no ? "Starlink status" : "Starlink rollout"), e.slug).toBe(
        true
      );
    }
  });
});

describe("cutting a summary", () => {
  const long =
    "Starlink on more than 640 aircraft per the October 20, 2026 results, and on more than half of its daily flights as of November 12, 2026; it expects nearly 64% of daily flights by the end of 2026.";

  test("whole sentences first, then a clause, then a word; never mid-word", () => {
    expect(cutClean("One. Two three four.", 10)).toBe("One.");
    expect(cutClean(long, 158)).toBe(
      "Starlink on more than 640 aircraft per the October 20, 2026 results, and on more than half of its daily flights as of November 12, 2026…"
    );
    expect(cutClean("U.S. carriers fly it. Not mine.", 25)).toBe("U.S. carriers fly it.");
    // A word cut would leave "new Airbus and Embraer…" hanging; the clause
    // cut ends where a thought ends, and a comma inside parentheses is no clause.
    expect(
      cutClean(
        "LATAM chose SES multi-orbit (GEO plus Eutelsat OneWeb LEO), investing over US$25 million to equip more than 60 new Airbus and Embraer aircraft.",
        136
      )
    ).toBe("LATAM chose SES multi-orbit (GEO plus Eutelsat OneWeb LEO)…");
    const word = cutClean("alpha beta gamma delta epsilon", 20);
    expect(word).toBe("alpha beta gamma…");
  });

  test("a head with no year carries the page's source stamp", () => {
    expect(
      previewDescription("All eight 787s equipped. Free in every cabin.", {
        label: "updated",
        date: "2026-07-29",
      })
    ).toBe("All eight 787s equipped. Free in every cabin. Updated Jul 29, 2026.");
    expect(previewDescription(long, { label: "updated", date: "2026-11-12" })).not.toContain(
      "Updated"
    );
  });

  test("the picture's sentence always prints whole on the card", () => {
    for (const p of pages()) {
      const s = pictureSentence(p.summary);
      expect(sentenceLines(s).join(" "), p.slug).toBe(s);
    }
  });
});
