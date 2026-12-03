/**
 * An airline home on a phone: the flight form is drawn straight after the
 * dated answer sentence, so a first screen holds the whole form. Only the
 * drawing order differs: the HTML keeps heading, answer, dek, then the form,
 * and from `sm` up the page is laid out as before. Shapes, not counts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const PHONE_FIRST = "max-sm:-order-2";
const PHONE_SECOND = "max-sm:-order-1";
const airlineSites = Object.values(SITES).filter((s) => s.features.checkFlightPage);

describe("an airline home's flight form on a phone", () => {
  test.each(airlineSites.map((s) => [s.canonicalHost]))(
    "%s: heading and answer first, the form second, by drawing order alone",
    async (host) => {
      const { status, text } = await bodyOf(app, "/", host);
      expect(status).toBe(200);
      const main = text.slice(text.indexOf("<main"), text.indexOf("</main>"));
      const header = main.match(/<header class="([^"]*)">([\s\S]*?)<\/header>/);
      expect(header?.[1].split(" ")).toContain(PHONE_FIRST);
      expect(header?.[2]).toContain("<h1");
      // The header holds the heading and, where a site has them, the answer
      // sentence and its one-line note: never the dek, and no form.
      const note = header?.[2].includes('id="home-free-link"') ? 1 : 0;
      expect(header?.[2].match(/<p[ >]/g)?.length ?? 0).toBeLessThanOrEqual(1 + note);
      expect(header?.[2]).not.toContain("<form");

      const headerEnd = main.indexOf("</header>");
      const wrapper = main.indexOf(`<div class="${PHONE_SECOND}">`);
      const form = main.indexOf('id="home-flight-search"');
      expect(wrapper).toBeGreaterThan(headerEnd);
      expect(form).toBeGreaterThan(wrapper);
      // The dek stays between them in the HTML, as a reader without styles meets it.
      expect(main.slice(headerEnd, wrapper)).toMatch(/<p class="[^"]*text-secondary[^"]*">/);
      // Nothing else on the page takes part in the reordering.
      expect(main.split(PHONE_FIRST).length).toBe(2);
      expect(main.split(PHONE_SECOND).length).toBe(2);
    }
  );

  test("the hub's home, which has no such form, is not reordered", async () => {
    const hub = Object.values(SITES).find((s) => !s.features.checkFlightPage && s.live);
    expect(hub).toBeDefined();
    const { text } = await bodyOf(app, "/", hub?.canonicalHost ?? "");
    expect(text).not.toContain(PHONE_FIRST);
    expect(text).not.toContain(PHONE_SECOND);
  });
});

describe("United's home says whether it is free and links the fleet above the form", () => {
  const UNITED = SITES.united.canonicalHost;
  const headerOf = (text: string) => {
    const main = text.slice(text.indexOf("<main"), text.indexOf("</main>"));
    return main.match(/<header class="[^"]*">([\s\S]*?)<\/header>/)?.[1] ?? "";
  };
  const linkText = (html: string, id: string) =>
    html
      .match(new RegExp(`<a id="${id}" href="([^"]+)"[^>]*>([\\s\\S]*?)</a>`))
      ?.slice(1)
      .map((part) => part.replace(/<!-- -->/g, ""));

  test("one line after the answer sentence: the programme it is free for, then the fleet", async () => {
    const { text } = await bodyOf(app, "/", UNITED);
    const header = headerOf(text);
    const programme = AIRLINES.UA.freeForMembersOf;
    expect(programme).toBeTruthy();
    expect(linkText(header, "home-free-link")).toEqual([
      "/is-starlink-free",
      `Free for ${programme} members`,
    ]);
    expect(linkText(header, "home-fleet-link")?.[0]).toBe("/fleet");
    // After the dated sentence, which stays the first paragraph and one sentence.
    const paragraphs = header.match(/<p[ >][\s\S]*?<\/p>/g) ?? [];
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]).not.toContain("<a ");
    expect(paragraphs[1]).toContain('id="home-free-link"');
    // Both pages it points at answer on this host.
    for (const path of ["/is-starlink-free", "/fleet"]) {
      expect((await bodyOf(app, path, UNITED)).status).toBe(200);
    }
  });

  test("the programme named is the one the page's own FAQ names", async () => {
    const { text } = await bodyOf(app, "/", UNITED);
    const faq = text.slice(text.indexOf('id="faq"'));
    expect(faq).toContain(`free for ${AIRLINES.UA.freeForMembersOf} members`);
  });

  test("no other home carries the line", async () => {
    for (const site of Object.values(SITES)) {
      if (site === SITES.united) continue;
      const { text } = await bodyOf(app, "/", site.canonicalHost);
      expect(text).not.toContain('id="home-free-link"');
      expect(text).not.toContain('id="home-fleet-link"');
    }
  });
});
