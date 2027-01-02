/**
 * Speeds others have published, shown until our passengers' own checks give a
 * figure: every entry carries a source and a date no later than today,
 * every figure a line prints is one its entry holds, and the line gives way
 * to our own figure once there is one. llms.txt gives assistants the same
 * answer the free page does, and so does MCP get_fleet_stats; our own median,
 * where shown, keeps the page's caveats. An airline's claim names the
 * aircraft it was made of wherever it prints.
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
import { SPEED_FIGURE_CAVEATS } from "../src/components/speed-figure";
import { longDate } from "../src/components/ui/format";
import type { Database } from "../src/database/database";
import { recordSpeedSample } from "../src/database/speed-samples";
import { createApp } from "../src/server/app";
import { FLEET_MIN_SAMPLES } from "../src/server/speed-check";
import { bodyOf, mcpReq, readableText, snapshotInMemory, toolText } from "./helpers";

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
    // Our own checks give no figure, so others' stand here.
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

  test("a claim names the aircraft it was made of wherever it prints", () => {
    const claims = PUBLISHED_SPEEDS.filter((p) => p.kind === "claim");
    expect(claims.length).toBeGreaterThan(0);
    const answer = publishedSpeedsAnswer("UA") as string;
    for (const p of claims) {
      expect(p.context.length).toBeGreaterThan(0);
      expect(publishedSpeedSentence(p)).toContain(p.context);
      if (p.airline === "UA") expect(answer).toContain(p.context);
    }
  });

  test("United's 250 Mbps is scoped to its regional aircraft", () => {
    const claim = publishedSpeeds("UA").find((p) => p.kind === "claim" && p.down.mbps === 250);
    expect(claim?.context).toContain("regional");
  });
});

/** `n` counted UA checks from seven planes over the last 25 days: enough
 * planes and days for the fleet gate, so `n` alone decides it. */
function seedSpeedChecks(db: Database, n: number) {
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < n; i++) {
    recordSpeedSample(
      db,
      {
        airline: "UA",
        tail: `N${600 + (i % 7)}SY`,
        family: "E175",
        ourAnswer: "yes",
        inGeofeed: true,
        device: "phone",
        downKbps: 20_000 + i * 1000,
        rttMs: 50 + i,
        downBytes: 2_000_000,
        downMs: 800,
      },
      now - i * 6 * 3600
    );
  }
}

/** The llms.txt line that answers how fast, or null. */
const speedLine = (text: string) =>
  text.split("\n").find((l) => l.startsWith('**"How fast is the Wi-Fi?"**')) ?? null;

describe("llms.txt says how fast", () => {
  test("United's guide gives others' figures, dated and credited, the speed check, and the page", async () => {
    const app = createApp(snapshotInMemory());
    const { status, text } = await bodyOf(app, "/llms.txt", UA);
    expect(status).toBe(200);
    const line = speedLine(text);
    expect(line).not.toBeNull();
    if (!line) return;
    expect(line).toContain(publishedSpeedsAnswer("UA") as string);
    expect(line).toContain("not this site's measurements");
    expect(line).toContain("opt-in speed check");
    expect(line).toContain(`https://${UA}/is-starlink-free#speed`);
    const speeds = publishedSpeeds("UA");
    for (const p of speeds) {
      expect(line).toContain(p.who);
      expect(line).toContain(longDate(p.date) as string);
    }
    const held = speeds.flatMap(figures);
    for (const n of mbpsIn(line)) expect(held).toContain(n);
    // One answer, not a list of keywords: one line.
    expect(text.split("\n").filter((l) => l.includes("How fast is the Wi-Fi")).length).toBe(1);
  });

  test("once our own figure passes its gate, the guide gives it in place of others'", async () => {
    const db = snapshotInMemory();
    seedSpeedChecks(db, FLEET_MIN_SAMPLES);
    const app = createApp(db, { speedFiguresFrom: 0 });
    const line = speedLine((await bodyOf(app, "/llms.txt", UA)).text);
    expect(line).not.toBeNull();
    expect(line).toContain(`${FLEET_MIN_SAMPLES} checks`);
    expect(line).toContain(SPEED_FIGURE_CAVEATS);
    expect(line).not.toContain("not this site's measurements");
    expect(line).not.toContain(publishedSpeedsAnswer("UA") as string);
    for (const p of publishedSpeeds("UA")) expect(line).not.toContain(longDate(p.date) as string);
    expect(line).toContain(`https://${UA}/is-starlink-free#speed`);
  });

  test("a site that holds no figure says nothing of speed", async () => {
    const app = createApp(snapshotInMemory());
    for (const site of Object.values(SITES)) {
      if (publishedSpeeds(site.scope).length > 0) continue;
      const { text } = await bodyOf(app, "/llms.txt", site.canonicalHost);
      expect(speedLine(text)).toBeNull();
    }
  });
});

/** get_fleet_stats' text on a host, through the app. */
async function fleetStats(app: ReturnType<typeof createApp>, host: string, query?: string) {
  const res = await app.dispatch(
    mcpReq(host, "tools/call", { name: "get_fleet_stats", arguments: {} }, { query })
  );
  return toolText(await res.json()).text;
}

const SPEED_HEAD = "**In-flight Wi-Fi speed**: ";
const speedPara = (text: string) =>
  text.split("\n\n").find((p) => p.startsWith(SPEED_HEAD)) ?? null;

describe("MCP get_fleet_stats says how fast", () => {
  test("United's answer gives others' figures, dated and credited, the speed check, and the page", async () => {
    const text = await fleetStats(createApp(snapshotInMemory()), UA);
    const para = speedPara(text);
    expect(para).not.toBeNull();
    if (!para) return;
    expect(para).toContain(publishedSpeedsAnswer("UA") as string);
    expect(para).toContain("not this site's measurements");
    expect(para).toContain("opt-in speed check");
    expect(para).toContain(`https://${UA}/is-starlink-free#speed`);
    const speeds = publishedSpeeds("UA");
    for (const p of speeds) {
      expect(para).toContain(p.who);
      expect(para).toContain(longDate(p.date) as string);
    }
    expect(para).toContain("on its Starlink-equipped regional aircraft");
    const held = speeds.flatMap(figures);
    for (const n of mbpsIn(para)) expect(held).toContain(n);
    // One passage, and the same answer llms.txt gives.
    expect(text.split(SPEED_HEAD).length).toBe(2);
    const llms = speedLine((await bodyOf(createApp(snapshotInMemory()), "/llms.txt", UA)).text);
    expect(llms?.split(" → ")[1]).toBe(para.slice(SPEED_HEAD.length));
  });

  test("one check short of the gate still gives others' figures; at the gate, our median with its caveats", async () => {
    const below = snapshotInMemory();
    seedSpeedChecks(below, FLEET_MIN_SAMPLES - 1);
    const under = speedPara(await fleetStats(createApp(below, { speedFiguresFrom: 0 }), UA));
    expect(under).toContain(publishedSpeedsAnswer("UA") as string);
    expect(under).not.toContain(SPEED_FIGURE_CAVEATS);

    const at = snapshotInMemory();
    seedSpeedChecks(at, FLEET_MIN_SAMPLES);
    const ours = speedPara(await fleetStats(createApp(at, { speedFiguresFrom: 0 }), UA));
    expect(ours).not.toBeNull();
    expect(ours).toContain(`${FLEET_MIN_SAMPLES} checks`);
    expect(ours).toContain(SPEED_FIGURE_CAVEATS);
    expect(ours).not.toContain("not this site's measurements");
    expect(ours).not.toContain(publishedSpeedsAnswer("UA") as string);
    expect(ours).toContain(`https://${UA}/is-starlink-free#speed`);
  });

  test("an airline with no figure of its own or others' gets no passage", async () => {
    const db = snapshotInMemory();
    seedSpeedChecks(db, FLEET_MIN_SAMPLES);
    const app = createApp(db, { speedFiguresFrom: 0 });
    for (const site of Object.values(SITES)) {
      if (site.scope === "UA" || site.scope === "ALL") continue;
      const text = await fleetStats(app, site.canonicalHost);
      expect(text).not.toContain(SPEED_HEAD);
      expect(text).not.toContain("Mbps");
    }
    // The hub's own answer is per airline, with no passage.
    expect(await fleetStats(app, SITES.airline.canonicalHost)).not.toContain(SPEED_HEAD);
  });

  test("the speed check is this site's on United's host, and named by United's site anywhere else", async () => {
    const app = createApp(snapshotInMemory());
    const own = speedPara(await fleetStats(app, UA));
    expect(own).toContain("this site's opt-in speed check");
    expect(own).toContain("no figure is published from it");
    expect(own).not.toContain(`speed check on ${UA}`);

    // The box shows only on United's site, so a reader on the hub or another
    // airline's site is sent there, not told it is "this site's".
    const elsewhere = [SITES.airline.canonicalHost, SITES.alaska.canonicalHost];
    for (const host of elsewhere) {
      const para = speedPara(await fleetStats(app, host, "?scope=UA"));
      expect(para).not.toBeNull();
      expect(para).toContain(`opt-in speed check on ${UA}`);
      expect(para).toContain("no figure is published from it");
      expect(para).not.toContain("this site's opt-in");
      expect(para).toContain(`https://${UA}/is-starlink-free#speed`);
      expect(para).toContain(publishedSpeedsAnswer("UA") as string);
    }
    // Only the check's wording moves: the rest of the passage is United's own.
    const hub = speedPara(await fleetStats(app, SITES.airline.canonicalHost, "?scope=UA"));
    const headOf = (p: string | null) => p?.split(" Passengers on a ")[0];
    expect(headOf(hub)).toBe(headOf(own));
  });
});
