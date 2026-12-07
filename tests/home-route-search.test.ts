/**
 * The From/To search on United's homepage: the planner's own boxes under the
 * flight form, sending the two fields the planner reads to the planner's
 * address. Shapes only, against the snapshot.
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot } from "./helpers";

const UA = SITES.united.canonicalHost;
const AS_HOST = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;

let db: Database;
let app: ReturnType<typeof createApp>;
let home: string;
let planner: string;

beforeAll(async () => {
  db = openSnapshot();
  app = createApp(db);
  home = (await bodyOf(app, "/", UA)).text;
  planner = (await bodyOf(app, "/route-planner", UA)).text;
});
afterAll(() => db.close());

const formOf = (html: string, id: string) =>
  html.match(new RegExp(`<form id="${id}"[\\s\\S]*?</form>`))?.[0] ?? "";
const openTag = (form: string) => form.slice(0, form.indexOf(">") + 1);
const attr = (tag: string, name: string) => tag.match(new RegExp(` ${name}="([^"]*)"`))?.[1];
const inputs = (form: string) => form.match(/<input [^>]*>/g) ?? [];

describe("United's homepage route search", () => {
  test("with no script it sends origin and destination to the planner's address", () => {
    const form = formOf(home, "home-route-search");
    expect(form).not.toBe("");
    const tag = openTag(form);
    expect(attr(tag, "action")).toBe("/route-planner");
    expect((attr(tag, "method") ?? "GET").toUpperCase()).toBe("GET");
    // Nothing but the two airports goes in the address.
    expect(inputs(form).map((i) => attr(i, "name"))).toEqual(["origin", "destination"]);
    expect(form).toContain('type="submit"');
    // The address the form builds is one the planner serves, and its script reads.
    const source = readFileSync(join(import.meta.dir, "../src/client/route-planner.ts"), "utf8");
    expect(source).toContain('params.get("origin") && params.get("destination")');
  });

  test("its boxes are the planner's: same fields, same lazy names file, same airport order", () => {
    const search = formOf(home, "home-route-search");
    const own = formOf(planner, "route-form");
    const [searchTag, ownTag] = [openTag(search), openTag(own)];
    expect(attr(searchTag, "data-picker-src")).toBeTruthy();
    expect(attr(searchTag, "data-picker-src")).toBe(attr(ownTag, "data-picker-src"));
    expect(attr(searchTag, "data-busy-airports")).toBe(attr(ownTag, "data-busy-airports"));
    const textBoxes = (form: string) => inputs(form).filter((i) => attr(i, "type") === "text");
    for (const [i, box] of textBoxes(search).entries()) {
      const theirs = textBoxes(own)[i];
      for (const name of ["name", "maxLength", "autoComplete"]) {
        expect(attr(box, name), name).toBe(attr(theirs, name));
      }
      expect(box).toContain("required");
      // What the names script looks up beside each box.
      const id = attr(box, "id");
      expect(search).toContain(`id="${id}-hint"`);
      expect(search).toContain(`id="${id}-list"`);
      expect(search).toContain(`for="${id}"`);
    }
    expect(search).toContain('id="airport-status"');
  });

  test("it replaces the text link, under the flight form, and loads no names file itself", () => {
    expect(home).not.toContain('id="home-route-board-link"');
    expect(home).not.toContain("Or see which flights on a route have Starlink");
    expect(home.indexOf('id="home-flight-search"')).toBeGreaterThan(-1);
    expect(home.indexOf('id="home-flight-search"')).toBeLessThan(
      home.indexOf('id="home-route-search"')
    );
    const scripts = home.match(/<script [^>]*src="[^"]*"[^>]*>/g) ?? [];
    expect(scripts.some((s) => s.includes("/static/home-route-search."))).toBe(true);
    expect(scripts.some((s) => s.includes("airport-picker"))).toBe(false);
    for (const s of scripts.filter((s) => s.includes("/static/"))) expect(s).toContain("defer");
  });

  test("other homepages keep what they had", async () => {
    const alaska = (await bodyOf(app, "/", AS_HOST)).text;
    expect(alaska).toContain('id="home-route-board-link"');
    for (const other of [alaska, (await bodyOf(app, "/", HUB)).text]) {
      expect(other).not.toContain('id="home-route-search"');
      expect(other).not.toContain("/static/home-route-search.");
    }
  });
});
