/**
 * Speeds others have published, shown until our passengers' own checks pass
 * their gates: every entry carries a source and a date no later than today,
 * every figure a line prints is one its entry holds, and the line gives way
 * to our own figure once there is one.
 */
import { describe, expect, test } from "bun:test";
import React from "react";
import ReactDOMServer from "react-dom/server";
import { allFaqEntries, getContent } from "../src/airlines/content";
import { PUBLISHED_SPEEDS, publishedSpeeds } from "../src/airlines/published-speeds";
import { SITES, siteTenant } from "../src/airlines/registry";
import IsStarlinkFreePage from "../src/components/is-starlink-free-page";
import {
  PublishedSpeedsNote,
  publishedSpeedSentence,
  publishedSpeedsAnswer,
} from "../src/components/published-speeds";
import { longDate } from "../src/components/ui/format";
import { createApp } from "../src/server/app";
import { bodyOf, readableText, snapshotInMemory } from "./helpers";

const UA = SITES.united.canonicalHost;
const render = (el: React.ReactElement) => readableText(ReactDOMServer.renderToStaticMarkup(el));
const figures = (p: (typeof PUBLISHED_SPEEDS)[number]) =>
  [p.down.mbps, p.up?.mbps].filter((n): n is number => n !== undefined);
const mbpsIn = (text: string) =>
  [...text.matchAll(/([\d,.]+) Mbps/g)].map((m) => Number(m[1].replace(/,/g, "")));

describe("published speeds", () => {
  test("every entry has a source, a date, and no date after today", () => {
    expect(PUBLISHED_SPEEDS.length).toBeGreaterThan(0);
    const today = new Date().toISOString().slice(0, 10);
    for (const p of PUBLISHED_SPEEDS) {
      expect(p.who.length).toBeGreaterThan(0);
      expect(p.source.label.length).toBeGreaterThan(0);
      const url = new URL(p.source.url);
      expect(url.protocol).toBe("https:");
      expect(p.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(`${p.date}T00:00:00Z`))).toBe(false);
      expect(new Date(`${p.date}T00:00:00Z`).toISOString().slice(0, 10)).toBe(p.date);
      expect(p.date <= today).toBe(true);
      for (const n of figures(p)) expect(n).toBeGreaterThan(0);
    }
  });

  test("no source is a page United runs", () => {
    for (const p of PUBLISHED_SPEEDS) {
      const host = new URL(p.source.url).hostname;
      expect(host.endsWith("united.com")).toBe(false);
    }
  });

  test("a figure that reached us through another publisher names that publisher", () => {
    for (const p of PUBLISHED_SPEEDS) {
      if (p.source.reportedBy) expect(p.source.label).toContain(p.source.reportedBy);
    }
  });

  test("each line credits its source and prints only its own figures", () => {
    for (const p of PUBLISHED_SPEEDS) {
      const line = publishedSpeedSentence(p);
      expect(line.startsWith(p.who)).toBe(true);
      const printed = mbpsIn(line);
      expect(printed.length).toBeGreaterThan(0);
      for (const n of printed) expect(figures(p)).toContain(n);
    }
  });

  test("the note shows each entry's date and link, labelled as others' figures", () => {
    const speeds = publishedSpeeds("UA");
    expect(speeds.length).toBeGreaterThanOrEqual(2);
    const html = ReactDOMServer.renderToStaticMarkup(
      React.createElement(PublishedSpeedsNote, { code: "UA" })
    );
    const text = readableText(html);
    expect(text).toContain("not our measurements");
    for (const p of speeds) {
      expect(html).toContain(`href="${p.source.url}"`);
      expect(html).toContain(`dateTime="${p.date}"`);
      expect(text).toContain(longDate(p.date) as string);
    }
    const dates = speeds.map((p) => p.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  test("an airline with none held shows nothing", () => {
    expect(publishedSpeeds("ZZ")).toEqual([]);
    expect(publishedSpeedsAnswer("ZZ")).toBeNull();
    expect(render(React.createElement(PublishedSpeedsNote, { code: "ZZ" }))).toBe("");
  });

  test("the free page shows them while our figure is gated, and ours once it passes", () => {
    const props = { site: SITES.united, starlinkCount: 1, totalCount: 2 };
    const gated = ReactDOMServer.renderToStaticMarkup(
      React.createElement(IsStarlinkFreePage, { ...props, speed: null })
    );
    expect(gated).toContain('id="published-speeds"');
    const shown = ReactDOMServer.renderToStaticMarkup(
      React.createElement(IsStarlinkFreePage, {
        ...props,
        speed: { samples: 120, planes: 9, downMbps: 90, rttMs: 80, from: 1.7e9, to: 1.7e9 + 864e3 },
      })
    );
    expect(shown).not.toContain('id="published-speeds"');
    expect(shown).toContain('id="onboard-speed"');
  });

  test("the live free page and home FAQ answer how fast, with sources and dates", async () => {
    const app = createApp(snapshotInMemory());
    const { status, text: free } = await bodyOf(app, "/is-starlink-free", UA);
    expect(status).toBe(200);
    expect(free).toContain('id="speed"');
    // The snapshot holds no speed checks, so its figure is gated.
    expect(free).toContain('id="published-speeds"');

    const q = "How fast is Starlink Wi-Fi on United?";
    const entry = allFaqEntries(getContent(siteTenant(SITES.united))).find((e) => e.q === q);
    expect(entry).toBeDefined();
    const home = readableText((await bodyOf(app, "/", UA)).text);
    expect(home).toContain(q);
    const answer = publishedSpeedsAnswer("UA") as string;
    expect(answer.split(/(?<=\.) (?=[A-Z])/).length).toBeLessThanOrEqual(2);
    for (const p of publishedSpeeds("UA")) {
      expect(answer).toContain(p.who);
      expect(answer).toContain(longDate(p.date) as string);
    }
  });
});
