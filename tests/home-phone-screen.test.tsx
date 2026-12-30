/**
 * United's home on a phone: one menu row, the count, the date beside Check.
 * Each saving is phone-only CSS; these hold that nothing left the HTML.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES, liveAirlineSites } from "../src/airlines/registry";
import { FlightSearchForm } from "../src/components/flight-search-form";
import { primaryNavLinks } from "../src/components/layout";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const primaryNav = (html: string) =>
  html.match(/<nav[^>]*aria-label="Primary"[^>]*>[\s\S]*?<\/nav>/)?.[0] ?? "";

describe("home's first phone screen", () => {
  test("every site's menu keeps all its links, and only a long one scrolls", async () => {
    const app = createApp(openSnapshot());
    for (const site of [SITES.airline, ...liveAirlineSites().map((s) => s.site)]) {
      const { status, text } = await bodyOf(app, "/", site.canonicalHost);
      if (status !== 200) continue;
      const nav = primaryNav(text);
      const links = primaryNavLinks(site);
      for (const l of links) expect(nav).toContain(`href="${l.href}"`);
      expect(nav.includes("max-sm:overflow-x-auto")).toBe(links.length > 3);
    }
  });

  test("United's panel shows its count and total on a phone too", async () => {
    const app = createApp(openSnapshot());
    const { status, text } = await bodyOf(app, "/", SITES.united.canonicalHost);
    expect(status).toBe(200);
    const stat = text.match(/<div id="starlink-stat">([\s\S]*?)<\/div>/)?.[1] ?? "";
    // The heading gives the count without its total, so nothing here is an echo.
    expect(stat).not.toContain("sr-only");
    expect(stat).toMatch(/United aircraft in the rollout/);
  });

  test("the date pairs with Check unless another field joins them", () => {
    const form = (extra?: boolean, mode?: "report") =>
      renderToStaticMarkup(
        FlightSearchForm({
          site: SITES.united,
          id: "f",
          mode,
          withScript: false,
          extra: extra ? <select name="x" /> : undefined,
        })
      );
    expect(form()).toContain("flex-wrap items-end");
    expect(form(true)).toContain("flex-col");
    expect(form(false, "report")).toContain("flex-col");
  });
});
