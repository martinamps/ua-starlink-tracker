/**
 * Alaska's home, as a search arrival meets it: the lines above the count say
 * whether it is free and which fleets are finished, the flight form says it
 * takes Hawaiian flights, and the free and Hawaiian answers are open on the
 * page. Shapes and places, not counts: the snapshot's data drifts.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { AIRLINES, SITES } from "../src/airlines/registry";
import { createApp } from "../src/server/app";
import { bodyOf, openSnapshot, readableText, sectionOf } from "./helpers";

let app: ReturnType<typeof createApp>;
beforeAll(() => {
  app = createApp(openSnapshot());
});

const ALASKA = SITES.alaska.canonicalHost;
const NOTE = 'id="home-flight-form-note"';

describe("Alaska's home for a search arrival", () => {
  test("the lines under the heading say who gets it free, before the flight form", async () => {
    const { status, text } = await bodyOf(app, "/", ALASKA);
    expect(status).toBe(200);
    const main = readableText(text.slice(text.indexOf("<main")));
    const terms = main.indexOf(`free for ${AIRLINES.AS.freeForMembersOf} members`);
    const form = main.indexOf('id="home-flight-search"');
    expect(terms).toBeGreaterThan(-1);
    expect(form).toBeGreaterThan(terms);
  });

  test("the flight form says it answers Hawaiian flights, inside the form's panel", async () => {
    const { text } = await bodyOf(app, "/", ALASKA);
    const form = text.indexOf('id="home-flight-search"');
    const note = text.indexOf(NOTE);
    const panel = text.indexOf('aria-label="Rollout progress"');
    expect(note).toBeGreaterThan(form);
    expect(note).toBeLessThan(panel);
    expect(text.slice(note, note + 400)).toMatch(/Hawaiian.*AS numbers/s);
    expect(text.split(NOTE).length).toBe(2);
  });

  test("no other live home carries Alaska's note", async () => {
    for (const site of Object.values(SITES)) {
      if (!site.live || site.canonicalHost === ALASKA) continue;
      const { text } = await bodyOf(app, "/", site.canonicalHost);
      expect(text).not.toContain(NOTE);
    }
  });

  test("the free and Hawaiian answers stand open in Quick answers, each once on the page", async () => {
    const { text } = await bodyOf(app, "/", ALASKA);
    const quick = readableText(sectionOf(text, "Quick answers"));
    const whole = readableText(text.slice(text.indexOf("<main"), text.indexOf("</main>")));
    for (const q of ["Is Alaska's Starlink Wi-Fi free?", "What about Hawaiian Airlines flights?"]) {
      expect(quick).toContain(q);
      expect(whole.split(q).length).toBe(2);
    }
    // The Hawaiian answer sends the reader to this site's own flight check.
    const hawaiian = sectionOf(text, "What about Hawaiian Airlines flights?");
    expect(hawaiian.slice(0, hawaiian.indexOf("</p>"))).toContain('href="/check-flight"');
  });
});
