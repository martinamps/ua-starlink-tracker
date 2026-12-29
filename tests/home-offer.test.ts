/**
 * United's homepage says what it does in one wording: the <title>, the H1 and
 * the WebPage's name in the structured data. Google showed the H1 in place of
 * the <title> while the two disagreed.
 */
import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES, enabledAirlines, liveAirlineSites } from "../src/airlines/registry";
import { homeOffer } from "../src/components/home/headline";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot, snapshotInMemory } from "./helpers";

const UNITED = SITES.united.canonicalHost;

const plain = (html: string) =>
  html
    .replace(/<!-- -->/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&");

function headOf(html: string) {
  const blocks = [...html.matchAll(/<script type="application\/ld\+json">([^<]*)<\/script>/g)].map(
    (m) => JSON.parse(m[1])
  );
  return {
    title: plain(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? ""),
    h1: plain(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? ""),
    webPage: blocks.find((b) => b["@type"] === "WebPage"),
    description: plain(html.match(/<meta name="description" content="([^"]*)"/)?.[1] ?? ""),
  };
}

describe("United's homepage offer", () => {
  test.each([
    [803, "Any Flight, Any Date · 803 Planes"],
    [1003, "Any Flight, Any Date · 1,003 Planes"],
    [0, "Any Flight, Any Date"],
  ])("a count of %d reads whole inside a title's 60 characters", (n, line) => {
    const offer = homeOffer(AIRLINES.UA, n);
    expect(offer?.line).toBe(line);
    expect(`${offer?.name}: ${offer?.line}`.length).toBeLessThanOrEqual(60);
  });

  test("no other airline has one", () => {
    for (const cfg of enabledAirlines().filter((a) => a.code !== "UA")) {
      expect(homeOffer(cfg, 803)).toBeNull();
    }
  });
});

describe("the wording on the served page", () => {
  let snapshot: Database;
  let empty: Database;
  beforeAll(() => {
    snapshot = openSnapshot();
    empty = snapshotInMemory();
    empty.run("DELETE FROM starlink_planes WHERE airline = 'UA'");
    empty.run("DELETE FROM united_fleet WHERE airline = 'UA'");
    empty.run("DELETE FROM meta WHERE key LIKE 'UA:%'");
  });
  afterAll(() => {
    snapshot.close();
    empty.close();
  });

  test("title, heading and structured data say the same", async () => {
    const { status, text } = await bodyOf(createApp(snapshot), "/", UNITED);
    expect(status).toBe(200);
    const { title, h1, webPage } = headOf(text);
    expect(title).toMatch(/^United Starlink Tracker: Any Flight, Any Date · [\d,]+ Planes$/);
    expect(webPage.name).toBe(title);
    // The heading may go on to say what the count is made of.
    expect(h1 === title || h1.startsWith(`${title}: `)).toBe(true);
  });

  test("with nothing counted they still agree, and state no zero", async () => {
    const { status, text } = await bodyOf(createApp(empty), "/", UNITED);
    expect(status).toBe(200);
    const { title, h1, webPage, description } = headOf(text);
    expect(title).toBe("United Starlink Tracker: Any Flight, Any Date");
    expect(h1).toBe(title);
    expect(webPage.name).toBe(title);
    expect(webPage.description).toBe(description);
  });

  test("the other sites' homepages don't take it", async () => {
    const app = createApp(snapshot);
    const others = [SITES.airline, ...liveAirlineSites().map((s) => s.site)].filter(
      (s) => s.canonicalHost !== UNITED
    );
    for (const site of others) {
      const { text } = await bodyOf(app, "/", site.canonicalHost);
      expect(text).not.toContain("Any Flight, Any Date");
    }
  });
});
