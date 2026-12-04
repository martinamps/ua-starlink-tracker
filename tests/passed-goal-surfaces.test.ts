/**
 * Each surface that prints a dated fact prints, once the fact's goal day is
 * over, what is held on the goal since, and nothing before that day: the hub
 * lookup (JSON and its text), its browser card, the airline status tool, the
 * hub airline page, the hub timeline and a type page. Clocks either side of a
 * goal's last second; a fresh app at each, so no page cache carries a clock
 * over. The words checked are the facts file's own, so these assert that the
 * note appears and where, not what any airline said.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  type AircraftPageDef,
  aircraftPagesFor,
  aircraftTypeFaq,
  typeFactsFor,
} from "../src/airlines/aircraft-pages";
import { SITES } from "../src/airlines/registry";
import { untrackedAirlineInfo } from "../src/airlines/untracked-airline";
import { airlineInfoHtml } from "../src/client/flight-search";
import { createReaderFactory } from "../src/database/reader";
import { createApp } from "../src/server/app";
import type { AircraftTypePageData } from "../src/types";
import { mcpDirect, openSnapshot, readableText, req, toolText } from "./helpers";

const DEFAULT_NOTE = "A date named here has passed, and we hold no later word on it.";
const SAS_NOTE = "We hold no later statement from SAS that another aircraft type has Starlink.";
const BEFORE_TURN = "2026-12-31T23:59:59Z";
const AFTER_TURN = "2027-01-01T00:00:00Z";

afterEach(() => setSystemTime());

function at(iso: string) {
  setSystemTime(new Date(iso));
  const db = openSnapshot();
  return { app: createApp(db), factory: createReaderFactory(db) };
}

async function text(app: ReturnType<typeof createApp>, path: string, host: string) {
  const res = await app.dispatch(req(path, host, { headers: { Accept: "text/html" } }));
  expect(res.status, path).toBe(200);
  return readableText((await res.text()).replace(/<!-- -->/g, ""));
}

const hub = SITES.airline.canonicalHost;

describe("the hub lookup", () => {
  test("Lufthansa City Airlines: its 2026 plan gains the note at the year's turn, not before", () => {
    setSystemTime(new Date(BEFORE_TURN));
    const before = untrackedAirlineInfo("VL1234");
    expect(before?.fact).toContain("before the end of 2026");
    expect(before && "date_passed" in before).toBe(false);
    expect(before?.summary).not.toContain(DEFAULT_NOTE);

    setSystemTime(new Date(AFTER_TURN));
    const after = untrackedAirlineInfo("VL1234");
    expect(after?.fact).toBe(before?.fact as string);
    expect(after?.date_passed).toBe(DEFAULT_NOTE);
    // The text form says it after the source, before the caveat.
    expect(after?.summary).toContain(`.) ${DEFAULT_NOTE} ${after?.caveat}`);
  });

  test("Vueling: IAG's early-2026 first aircraft reads as past, with what came of it", () => {
    setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const info = untrackedAirlineInfo("VY100");
    expect(info?.fact).toContain("then due to go live in early 2026");
    expect(info?.date_passed).toContain(
      "British Airways flew its first Starlink flight on March 19, 2026."
    );
    expect(info?.date_passed).toContain("We hold no statement from Vueling or LEVEL");
  });

  test("the key is additive: a fact with no passed goal answers as it did, with no new key", async () => {
    for (const iso of [BEFORE_TURN, AFTER_TURN]) {
      setSystemTime(new Date(iso));
      const info = untrackedAirlineInfo("DL100");
      expect(info, iso).not.toBeNull();
      expect("date_passed" in (info as object), iso).toBe(false);
    }
  });

  test("/api/check-any-flight carries the note inside airline_info", async () => {
    const { app } = at("2026-12-04T12:00:00Z");
    const res = await app.dispatch(
      req("/api/check-any-flight?flight_number=VY100&date=2026-12-05", hub)
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { airline_info?: { date_passed?: string } };
    expect(body.airline_info?.date_passed).toContain(
      "British Airways flew its first Starlink flight"
    );
  });

  test("the browser card prints the note under the fact, escaped, and nothing without one", () => {
    setSystemTime(new Date("2026-12-04T12:00:00Z"));
    const info = untrackedAirlineInfo("VY100");
    const html = airlineInfoHtml(info as Parameters<typeof airlineInfoHtml>[0]);
    expect(html).toContain('<p class="mt-1 text-secondary">British Airways flew its first');
    const none = airlineInfoHtml({
      ...(info as object),
      date_passed: undefined,
    } as Parameters<typeof airlineInfoHtml>[0]);
    expect(none).not.toContain("British Airways flew its first");
  });
});

describe("the status tool and the hub pages", () => {
  test("the airline status tool adds our note to SAS's 2026 plans at the turn", async () => {
    const ask = async (iso: string) => {
      const { factory } = at(iso);
      return toolText(
        await mcpDirect("ALL", factory, "tools/call", {
          name: "get_airline_starlink_status",
          arguments: { airline: "SAS" },
        })
      ).text;
    };
    expect(await ask(BEFORE_TURN)).not.toContain(SAS_NOTE);
    expect(await ask(AFTER_TURN)).toContain(`Our note: ${SAS_NOTE}`);
  });

  test("the hub's SAS page prints the note under its dated rows at the turn", async () => {
    const before = await text(at(BEFORE_TURN).app, "/airlines/sas", hub);
    expect(before).not.toContain(SAS_NOTE);
    expect(before).not.toContain("data-date-passed");
    const after = await text(at(AFTER_TURN).app, "/airlines/sas", hub);
    expect(after).toContain(SAS_NOTE);
    expect(after).toContain("data-date-passed");
  });

  test("the hub timeline prints the same note under the same rows", async () => {
    expect(await text(at(BEFORE_TURN).app, "/timeline", hub)).not.toContain(SAS_NOTE);
    expect(await text(at(AFTER_TURN).app, "/timeline", hub)).toContain(SAS_NOTE);
  });

  // The served page needs Alaska 787 rows the snapshot may not hold, so the
  // type page's stated-target answer is built from data of its own here.
  test("Alaska's 787 page: the fall goal reads as past after December 20, 2026", () => {
    const def = aircraftPagesFor("AS").find((d) => d.slug === "787") as AircraftPageDef;
    const providers = { starlink: 0, viasat: 0, panasonic: 0, thales: 0, none: 0, unknown: 6 };
    const clock = Date.parse("2026-12-01T00:00:00Z") / 1000;
    const data = {
      airline: "AS",
      family: "B787",
      total: 6,
      starlink: 0,
      providers,
      checked: 0,
      knownOther: 0,
      unchecked: 6,
      tails: [],
      starlinkTails: [],
      variants: null,
      listedAwaitingVerification: [],
      firstSeen: null,
      recentInstalls: [],
      pipeline: null,
      routes: [],
      routeTotals: { departures: 0, pairs: 0 },
      flightNumbers: [],
      flightNumbersScope: "all",
      dataClock: clock,
      logClock: clock,
    } as unknown as AircraftTypePageData;
    const faq = (iso: string) => {
      setSystemTime(new Date(iso));
      return aircraftTypeFaq(data, def, typeFactsFor("AS", "787"), null)
        .map((f) => f.a)
        .join(" ");
    };
    const note = "Alaska's tracker of October 26, 2026 listed no Boeing 787 as connected.";
    const before = faq("2026-12-20T23:59:59Z");
    expect(before).toContain(
      "then expected its entire widebody fleet equipped by the fall of 2026."
    );
    expect(before).not.toContain(note);
    expect(faq("2026-12-21T00:00:00Z")).toContain(`by the fall of 2026. ${note}`);
  });
});
