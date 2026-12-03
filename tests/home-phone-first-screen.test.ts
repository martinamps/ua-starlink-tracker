/**
 * An airline home on a phone: the flight form is drawn straight after the
 * dated answer sentence, so a first screen holds the whole form. Only the
 * drawing order differs: the HTML keeps heading, answer, dek, then the form,
 * and from `sm` up the page is laid out as before. Shapes, not counts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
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
      // The header holds the heading and, where a site has one, the answer
      // sentence: never the dek, and no form.
      expect(header?.[2].match(/<p[ >]/g)?.length ?? 0).toBeLessThanOrEqual(1);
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
