/**
 * fleet_page.step, the server half: the words a fleet list's script sends for
 * the step a visit took from it, and the marks the page carries for that
 * script to find (src/client/fleet-steps.ts reads them in
 * src/client/entries/fleet.ts). What a real browser sends, and when, is
 * tests/fleet-steps-in-browser.test.ts.
 *
 * Pages are read on the snapshot, with what is asked for taken from the page
 * itself, so the checks hold whatever fleet it carries.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { COUNTERS, normalizeFleetStepWord } from "../src/observability/metrics";
import {
  ANSWER_LINE_SURFACES,
  FLEET_PARTS,
  FLEET_STEP_WORDS,
  HOME_STEP_WORDS,
  INSTALL_LOG_LIKELY_WORD,
  INSTALL_LOG_WORD,
  SCREEN_WIDTHS,
} from "../src/observability/view-words";
import { createApp } from "../src/server/app";
import { readViewLine } from "../src/server/view-count";
import { openSnapshot, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

describe("the words", () => {
  test("each step is a word and a screen width, filed under its action", () => {
    expect(readViewLine("flchip narrow")).toEqual({
      counter: COUNTERS.FLEET_PAGE_STEP,
      tags: { action: "chip", screen: "narrow" },
    });
    expect(readViewLine("flcheck wide")).toEqual({
      counter: COUNTERS.FLEET_PAGE_STEP,
      tags: { action: "check", screen: "wide" },
    });
    expect(readViewLine("flfree narrow")?.tags).toEqual({ action: "free", screen: "narrow" });
    expect(readViewLine("flfocus wide")?.tags).toEqual({ action: "focused", screen: "wide" });
    expect(readViewLine("flsent narrow")?.tags).toEqual({ action: "sent", screen: "narrow" });
    expect(readViewLine("flmiss wide")?.tags).toEqual({ action: "missed", screen: "wide" });
  });

  test("any other text is no count", () => {
    for (const bad of [
      "flchip",
      "flchip tall",
      "flchip narrow wide",
      "flchip  narrow",
      "Flchip narrow",
      "narrow flchip",
      "chip narrow",
      "missed wide",
      "fl narrow",
      "constructor narrow",
      "hasOwnProperty wide",
    ]) {
      expect(readViewLine(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, "", "chip", "constructor", "__proto__", "flchip "]) {
      expect(normalizeFleetStepWord(bad)).toBeNull();
    }
  });

  test("every line fits the beacon's sixteen bytes", () => {
    for (const word of Object.keys(FLEET_STEP_WORDS)) {
      for (const screen of SCREEN_WIDTHS) {
        expect(`${word} ${screen}`.length).toBeLessThanOrEqual(16);
      }
    }
  });

  test("no step word is a word another count already reads", () => {
    const others = new Set<string>([
      ...FLEET_PARTS,
      ...Object.keys(HOME_STEP_WORDS),
      ...Object.keys(ANSWER_LINE_SURFACES),
      INSTALL_LOG_WORD,
      INSTALL_LOG_LIKELY_WORD,
      "plan",
      "next",
      "ext",
      "replay",
    ]);
    for (const word of Object.keys(FLEET_STEP_WORDS)) {
      expect(others.has(word), word).toBe(false);
      expect(readViewLine(`${word} narrow`)?.counter).toBe(COUNTERS.FLEET_PAGE_STEP);
    }
    // And the fleet list's own view is still its own count.
    expect(readViewLine("fleet narrow")?.counter).toBe(COUNTERS.FLEET_PAGE_VIEW);
  });
});

describe("what the page carries for its script", () => {
  let db: Database;
  let app: ReturnType<typeof createApp>;
  const page = async (path: string, host = UA) => {
    const r = await app.dispatch(req(path, host));
    return { status: r.status, html: await r.text() };
  };
  /** The find box's answer paragraph or block, as served. */
  const resultTag = (html: string) =>
    html.match(/<(?:p|div)\b[^>]*\bid="fleet-search-result"[^>]*>/)?.[0] ?? null;

  beforeAll(() => {
    db = openSnapshot();
    app = createApp(db);
  });
  afterAll(() => db?.close());

  test("United's list: chips, both links of the answer line, the box, and its script", async () => {
    const { status, html } = await page("/fleet");
    expect(status).toBe(200);
    expect(html).toMatch(/<ul\b[^>]*\bid="fleet-types"/);
    expect(html).toMatch(/<a\b[^>]*\bid="fleet-check-link"[^>]*\bhref=/);
    expect(html).toMatch(/<a\b[^>]*\bid="fleet-free-link"[^>]*\bhref=/);
    expect(html).toMatch(/<section\b[^>]*\bid="find"[^>]*>\s*<div[^>]*>\s*<form\b/);
    expect(html).toMatch(/<input\b[^>]*\bname="q"/);
    expect(html).toMatch(/\/static\/fleet\.[a-z0-9]+\.js/);
    // No search, no answer to it.
    expect(resultTag(html)).toBeNull();
  });

  test("a search that matches nothing is marked; a list, a type's row and an empty box are not", async () => {
    const miss = await page("/fleet?q=ZZZZZZZZ");
    expect(miss.status).toBe(200);
    expect(resultTag(miss.html)).toContain("data-miss");

    const tooLong = await page(`/fleet?q=${"9".repeat(60)}`);
    expect(resultTag(tooLong.html)).toContain("data-miss");

    // An empty box looked for nothing: answered, never marked.
    const empty = resultTag((await page("/fleet?q=")).html);
    expect(empty).not.toBeNull();
    expect(empty).not.toContain("data-miss");

    // A model's number is its types (and a flight): a list to pick from.
    const list = resultTag((await page("/fleet?q=737")).html);
    expect(list).toStartWith("<div");
    expect(list).not.toContain("data-miss");

    // A word of a type's name: its pages listed, or its row pointed to.
    const max = resultTag((await page("/fleet?q=max")).html);
    expect(max).not.toBeNull();
    expect(max).not.toContain("data-miss");
  });

  test("a single match still leaves the list at once, so it carries no mark to send", async () => {
    const { html } = await page("/fleet");
    const tail = html.match(/id="t-(N[A-Z0-9]+)"/)?.[1];
    expect(tail).toBeDefined();
    const r = await app.dispatch(req(`/fleet?q=${tail}`, UA));
    expect(r.status).toBe(302);
  });

  test("Alaska's and the hub's lists carry the chips and the box; only United's the answer line", async () => {
    for (const host of [AS, HUB]) {
      const { status, html } = await page("/fleet", host);
      expect(status).toBe(200);
      expect(html).toMatch(/<input\b[^>]*\bname="q"/);
      expect(html).not.toContain('id="fleet-check-link"');
      expect(html).not.toContain('id="fleet-free-link"');
    }
  });
});
