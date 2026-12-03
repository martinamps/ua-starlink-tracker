/**
 * Alaska's home, as a search arrival meets it: the lines under the heading say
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
  test("the heading's own lines say who gets it free, once, before the flight form", async () => {
    const { status, text } = await bodyOf(app, "/", ALASKA);
    expect(status).toBe(200);
    const main = text.slice(text.indexOf("<main"));
    // In the header, which a phone draws above the form: the paragraph under
    // it is drawn after the form there.
    const lower = (html: string) =>
      readableText(html)
        .replace(/<!-- -->/g, "")
        .toLowerCase();
    const terms = `free for ${AIRLINES.AS.freeForMembersOf} members`.toLowerCase();
    expect(lower(main.slice(0, main.indexOf("</header>")))).toContain(terms);
    // And once: the paragraph leaves it to the line above.
    const aboveForm = lower(main.slice(0, main.indexOf('id="home-flight-search"')));
    expect(aboveForm.split(terms).length).toBe(2);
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
