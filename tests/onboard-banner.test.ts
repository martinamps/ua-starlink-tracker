/**
 * The onboard banner beyond the home page: drawn on every page for a visitor
 * on a Starlink address and for nobody else, never on a page a shared cache
 * keeps, with its script loaded only where it is drawn; and the per-day
 * memory that decides what each page offers.
 */
import { describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { clientScriptSrc } from "../src/client/bundle";
import {
  HOLD_MS,
  LEGACY_KEY,
  type OnboardState,
  STATE_KEY,
  afterClose,
  afterSaved,
  afterSend,
  offerFor,
  readState,
} from "../src/client/passenger-banner";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeSyntheticDb } from "./helpers";

const ONBOARD_IP = "74.244.242.158";
const GROUND_IP = "203.0.113.9";
const HOUR = 3600 * 1000;
/** 15:00 UTC: a send then holds to midnight UTC, past HOLD_MS. */
const AFTERNOON = Date.UTC(2026, 11, 9, 15);
/** 22:00 UTC: a send then holds HOLD_MS, past midnight UTC. */
const EVENING = Date.UTC(2026, 11, 9, 22);

describe("what a page offers", () => {
  test("nothing remembered asks for the flight", () => {
    expect(offerFor(null, AFTERNOON)).toBe("ask");
  });

  test("a sent flight asks about its speed until a check for it is saved", () => {
    const sent = afterSend(null, "UA2030", AFTERNOON);
    expect(offerFor(sent, AFTERNOON + HOUR)).toBe("speed");
    const tested = afterSaved(sent, "UA2030", AFTERNOON + HOUR) as OnboardState;
    expect(offerFor(tested, AFTERNOON + 2 * HOUR)).toBe("none");
    // The same flight sent again stays tested; another starts over.
    expect(offerFor(afterSend(tested, "UA2030", AFTERNOON + 3 * HOUR), AFTERNOON + 3 * HOUR)).toBe(
      "none"
    );
    expect(offerFor(afterSend(tested, "UA1", AFTERNOON + 3 * HOUR), AFTERNOON + 3 * HOUR)).toBe(
      "speed"
    );
  });

  test("a check saved with no flight changes nothing", () => {
    expect(afterSaved(null, null, AFTERNOON)).toBeNull();
  });

  test("a close holds for the rest of the UTC day, then lapses", () => {
    const closed = afterClose(afterSend(null, "UA2030", AFTERNOON), AFTERNOON);
    expect(offerFor(closed, AFTERNOON + 8 * HOUR)).toBe("none");
    expect(offerFor(closed, Date.UTC(2026, 11, 10, 9))).toBe("ask");
  });

  test("a flight that crosses midnight UTC is not asked again in the air", () => {
    const closed = afterClose(null, EVENING);
    expect(offerFor(closed, EVENING + 5 * HOUR)).toBe("none");
    expect(offerFor(closed, EVENING + HOLD_MS + HOUR)).toBe("ask");
    const sent = afterSend(null, "UA2030", EVENING);
    expect(offerFor(sent, EVENING + 5 * HOUR)).toBe("speed");
    expect(offerFor(sent, EVENING + HOLD_MS + HOUR)).toBe("ask");
  });

  test("a time ahead of the clock starts over", () => {
    expect(offerFor(afterClose(null, AFTERNOON + 5 * HOUR), AFTERNOON)).toBe("ask");
  });
});

function memory(entries: Record<string, string> = {}) {
  const kept = new Map(Object.entries(entries));
  return {
    kept,
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
}

describe("what the browser keeps", () => {
  test("a close from before per-day state holds today, then lapses", () => {
    const store = memory({ [LEGACY_KEY]: "dismissed" });
    const s = readState(store, AFTERNOON);
    expect(offerFor(s, AFTERNOON)).toBe("none");
    expect(store.kept.has(LEGACY_KEY)).toBe(false);
    expect(offerFor(readState(store, AFTERNOON + HOUR), AFTERNOON + HOUR)).toBe("none");
    expect(offerFor(readState(store, AFTERNOON + 24 * HOUR), AFTERNOON + 24 * HOUR)).toBe("ask");
  });

  test("a flight sent before per-day state is dropped: it could be any day's", () => {
    const store = memory({ [LEGACY_KEY]: "sent:UA2030" });
    expect(readState(store, AFTERNOON)).toBeNull();
    expect(store.kept.size).toBe(0);
  });

  test("a stored flight that isn't a flight number is not used", () => {
    const store = memory({
      [STATE_KEY]: JSON.stringify({ at: AFTERNOON, flight: "<b>x</b>", closed: false }),
    });
    expect(readState(store, AFTERNOON)?.flight).toBeNull();
    expect(readState(memory({ [STATE_KEY]: "{" }), AFTERNOON)).toBeNull();
  });
});

describe("where the banner is drawn", () => {
  const host = SITES.united.canonicalHost;
  const db = makeSyntheticDb();
  replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
  addPlane(db, "N37530", "Starlink", { aircraft: "Boeing 737 MAX 9" });
  addFleet(db, "N37530", "confirmed", { aircraftType: "Boeing 737 MAX 9" });
  const app = createApp(db);
  const get = (path: string, ip: string) =>
    app.dispatch(
      new Request(`https://${host}${path}`, { headers: { host, "cf-connecting-ip": ip } })
    );
  const script = clientScriptSrc("onboard") as string;

  test("the banner has a bundle of its own", () => {
    expect(script).toMatch(/^\/static\/onboard\.[a-z0-9]+\.js$/);
  });

  for (const path of ["/", "/fleet", "/check-flight", "/fleet/N37530", "/methodology"]) {
    test(`${path}: for a visitor on a Starlink address, and nobody else`, async () => {
      const onboard = await get(path, ONBOARD_IP);
      expect(onboard.status).toBe(200);
      expect(onboard.headers.get("cache-control")).toContain("no-store");
      const shown = await onboard.text();
      expect(shown.match(/id="psgr-banner"/g)).toHaveLength(1);
      expect(shown.match(new RegExp(script.replaceAll(".", "\\."), "g"))).toHaveLength(1);

      const ground = await (await get(path, GROUND_IP)).text();
      expect(ground).not.toContain("psgr-");
      expect(ground).not.toContain("/static/onboard.");
    });
  }

  test("a not-found page, which shared caches keep, never carries it", async () => {
    const res = await get("/fleet/N00000X", ONBOARD_IP);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("psgr-banner");
  });

  test("another airline's site never draws it", async () => {
    const as = SITES.alaska.canonicalHost;
    const res = await app.dispatch(
      new Request(`https://${as}/fleet`, { headers: { host: as, "cf-connecting-ip": ONBOARD_IP } })
    );
    expect(await res.text()).not.toContain("psgr-banner");
  });
});
