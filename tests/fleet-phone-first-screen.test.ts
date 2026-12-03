/**
 * United's fleet list and type pages, as a search reader meets them. Under
 * the count sits one line for what they ask next: is it free, and does my
 * flight have it. Before the click, the fleet list's description leads with
 * the dated count. Shapes, not counts: every figure drifts with the data.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { addFleet, bodyOf, makeSyntheticDb, openSnapshot } from "./helpers";

const UNITED = SITES.united.canonicalHost;
const OTHER_FLEET_SITES = Object.values(SITES).filter(
  (s) => s.features.fleetPage && s.key !== "united"
);

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const decode = (s: string) =>
  s
    .replace(/<!-- -->/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
const plain = (html: string) => decode(html.replace(/<[^>]+>/g, ""));
const mainOf = (text: string) => text.slice(text.indexOf("<main"), text.indexOf("</main>"));
const headerOf = (text: string) =>
  mainOf(text).match(/<header class="[^"]*">([\s\S]*?)<\/header>/)?.[1] ?? "";
const link = (html: string, id: string) =>
  html
    .match(new RegExp(`<a id="${id}" href="([^"]+)"[^>]*>([\\s\\S]*?)</a>`))
    ?.slice(1)
    .map(decode);
const metaDescription = (text: string) =>
  decode(text.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? "");
const webPageDescription = (text: string) => {
  for (const m of text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    const ld = JSON.parse(m[1]);
    if (ld["@type"] === "WebPage") return ld.description as string;
  }
  return null;
};
/** The sentence under a fleet list's heading. */
const dekOf = (text: string) =>
  plain(headerOf(text).match(/<p class="[^"]*text-base[^"]*">([\s\S]*?)<\/p>/)?.[1] ?? "");
/** United's served type pages, from the fleet list's own links. */
async function unitedTypeSlugs(): Promise<string[]> {
  const { text } = await bodyOf(app, "/fleet", UNITED);
  const ld = [...text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .map((m) => JSON.parse(m[1]))
    .find((x) => x["@type"] === "ItemList");
  // A type listed with no page of its own has no url.
  return (ld?.itemListElement ?? []).flatMap((i: { url?: string }) =>
    i.url ? [i.url.split("/fleet/")[1]] : []
  );
}

describe("United's fleet list", () => {
  test("says who it is free for and links the flight check, after the count", async () => {
    const { status, text } = await bodyOf(app, "/fleet", UNITED);
    expect(status).toBe(200);
    const header = headerOf(text);
    const programme = AIRLINES.UA.freeForMembersOf;
    expect(programme).toBeTruthy();
    expect(link(header, "fleet-free-link")).toEqual([
      "/is-starlink-free",
      `Starlink is free for ${programme} members`,
    ]);
    expect(link(header, "fleet-check-link")).toEqual(["/check-flight", "Check your flight →"]);
    // After the dated count, never before it.
    expect(header.indexOf("fleet-free-link")).toBeGreaterThan(header.indexOf("have Starlink."));
    for (const [href] of [link(header, "fleet-free-link"), link(header, "fleet-check-link")].map(
      (l) => l ?? []
    )) {
      expect((await bodyOf(app, href, UNITED)).status).toBe(200);
    }
    // Once on the page.
    expect(text.split('id="fleet-free-link"').length).toBe(2);
    expect(text.split('id="fleet-check-link"').length).toBe(2);
  });

  test("the free page names the same programme", async () => {
    const { text } = await bodyOf(app, "/is-starlink-free", UNITED);
    expect(plain(mainOf(text))).toContain(`free for ${AIRLINES.UA.freeForMembersOf} members`);
  });

  test("its description opens with the header's dated count, word for word", async () => {
    const { text } = await bodyOf(app, "/fleet", UNITED);
    const dek = dekOf(text);
    expect(dek).toMatch(
      /^As of \w+ \d{1,2}, \d{4}, [\d,]+ of [\d,]+ United aircraft \([<>]?\d+%\) have Starlink\.$/
    );
    const description = metaDescription(text);
    expect(description.startsWith(`${dek} `)).toBe(true);
    expect(description).not.toContain("…");
    expect(description.length).toBeLessThanOrEqual(155);
    expect(webPageDescription(text)).toBe(description);
  });

  test("a search answer under the box keeps the line", async () => {
    const { status, text } = await bodyOf(app, "/fleet?q=zzzz", UNITED);
    expect(status).toBe(200);
    expect(link(headerOf(text), "fleet-check-link")?.[0]).toBe("/check-flight");
  });
});

describe("a United type page with Starlink aircraft", () => {
  test("every served one carries the line under its answer, above the squares", async () => {
    const slugs = await unitedTypeSlugs();
    expect(slugs.length).toBeGreaterThan(0);
    let withForm = 0;
    for (const slug of slugs) {
      const { status, text } = await bodyOf(app, `/fleet/${slug}`, UNITED);
      expect(status, slug).toBe(200);
      const main = mainOf(text);
      const hasForm = main.includes('id="type-flight-search"');
      const free = link(main, "type-free-link");
      const check = link(main, "type-check-link");
      // The page's own "is it free" row and the line stand or fall together.
      expect(Boolean(free), slug).toBe(/Is Starlink free on /.test(main));
      if (free) {
        expect(free, slug).toEqual([
          "/is-starlink-free",
          `Starlink is free for ${AIRLINES.UA.freeForMembersOf} members`,
        ]);
      }
      if (hasForm) {
        withForm++;
        // The link jumps to the card that holds this page's flight form.
        expect(check, slug).toEqual(["#check-your-flight", "Check your flight ↓"]);
        const card = main.indexOf('id="check-your-flight"');
        expect(card, slug).toBeGreaterThan(-1);
        expect(main.split('id="check-your-flight"').length, slug).toBe(2);
        const form = main.indexOf('id="type-flight-search"');
        expect(form, slug).toBeGreaterThan(card);
        expect(main.slice(card, form), slug).not.toContain("<section");
      } else {
        expect(check, slug).toEqual(["/check-flight", "Check your flight →"]);
      }
      const answer = main.indexOf('id="answer"');
      const note = main.indexOf('id="type-check-link"');
      const squares = main.indexOf("data-equipped=");
      expect(answer, slug).toBeGreaterThan(-1);
      expect(note, slug).toBeGreaterThan(answer);
      expect(squares, slug).toBeGreaterThan(note);
    }
    expect(withForm).toBeGreaterThan(0);
  });
});

describe("a United type with no Starlink aircraft (synthetic)", () => {
  test("no free claim and no in-page jump: the link goes to the flight check", async () => {
    const db = makeSyntheticDb();
    for (let i = 0; i < 6; i++) {
      addFleet(db, `N2${i}954`, "negative", {
        aircraftType: "Boeing 787-9 Dreamliner",
        verifiedWifi: "Panasonic",
      });
    }
    const { status, text } = await bodyOf(createApp(db), "/fleet/787", UNITED);
    expect(status).toBe(200);
    const main = mainOf(text);
    expect(plain(main)).toMatch(/Not yet: 0 of 6\./);
    expect(main).not.toContain('id="type-free-link"');
    expect(main).not.toContain("check-your-flight");
    expect(link(main, "type-check-link")).toEqual(["/check-flight", "Check your flight →"]);
    db.close();
  });
});

describe("other sites' fleet pages", () => {
  test.each(OTHER_FLEET_SITES.map((s) => [s.canonicalHost]))(
    "%s: no line, and a description that leads with a count only where its header's one sentence does",
    async (host) => {
      const { status, text } = await bodyOf(app, "/fleet", host);
      expect(status).toBe(200);
      expect(text).not.toContain("fleet-free-link");
      expect(text).not.toContain("fleet-check-link");
      const dek = dekOf(text);
      const description = metaDescription(text);
      if (/^As of /.test(dek)) {
        expect(description.startsWith(`${dek} `)).toBe(true);
      } else {
        expect(description).toMatch(
          /^Every .+ by type and tail, with its Wi-Fi provider and whether it has Starlink\.$/
        );
      }
    }
  );

  test("Alaska's type pages carry no line", async () => {
    const host = SITES.alaska.canonicalHost;
    const { text } = await bodyOf(app, "/fleet", host);
    const slugs = [
      ...new Set([...text.matchAll(/href="\/fleet\/([a-z0-9-]+)"/g)].map((m) => m[1])),
    ];
    let served = 0;
    for (const slug of slugs) {
      const page = await bodyOf(app, `/fleet/${slug}`, host);
      if (page.status !== 200 || !page.text.includes('id="answer"')) continue;
      served++;
      expect(page.text, slug).not.toContain("type-free-link");
      expect(page.text, slug).not.toContain("type-check-link");
      expect(page.text, slug).not.toContain("check-your-flight");
    }
    expect(served).toBeGreaterThan(0);
  });
});
