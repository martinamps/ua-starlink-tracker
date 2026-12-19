/**
 * A line that says when an answer firms is true for the airline it is shown
 * for. United's check reads the Wi-Fi of the aircraft United assigns, which
 * our flight source shows about 2 days out; Qatar's answers read the type its
 * schedule publishes about 6 days out; every other airline's aircraft is the
 * one our source shows, and no line names that airline as assigning it then
 * or calls its answer firm then (the how-to-check page's rule).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tenantCopy } from "../src/airlines/aircraft-pages";
import {
  type AircraftTiming,
  answerFromLine,
  checkAgainNote,
  notYetKnownNote,
  undatedLine,
} from "../src/airlines/aircraft-timing";
import {
  type AirlineConfig,
  SITES,
  type SiteConfig,
  enabledAirlines,
  siteAirline,
  verifierReadsWifi,
} from "../src/airlines/registry";
import { aircraftTiming } from "../src/api/check-flight-core";
import { QATAR_PUBLISHED_DAYS_FORWARD } from "../src/api/qatar-status";
import { type CheckFlightBody, forecastNote } from "../src/client/flight-answer";
import { plainWords } from "../src/client/flight-search";
import { answerContext } from "../src/components/check-flight-page";
import { createApp } from "../src/server/app";
import { openSnapshot, readableText, req } from "./helpers";

/** Every sentence a page or card can print about when the answer firms. */
function timingLines(t: AircraftTiming, name: string): string[] {
  return [
    answerFromLine(t, name),
    undatedLine(t, name),
    checkAgainNote(t, name, 30),
    checkAgainNote(t, name, 1),
    notYetKnownNote(t, name),
  ];
}

/** A firm time, or the airline named as the one assigning the aircraft. */
function claimsFirmTime(text: string, cfg: AirlineConfig): string | null {
  for (const name of [cfg.name, cfg.shortName]) {
    if (text.includes(`${name} assigns`)) return `${name} assigns`;
  }
  const firm = text.match(/[^.]*\bfirm\b[^.]*\bdays?\b[^.]*\.|[^.]*\bdays?\b[^.]*\bfirm\b[^.]*\./);
  return firm ? firm[0].trim() : null;
}

describe("who names the aircraft, and when", () => {
  test("United's check reads the Wi-Fi; Qatar reads its schedule; the rest our source", () => {
    for (const cfg of enabledAirlines()) {
      const t = aircraftTiming(cfg);
      if (cfg.code === "QR") {
        expect(t).toEqual({ by: "schedule", days: QATAR_PUBLISHED_DAYS_FORWARD });
      } else {
        expect(t.by).toBe(verifierReadsWifi(cfg) ? "airline" : "source");
        expect(t.days).toBe(2);
      }
    }
  });

  test("only an airline whose check reads the Wi-Fi is told a firm time", () => {
    for (const cfg of enabledAirlines()) {
      const lines = timingLines(aircraftTiming(cfg), cfg.name);
      for (const line of lines) {
        if (verifierReadsWifi(cfg)) continue;
        expect({ airline: cfg.code, claim: claimsFirmTime(line, cfg) }).toEqual({
          airline: cfg.code,
          claim: null,
        });
      }
    }
  });

  test("United's lines are the ones it always had", () => {
    const t = aircraftTiming(siteAirline(SITES.united));
    expect(answerFromLine(t, "United Airlines")).toBe(
      "United Airlines assigns the aircraft about 2 days before departure, and the answer then comes from that aircraft."
    );
    expect(undatedLine(t, "United Airlines")).toBe(
      "A firm answer comes about 2 days before departure, once the aircraft is assigned."
    );
    expect(checkAgainNote(t, "United Airlines", 10)).toBe(
      "United Airlines assigns aircraft about 2 days before departure. Check again then for a firm answer."
    );
    expect(notYetKnownNote(t, "United Airlines")).toBe(
      "Aircraft assignment not yet published — United Airlines assigns aircraft ~2 days before departure."
    );
  });

  test("Qatar's lines give its schedule's days and never our source's 2", () => {
    const t = aircraftTiming(siteAirline(SITES.qatar));
    const lines = timingLines(t, "Qatar Airways");
    for (const line of [...lines.slice(0, 3), lines[4]]) {
      expect(line).toContain(`about ${QATAR_PUBLISHED_DAYS_FORWARD} days before departure`);
      expect(line).toContain("aircraft type");
      expect(line).not.toMatch(/\b2 days\b/);
    }
  });
});

describe("the card's closing sentence follows the site's airline", () => {
  const body = { hasStarlink: null, prediction: { probability: 0.4 } } as CheckFlightBody;
  const dated = (flightNumber: string) => ({
    flightNumber,
    date: "2099-01-01",
    daysOut: 30,
    body,
  });
  const note = (site: SiteConfig, fn: string) =>
    forecastNote(body, answerContext(site, dated(fn) as never));

  test("United's card names United as assigning the aircraft", () => {
    expect(note(SITES.united, "UA100")).toStartWith(
      "United Airlines assigns aircraft about 2 days"
    );
  });

  test("Alaska's and Hawaiian's cards say when we see it, and promise nothing firm", () => {
    for (const [site, fn] of [
      [SITES.alaska, "AS300"],
      [SITES.hawaiian, "HA11"],
    ] as const) {
      const text = note(site, fn);
      expect(text).toStartWith("We see the aircraft about 2 days before departure.");
      expect(claimsFirmTime(text, siteAirline(site))).toBeNull();
    }
  });

  test("Qatar's card gives the day its schedule names the type", () => {
    expect(note(SITES.qatar, "QR1")).toStartWith(
      `Qatar Airways publishes the aircraft type about ${QATAR_PUBLISHED_DAYS_FORWARD} days`
    );
  });

  test("a card built without a timing keeps United's sentence", () => {
    const ctx = { ...answerContext(SITES.united, dated("UA100") as never) };
    ctx.aircraftTiming = undefined;
    expect(forecastNote(body, ctx)).toStartWith("United Airlines assigns aircraft");
  });
});

describe("pages", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });
  afterAll(() => {
    app = undefined as never;
  });

  const text = async (path: string, host: string) => {
    const res = await app.dispatch(req(path, host));
    return { status: res.status, body: readableText(await res.text()).replace(/<!-- -->/g, "") };
  };

  /** A flight the site's sitemap lists, so the page carries its flight facts. */
  const listedFlight = async (site: SiteConfig) => {
    const { body } = await text("/sitemap.xml", site.canonicalHost);
    return body.match(/\/check-flight\/([A-Z0-9]+)</)?.[1] ?? null;
  };

  const flightSites = [SITES.united, SITES.alaska, SITES.hawaiian, SITES.qatar];

  for (const site of flightSites) {
    test(`${site.scope}: the flight page says truly when the answer firms`, async () => {
      const cfg = siteAirline(site);
      const fn = await listedFlight(site);
      expect(fn).not.toBeNull();
      const { status, body } = await text(`/check-flight/${fn}`, site.canonicalHost);
      expect(status).toBe(200);
      const plain = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      // The how-to answer always says when the dated answer reads its aircraft.
      expect(plain).toContain(answerFromLine(aircraftTiming(cfg), cfg.name));
      if (verifierReadsWifi(cfg)) {
        expect(plain).toContain(`${cfg.name} assigns the aircraft about 2 days before departure`);
        return;
      }
      expect(claimsFirmTime(plain, cfg)).toBeNull();
      if (cfg.code === "QR") expect(plain).not.toMatch(/about 2 days before departure/);
    });
  }

  test("Alaska's home answer says when we see the aircraft, not when Alaska assigns it", async () => {
    const { body } = await text("/", SITES.alaska.canonicalHost);
    expect(body).not.toContain("Alaska assigns");
    expect(body).toContain("Once we see the aircraft on your flight");
  });

  test("a far-off flight's API answer says truly when the aircraft is known", async () => {
    const date = new Date(Date.now() + 20 * 86400_000).toISOString().slice(0, 10);
    for (const [site, fn] of [
      [SITES.united, "UA1009"],
      [SITES.alaska, "AS300"],
      [SITES.hawaiian, "HA11"],
      [SITES.qatar, "QR701"],
    ] as const) {
      const cfg = siteAirline(site);
      const res = await app.dispatch(
        req(`/api/check-flight?flight_number=${fn}&date=${date}`, site.canonicalHost)
      );
      expect(res.status).toBe(200);
      const answer = (await res.json()) as { message?: string; reason?: string };
      const said = answer.message ?? answer.reason ?? "";
      if (verifierReadsWifi(cfg)) continue;
      expect({ airline: cfg.code, claim: claimsFirmTime(said, cfg) }).toEqual({
        airline: cfg.code,
        claim: null,
      });
      expect(said).not.toMatch(/\bare assigned\b|\bis assigned\b/);
    }
  });
});

describe("other lines", () => {
  test("the type pages' note names the airline as assigning only on United", () => {
    expect(tenantCopy("UA").swapNote).toContain("assigned 1–2 days before departure");
    expect(tenantCopy("AS").swapNote).not.toMatch(/assign/);
    expect(tenantCopy("AS").swapNote).toContain("We usually see the aircraft");
  });

  test("the hub's plain words for Hawaiian's no-schedule sentence say when we see the plane", () => {
    const said = plainWords(
      "Starlink on Hawaiian Airlines is determined by aircraft type — A330: Starlink (rollout complete). No aircraft schedule is on file for this flight on 2026-09-29 yet; we see the aircraft about 2 days before departure."
    );
    expect(said).toContain("we see the plane about two days before departure");
    expect(said).not.toMatch(/airlines assign/);
  });
});
