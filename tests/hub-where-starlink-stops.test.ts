/**
 * Where Starlink stops in flight: the hub home's answer and the side note on
 * Korean Air's page rest on the same report, and the note leads no flight
 * answer. Delta's answer beside it names the system Delta's own page names.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { allFaqEntries } from "../src/airlines/content";
import { content as hub } from "../src/airlines/content/hub";
import { SITES } from "../src/airlines/registry";
import { factsBySlug } from "../src/airlines/rollout-facts";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const HUB = SITES.airline.canonicalHost;
const Q = "Where doesn't Starlink work in flight?";
const note = factsBySlug("korean-air")?.facts.find((f) => f.sideNote && f.brands?.includes("KE"));
if (!note) throw new Error("no side note on Korean Air: nothing is tested");

let home: string;
let page: string;

beforeAll(async () => {
  const app = createApp(openSnapshot());
  home = (await bodyOf(app, "/", HUB)).text;
  page = (await bodyOf(app, "/airlines/korean-air", HUB)).text;
});

const answers = (): Array<{ name: string; acceptedAnswer: { text: string } }> =>
  [...home.matchAll(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/gs)]
    .map((m) => JSON.parse(m[1]))
    .find((d) => d["@type"] === "FAQPage").mainEntity;

describe("where Starlink stops in flight", () => {
  test("the home page answers it once, with both sources linked, in its data too", () => {
    expect(allFaqEntries(hub).filter((e) => e.q === Q)).toHaveLength(1);
    expect(home).toContain(`href="${note.source.url}"`);
    expect(home).toContain('href="https://pulse.internetsociety.org/');
    const said = answers().filter((a) => a.name === Q);
    expect(said).toHaveLength(1);
    expect(said[0].acceptedAnswer.text).toContain("India and Pakistan");
    expect(said[0].acceptedAnswer.text).toContain("Korean Air");
    // British Airways' list rests on the fact its own page carries.
    const ba = factsBySlug("iag")?.facts.find((f) => f.sideNote && f.brands?.includes("BA"));
    for (const place of ["China", "Russia", "North Korea"]) expect(ba?.fact).toContain(place);
  });

  test("Korean Air's page shows the note whole, above the fold of earlier rows", () => {
    const at = page.indexOf(`href="${note.source.url}"`);
    expect(at).toBeGreaterThan(0);
    const fold = page.indexOf("data-earlier-facts");
    if (fold > 0) expect(at).toBeLessThan(fold);
  });

  test("no flight answer leads with it", () => {
    for (const fn of ["KE907", "OZ521"]) {
      const info = untrackedAirlineInfo(fn);
      expect(info?.fact, fn).toBeTruthy();
      expect(info?.fact, fn).not.toBe(note.fact);
      expect(info?.summary, fn).not.toContain(note.fact);
    }
  });

  test("Delta's answer names the system its own page names", () => {
    const system = factsBySlug("delta")?.statusLabel.replace(/^Chose /, "");
    const said = answers().find((a) => a.name === "Does Delta have Starlink?");
    expect(said?.acceptedAnswer.text).toContain(`Delta chose ${system}`);
  });
});
