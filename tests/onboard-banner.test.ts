/**
 * The onboard banner beyond the home page: drawn on every page for a visitor
 * on a Starlink address and for nobody else, never on a page a shared cache
 * keeps, with its script loaded only where it is drawn; the per-day
 * memory that decides what each page offers; and the portal check's answers,
 * which keep it away from Starlink at home.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { clientScriptSrc } from "../src/client/bundle";
import {
  HOLD_MS,
  LEGACY_KEY,
  MISSES_TO_QUIET,
  NO_ANSWER_QUIET_MS,
  type OnboardState,
  PORTAL_EVENT,
  PORTAL_GLOBAL,
  QUIET_KEY,
  QUIET_MS,
  type QuietState,
  STATE_KEY,
  afterClose,
  afterPortal,
  afterSaved,
  afterSend,
  canKeep,
  checkedFlight,
  isQuiet,
  offerFor,
  readQuiet,
  readState,
  writeState,
} from "../src/client/passenger-banner";
import { PassengerBanner } from "../src/components/passenger-banner";
import { replaceStarlinkPrefixes } from "../src/database/database";
import { parseGeofeed } from "../src/scripts/starlink-geofeed";
import { createApp } from "../src/server/app";
import { PROBE_SNIPPET } from "../src/server/passenger-detect";
import { ONBOARD_CHECK_NOTICE } from "../src/server/passenger-report-fields";
import {
  FLEET_MIN_SAMPLES,
  MIN_DAYS,
  MIN_PLANES,
  SPEED_WINDOW_DAYS,
  type SpeedFigure,
} from "../src/server/speed-check";
import { addFleet, addPlane, makeSyntheticDb, readableText } from "./helpers";

const ONBOARD_IP = "74.244.242.158";
const GROUND_IP = "203.0.113.9";
const HOUR = 3600 * 1000;
/** 01:00 UTC: a close then holds to midnight UTC, past HOLD_MS. */
const EARLY = Date.UTC(2026, 11, 9, 1);
/** 15:00 UTC: anything kept then holds HOLD_MS, just past midnight UTC. */
const AFTERNOON = Date.UTC(2026, 11, 9, 15);
const DAY = 24 * HOUR;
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
    expect(afterSaved(afterSend(null, "UA2030", AFTERNOON), null, AFTERNOON + HOUR)).toBeNull();
  });

  test("a close holds for the rest of the UTC day, then lapses", () => {
    const closed = afterClose(afterSend(null, "UA2030", AFTERNOON), AFTERNOON);
    expect(offerFor(closed, AFTERNOON + 8 * HOUR)).toBe("none");
    expect(offerFor(closed, Date.UTC(2026, 11, 10, 9))).toBe("ask");
  });

  test("an early close holds past HOLD_MS, to midnight UTC", () => {
    const closed = afterClose(null, EARLY);
    expect(offerFor(closed, EARLY + HOLD_MS + 6 * HOUR)).toBe("none");
    expect(offerFor(closed, Date.UTC(2026, 11, 9, 23, 59))).toBe("none");
    expect(offerFor(closed, Date.UTC(2026, 11, 10, 0, 1))).toBe("ask");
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

describe("a check that named a flight typed and not sent", () => {
  const checked = afterSaved(null, "UA2030", AFTERNOON) as OnboardState;

  test("is kept as checked, not sent: later pages still ask for its report, with it in the box", () => {
    expect(checked).toMatchObject({ flight: null, tested: false, checked: "UA2030" });
    expect(offerFor(checked, AFTERNOON + HOUR)).toBe("ask");
    expect(checkedFlight(checked, AFTERNOON + HOUR)).toBe("UA2030");
  });

  test("sent afterwards, the flight is both sent and tested; another flight sent starts over", () => {
    const sent = afterSend(checked, "UA2030", AFTERNOON + HOUR);
    expect(sent).toMatchObject({ flight: "UA2030", tested: true, checked: null });
    expect(offerFor(sent, AFTERNOON + 2 * HOUR)).toBe("none");
    const other = afterSend(checked, "UA1", AFTERNOON + HOUR);
    expect(other).toMatchObject({ flight: "UA1", tested: false, checked: null });
    expect(offerFor(other, AFTERNOON + 2 * HOUR)).toBe("speed");
  });

  test("a sent flight checked again by its number, typed after Change, is still tested", () => {
    const sent = afterSend(null, "UA2030", AFTERNOON);
    const again = afterSaved(sent, "UA2030", AFTERNOON + HOUR) as OnboardState;
    expect(again).toMatchObject({ flight: "UA2030", tested: true, checked: null });
    expect(offerFor(again, AFTERNOON + 2 * HOUR)).toBe("none");
  });

  test("another flight typed after Change and checked replaces the one sent, and asks for its report", () => {
    const sent = afterSend(null, "UA2030", AFTERNOON);
    const typed = afterSaved(sent, "UA1", AFTERNOON + HOUR) as OnboardState;
    expect(typed).toMatchObject({ flight: null, tested: false, checked: "UA1" });
    expect(offerFor(typed, AFTERNOON + 2 * HOUR)).toBe("ask");
    expect(checkedFlight(typed, AFTERNOON + 2 * HOUR)).toBe("UA1");
  });

  test("a second check the same day keeps asking; a different number typed takes its place", () => {
    const twice = afterSaved(checked, "UA2030", AFTERNOON + HOUR) as OnboardState;
    expect(offerFor(twice, AFTERNOON + 2 * HOUR)).toBe("ask");
    expect(checkedFlight(twice, AFTERNOON + 2 * HOUR)).toBe("UA2030");
    const other = afterSaved(checked, "UA1", AFTERNOON + HOUR) as OnboardState;
    expect(checkedFlight(other, AFTERNOON + 2 * HOUR)).toBe("UA1");
  });

  test("the next day it is forgotten: the box asks with nothing in it", () => {
    const tomorrow = Date.UTC(2026, 11, 10, 9);
    expect(offerFor(checked, tomorrow)).toBe("ask");
    expect(checkedFlight(checked, tomorrow)).toBeNull();
    const evening = afterSaved(null, "UA2030", EVENING) as OnboardState;
    expect(checkedFlight(evening, EVENING + 5 * HOUR)).toBe("UA2030");
    expect(checkedFlight(evening, EVENING + HOLD_MS + HOUR)).toBeNull();
  });

  test("a close keeps it, and shows nothing for the day", () => {
    const closed = afterClose(checked, AFTERNOON + HOUR);
    expect(closed.checked).toBe("UA2030");
    expect(offerFor(closed, AFTERNOON + 2 * HOUR)).toBe("none");
    expect(checkedFlight(closed, AFTERNOON + 2 * HOUR)).toBeNull();
  });

  test("nothing remembered puts nothing in the box", () => {
    expect(checkedFlight(null, AFTERNOON)).toBeNull();
    expect(checkedFlight(afterSend(null, "UA2030", AFTERNOON), AFTERNOON)).toBeNull();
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

describe("the portal check keeps the banner from homes", () => {
  test("not reached quiets it for QUIET_MS, and each later answer starts that again", () => {
    const away = afterPortal(null, "onboard_unreachable", AFTERNOON);
    expect(isQuiet(away, AFTERNOON + 1)).toBe(true);
    expect(isQuiet(away, AFTERNOON + QUIET_MS - HOUR)).toBe(true);
    expect(isQuiet(away, AFTERNOON + QUIET_MS + HOUR)).toBe(false);
    const again = afterPortal(away, "onboard_unreachable", AFTERNOON + 20 * DAY);
    expect(isQuiet(again, AFTERNOON + QUIET_MS + HOUR)).toBe(true);
    // A slow answer at home keeps it quiet too.
    const slow = afterPortal(away, "timeout", AFTERNOON + 20 * DAY);
    expect(isQuiet(slow, AFTERNOON + QUIET_MS + HOUR)).toBe(true);
  });

  test(`no answer quiets it only ${MISSES_TO_QUIET} times running, and then for a day`, () => {
    let q: QuietState | null = null;
    for (let i = 1; i < MISSES_TO_QUIET; i++) {
      q = afterPortal(q, "timeout", AFTERNOON + i * HOUR);
      expect(isQuiet(q, AFTERNOON + i * HOUR)).toBe(false);
    }
    expect(afterPortal(q, "onboard_reachable", AFTERNOON + DAY)).toBeNull();
    q = afterPortal(q, "timeout", AFTERNOON + DAY);
    expect(isQuiet(q, AFTERNOON + DAY)).toBe(true);
    // A passenger on a slow portal gets the box back the next day, not in four weeks.
    expect(isQuiet(q, AFTERNOON + 2 * DAY - HOUR)).toBe(true);
    expect(isQuiet(q, AFTERNOON + 2 * DAY + HOUR)).toBe(false);
    // Misses older than QUIET_MS no longer count.
    expect(afterPortal(q, "timeout", AFTERNOON + DAY + QUIET_MS)?.misses).toBe(1);
  });

  test("each later run of no answer quiets it longer: a day, a week, four weeks", () => {
    expect(NO_ANSWER_QUIET_MS).toEqual([DAY, 7 * DAY, QUIET_MS]);
    let q: QuietState | null = null;
    let t = AFTERNOON;
    const run = () => {
      for (let i = 0; i < MISSES_TO_QUIET; i++) {
        // A lapsed run counts afresh: the box is back until this run's last miss.
        expect(isQuiet(q, t)).toBe(false);
        q = afterPortal(q, "timeout", t);
        t += HOUR;
      }
      return t - HOUR;
    };
    for (const length of NO_ANSWER_QUIET_MS) {
      const last = run();
      expect(isQuiet(q, last + length - HOUR)).toBe(true);
      // Each later miss in the run starts its quiet again.
      q = afterPortal(q, "timeout", last + length - HOUR);
      expect(isQuiet(q, last + 2 * length - 2 * HOUR)).toBe(true);
      t = last + 2 * length;
      expect(isQuiet(q, t)).toBe(false);
    }
    // Four weeks with no answer at all is four weeks unseen: everything kept lapses.
    expect(afterPortal(q, "timeout", t)).toEqual({ at: t, misses: 1, home: false, runs: 0 });
    run();
    expect(isQuiet(q, t + 2 * DAY)).toBe(false);
    // Reaching the portal once starts the ladder over.
    q = afterPortal(q, "onboard_reachable", t + DAY);
    expect(q).toBeNull();
    t += 2 * DAY;
    run();
    expect(isQuiet(q, t + 2 * DAY)).toBe(false);
  });

  test("four weeks after the last check nothing is kept: a run a month on quiets it for a day", () => {
    const runFrom = (kept: QuietState | null, from: number) => {
      let q = kept;
      for (let i = 0; i < MISSES_TO_QUIET; i++) q = afterPortal(q, "timeout", from + i * HOUR);
      return { q, last: from + (MISSES_TO_QUIET - 1) * HOUR };
    };
    const first = runFrom(null, AFTERNOON);
    expect(first.q?.runs).toBe(1);
    // A second run inside the four weeks takes a week...
    const soon = runFrom(first.q, first.last + 20 * DAY);
    expect(isQuiet(soon.q, soon.last + 2 * DAY)).toBe(true);
    // ...but a month after the last check it is a first run again.
    const later = runFrom(first.q, first.last + QUIET_MS + HOUR);
    expect(later.q?.runs).toBe(1);
    expect(isQuiet(later.q, later.last + DAY - HOUR)).toBe(true);
    expect(isQuiet(later.q, later.last + DAY + HOUR)).toBe(false);
  });

  test("not reached after a run of no answer takes the long quiet", () => {
    let q: QuietState | null = null;
    for (let i = 0; i < MISSES_TO_QUIET; i++) q = afterPortal(q, "timeout", AFTERNOON + i * HOUR);
    q = afterPortal(q, "onboard_unreachable", AFTERNOON + 3 * HOUR);
    expect(isQuiet(q, AFTERNOON + 20 * DAY)).toBe(true);
  });

  test("reached lifts it at once", () => {
    const away = afterPortal(null, "onboard_unreachable", AFTERNOON);
    expect(
      isQuiet(afterPortal(away, "onboard_reachable", AFTERNOON + HOUR), AFTERNOON + HOUR)
    ).toBe(false);
  });

  test("a time ahead of the clock is not quiet", () => {
    expect(isQuiet(afterPortal(null, "onboard_unreachable", AFTERNOON + DAY), AFTERNOON)).toBe(
      false
    );
  });

  test("the page-load check leaves each answer for the banner, and no other key leaves the browser", () => {
    expect(PROBE_SNIPPET).toContain(`window.${PORTAL_GLOBAL}=r`);
    expect(PROBE_SNIPPET).toContain(`new CustomEvent("${PORTAL_EVENT}"`);
    // A reached or not-reached answer, or leaving the page, stops the timeout
    // from counting a miss: a page back from the back/forward cache resumes it.
    expect(PROBE_SNIPPET.match(/clearTimeout\(t\)/g)).toHaveLength(3);
    // A check cut short by leaving the page is not "not reached".
    expect(PROBE_SNIPPET).toContain(
      'addEventListener("pagehide",function(){gone=1;clearTimeout(t)})'
    );
    expect(PROBE_SNIPPET).toContain(".catch(function(){if(gone)return;");
  });

  test("the methodology page names the rule's numbers", () => {
    expect(HOLD_MS).toBe(12 * HOUR);
    expect(ONBOARD_CHECK_NOTICE.banner).toContain("for at least 12 hours");
    expect(QUIET_MS).toBe(28 * DAY);
    expect(ONBOARD_CHECK_NOTICE.banner).toContain(
      "until four weeks after the last check that doesn't reach it"
    );
    expect(MISSES_TO_QUIET).toBe(3);
    expect(ONBOARD_CHECK_NOTICE.banner).toContain("three times in a row");
    expect(NO_ANSWER_QUIET_MS).toEqual([DAY, 7 * DAY, 28 * DAY]);
    expect(ONBOARD_CHECK_NOTICE.banner).toContain(
      "for a day after the last of them; a second such run, a week; a third, four weeks"
    );
    // What quietLive drops: QUIET_MS after the last answer other than "reached",
    // which itself drops everything.
    expect(ONBOARD_CHECK_NOTICE.banner).toContain(
      "our pages stop using them four weeks after the last check"
    );
  });
});

describe("what the browser keeps", () => {
  test("a close from before per-day state, meant for good, quiets it like a home", () => {
    const store = memory({ [LEGACY_KEY]: "dismissed" });
    expect(isQuiet(readQuiet(store, AFTERNOON), AFTERNOON)).toBe(true);
    expect(store.kept.has(LEGACY_KEY)).toBe(false);
    expect(isQuiet(readQuiet(store, AFTERNOON + 20 * DAY), AFTERNOON + 20 * DAY)).toBe(true);
    expect(readState(store)).toBeNull();
  });

  test("a quiet kept before no answer had its own is read the gentler way", () => {
    const at = AFTERNOON;
    const slow = memory({ [QUIET_KEY]: JSON.stringify({ at, misses: 3, quiet: true }) });
    expect(readQuiet(slow, at)).toEqual({ at, misses: 3, home: false, runs: 1 });
    expect(isQuiet(readQuiet(slow, at), at + 2 * DAY)).toBe(false);
    const away = memory({ [QUIET_KEY]: JSON.stringify({ at, misses: 0, quiet: true }) });
    expect(isQuiet(readQuiet(away, at), at + 20 * DAY)).toBe(true);
    const open = memory({ [QUIET_KEY]: JSON.stringify({ at, misses: 1, quiet: false }) });
    expect(isQuiet(readQuiet(open, at), at)).toBe(false);
  });

  test("a flight sent before per-day state is dropped: it could be any day's", () => {
    const store = memory({ [LEGACY_KEY]: "sent:UA2030" });
    expect(readQuiet(store, AFTERNOON)).toBeNull();
    expect(readState(store)).toBeNull();
    expect(store.kept.size).toBe(0);
  });

  test("a stored flight that isn't a flight number is not used", () => {
    const store = memory({
      [STATE_KEY]: JSON.stringify({ at: AFTERNOON, flight: "<b>x</b>", closed: false }),
    });
    expect(readState(store)?.flight).toBeNull();
    expect(readState(memory({ [STATE_KEY]: "{" }))).toBeNull();
    expect(readQuiet(memory({ [QUIET_KEY]: "{" }), AFTERNOON)).toBeNull();
  });

  test("a checked flight survives the round trip; a bad one, or state kept before it, reads as none", () => {
    const store = memory();
    writeState(store, afterSaved(null, "UA2030", AFTERNOON) as OnboardState);
    expect(readState(store)?.checked).toBe("UA2030");
    const bad = memory({
      [STATE_KEY]: JSON.stringify({ at: AFTERNOON, flight: null, checked: "<b>x</b>" }),
    });
    expect(readState(bad)?.checked).toBeNull();
    const older = memory({
      [STATE_KEY]: JSON.stringify({ at: AFTERNOON, flight: "UA2030", closed: false, tested: true }),
    });
    expect(readState(older)).toMatchObject({ flight: "UA2030", tested: true, checked: null });
  });

  test("storage that reads but won't write is not used", () => {
    const store = memory();
    expect(canKeep(store)).toBe(true);
    expect(store.kept.size).toBe(0);
    const full = {
      ...memory(),
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(canKeep(full)).toBe(false);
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
    // A typed segment that isn't a flight: the full page, drawn as a 404.
    const res = await get("/check-flight/NOT-A-FLIGHT", ONBOARD_IP);
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).toContain('name="flight_number"');
    expect(body).not.toContain("psgr-");
    expect(body).not.toContain("/static/onboard.");
  });

  test("another airline's site never draws it", async () => {
    const as = SITES.alaska.canonicalHost;
    const res = await app.dispatch(
      new Request(`https://${as}/fleet`, { headers: { host: as, "cf-connecting-ip": ONBOARD_IP } })
    );
    expect(await res.text()).not.toContain("psgr-banner");
  });
});

describe("what the box asks", () => {
  const draw = (speed?: Parameters<typeof PassengerBanner>[0]["speed"]) =>
    readableText(renderToStaticMarkup(PassengerBanner({ site: SITES.united, speed })));
  const FIGURE: SpeedFigure = {
    samples: 140,
    planes: 30,
    downMbps: 182.4,
    rttMs: 48,
    from: Date.UTC(2026, 11, 1) / 1000,
    to: Date.UTC(2026, 11, 20) / 1000,
  };

  test("it says what a tap gives before asking for anything, and the test is its one large button", () => {
    const html = draw();
    const title = html.indexOf("How fast is the Wi-Fi on your flight?");
    const gives = html.indexOf("see your download speed and round trip right here");
    const field = html.indexOf('name="flight_number"');
    expect(title).toBeGreaterThan(-1);
    expect(gives).toBeGreaterThan(title);
    expect(field).toBeGreaterThan(gives);
    const run = html.match(/<button id="psgr-speed-run"[^>]*class="([^"]*)"/)?.[1] ?? "";
    expect(run).toContain("py-3");
    expect(run).toContain("max-sm:w-full");
    expect(run).toContain("min-h-11");
    // Asked once: the flight question comes before the button it feeds.
    expect(html.indexOf('id="psgr-speed-run"')).toBeGreaterThan(field);
  });

  test("no figure yet: how many checks it has of the number it needs, with the gates named", () => {
    const html = draw({
      airline: "United",
      progress: { samples: 6, planes: 4, days: 4 },
      figure: null,
    });
    expect(html).toContain(
      `United's Wi-Fi speed figure appears once passengers send ${FLEET_MIN_SAMPLES} checks tied to a Starlink plane, from at least ${MIN_PLANES} planes on ${MIN_DAYS} different days.`
    );
    expect(html).toContain(
      `In the last ${SPEED_WINDOW_DAYS} days so far: <span id="psgr-speed-count">6</span>.`
    );
    expect(html).toContain(`data-samples="6" data-needed="${FLEET_MIN_SAMPLES}"`);
    expect(html).toContain('aria-label="6 of 100 checks"');
    expect(html).toContain("width:6%");
    expect(html).not.toContain("psgr-speed-fleet");
  });

  test("no figure yet with none so far draws an empty bar; past the count but short of planes, a full one", () => {
    const none = draw({
      airline: "United",
      progress: { samples: 0, planes: 0, days: 0 },
      figure: null,
    });
    expect(none).toContain('<span id="psgr-speed-count">0</span>');
    expect(none).toContain("width:0%");
    const short = draw({
      airline: "United",
      progress: { samples: 1234, planes: MIN_PLANES - 1, days: 9 },
      figure: null,
    });
    expect(short).toContain('<span id="psgr-speed-count">1,234</span>');
    expect(short).toContain("width:100%");
  });

  test("a figure: the passengers' median beside the button, and no count toward it", () => {
    const html = draw({
      airline: "United",
      progress: { samples: 140, planes: 30, days: 20 },
      figure: FIGURE,
    });
    expect(html).toContain(
      `United passengers' median so far: 182 Mbps download and a 48 ms round trip, from 140 checks in the last ${SPEED_WINDOW_DAYS} days.`
    );
    expect(html).not.toContain("psgr-speed-progress");
  });

  test("no count can be read, or none handed in: the box draws without one", () => {
    for (const html of [draw(), draw({ airline: "United", progress: null, figure: null })]) {
      expect(html).toContain('id="psgr-speed-run"');
      expect(html).not.toContain("psgr-speed-progress");
      expect(html).not.toContain("psgr-speed-fleet");
    }
  });

  test("the count is read for the box's audience alone: no other visitor's page touches the table", async () => {
    const host = SITES.united.canonicalHost;
    const db = makeSyntheticDb();
    replaceStarlinkPrefixes(db, parseGeofeed("74.244.242.0/24,US,US-IL,Chicago,\n"));
    const sql: string[] = [];
    const query = db.query.bind(db);
    const spy = spyOn(db, "query").mockImplementation(((q: string) => {
      sql.push(q);
      return query(q);
    }) as typeof db.query);
    try {
      const app = createApp(db);
      const get = async (ip: string) =>
        (
          await app.dispatch(
            new Request(`https://${host}/check-flight`, {
              headers: { host, "cf-connecting-ip": ip },
            })
          )
        ).text();
      const ground = await get(GROUND_IP);
      expect(ground).not.toContain("psgr-");
      expect(sql.filter((q) => q.includes("speed_samples"))).toEqual([]);
      const onboard = readableText(await get(ONBOARD_IP));
      expect(onboard).toContain('<span id="psgr-speed-count">0</span>');
      expect(sql.some((q) => q.includes("FROM speed_samples"))).toBe(true);
    } finally {
      spy.mockRestore();
      db.close();
    }
  });
});
