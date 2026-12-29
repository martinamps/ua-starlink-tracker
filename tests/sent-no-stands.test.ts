/**
 * A dated flight page sent with a no read back from the lookup log keeps that
 * answer, with the time the plane was seen, when the browser's own re-check
 * gets no lookup's answer: the lookup was shed, it failed, the request failed
 * or timed out, or what came back was no answer. Before, the script drew the
 * API's estimate over it ("About 2% chance…"), taking back a plane we still
 * held. A lookup that ran still redraws the page, whatever it found.
 *
 * The page's real script (src/client/entries/check-flight.ts) runs here
 * against a stand-in document holding the page as sent; its fetch is the real
 * /api/check-flight with the live lookup stubbed. No outside request is made.
 */

import type { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { FR24_OUTAGE_NOTE, FR24_SHED_NOTE } from "../src/api/check-flight-core";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { Fr24UnavailableError } from "../src/api/flightradar24-api";
import { fetchRecheck, lookupDidNotAnswer, sentAnswerStands } from "../src/client/live-recheck";
import { logFlightAssignments } from "../src/database/assignment-log";
import { createApp } from "../src/server/app";
import { addFleet, addPlane, makeFreshDb, readableText, req } from "./helpers";

const UA = SITES.united.canonicalHost;
const HOUR = 3600;
const DAY = 86400;
const now = Math.floor(Date.now() / 1000);

// 08:00 in Los Angeles, at least two hours out: one local date everywhere.
const laHour = (sec: number) =>
  Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
      hourCycle: "h23",
    }).format(new Date(sec * 1000))
  );
const DEP = (() => {
  let t = now + 2 * HOUR;
  t -= t % HOUR;
  while (laHour(t) !== 8) t += HOUR;
  return t;
})();
const DATE = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(
  new Date(DEP * 1000)
);
const PAGE = `/check-flight/UA457/${DATE}`;

/** What the stubbed live lookup does: a plane's tail, no departure, or no answer. */
type Lookup = { tail: string } | "empty" | "outage" | "shed";
/** What the browser's request to our own API comes back as. */
type Wire =
  | "api"
  | "odds"
  | "network"
  | "http503"
  | "html"
  | "empty_object"
  | "null"
  | "array"
  | "hang";

interface World {
  db: Database;
  app: ReturnType<typeof createApp>;
  lookups: () => number;
}

/**
 * UA457 LAX to ORD, logged five hours ago on a checked Panasonic plane: past
 * the lookup cache's hour, so only the log holds it and the API must ask.
 */
function world(lookup: Lookup, loggedTail = "N1OLD"): World {
  const db = makeFreshDb();
  db.query("INSERT INTO meta (key, value) VALUES ('UA:lastUpdated', ?)").run(
    new Date((now - HOUR) * 1000).toISOString()
  );
  addFleet(db, "N1OLD", "negative", {
    aircraftType: "Boeing 757-200",
    verifiedWifi: "Panasonic",
    verifiedAt: now - DAY,
  });
  addFleet(db, "N1NEW", "negative", {
    aircraftType: "Boeing 737-900",
    verifiedWifi: "Viasat",
    verifiedAt: now - DAY,
  });
  addPlane(db, "N1STR", "Starlink");
  addFleet(db, "N1STR", "confirmed", { verifiedWifi: "Starlink", verifiedAt: now - DAY });
  // Not on our list, though the check reads it as Starlink: its sighting is never read back.
  addFleet(db, "N1UNT", "confirmed", { aircraftType: "Boeing 737-800", verifiedWifi: "Starlink" });
  db.query(
    `INSERT OR IGNORE INTO flight_routes (flight_number, origin, destination, duration_sec, first_seen_at, last_seen_at, seen_count)
     VALUES ('UA457', 'LAX', 'ORD', 10800, ?, ?, 30)`
  ).run(now - 30 * DAY, now - HOUR);
  logFlightAssignments(
    db,
    "UA",
    loggedTail,
    [
      {
        flight_number: "UA457",
        departure_airport: "LAX",
        arrival_airport: "ORD",
        departure_time: DEP,
        arrival_time: DEP + 3 * HOUR,
      },
    ],
    now - 5 * HOUR
  );
  let lookups = 0;
  setAssignmentFetcher(async () => {
    lookups++;
    if (lookup === "outage") throw new Fr24UnavailableError("FR24 down");
    if (lookup === "shed") throw new Fr24UnavailableError("shed: budget");
    if (lookup === "empty") return [];
    return [
      {
        tail_number: lookup.tail,
        aircraft_model: null,
        origin: "LAX",
        destination: "ORD",
        departure_time: DEP,
        arrival_time: DEP + 3 * HOUR,
      },
    ];
  });
  return { db, app: createApp(db), lookups: () => lookups };
}

const realFetch = globalThis.fetch;
const realTimeout = globalThis.setTimeout;
const globals = globalThis as Record<string, unknown>;
let run = 0;

/**
 * Open the page as sent in a stand-in document and let its real script run to
 * the end of the re-check. Returns the answer card before and after.
 */
async function open(w: World, wire: Wire = "api", path = PAGE) {
  const res = await w.app.dispatch(req(path, UA));
  const html = (await res.text()).replace(/<!-- -->/g, "");
  const cardSent = html.match(/<div id="flight-answer"[^>]*>(.*?)<\/div><\/section>/s)?.[1] ?? "";
  const config = html.match(
    /<script type="application\/json" id="check-flight-config">(.*?)<\/script>/s
  )?.[1];
  expect(cardSent).not.toBe("");
  expect(config).toBeDefined();

  const asked: string[] = [];
  const settled = Promise.withResolvers<void>();
  const card = {
    innerHTML: cardSent,
    busy: false,
    setAttribute(name: string) {
      if (name === "aria-busy") this.busy = true;
    },
    removeAttribute(name: string) {
      if (name !== "aria-busy") return;
      this.busy = false;
      settled.resolve();
    },
    addEventListener() {},
  };
  globals.document = {
    readyState: "complete",
    title: "",
    getElementById: (id: string) =>
      id === "flight-answer" ? card : id === "check-flight-config" ? { textContent: config } : null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  globals.window = { localStorage: null };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    asked.push(url);
    // Our own API and nothing else: any other address is an outside request.
    if (!url.startsWith("/api/check-flight?")) throw new Error(`outside request: ${url}`);
    switch (wire) {
      case "api":
        return w.app.dispatch(req(url, UA));
      case "odds":
        // The log named no plane by then: the API's estimate, marked as made without a lookup.
        return Response.json({ hasStarlink: null, flights: [], message: FR24_SHED_NOTE });
      case "network":
        throw new TypeError("Failed to fetch");
      case "http503":
        // A proxy's error page that happens to carry a well-formed answer.
        return Response.json({ hasStarlink: null, flights: [] }, { status: 503 });
      case "html":
        return new Response("<html>Bad gateway</html>", { status: 200 });
      case "empty_object":
        return Response.json({});
      case "null":
        return Response.json(null);
      case "array":
        return Response.json([]);
      case "hang":
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
    }
  }) as typeof fetch;
  // The script's own deadline, run at once: only a request that hangs meets it.
  if (wire === "hang") {
    globalThis.setTimeout = ((fn: () => void) => realTimeout(fn, 0)) as typeof setTimeout;
  }

  await import(`../src/client/entries/check-flight.ts?run=${++run}`);
  const refresh = JSON.parse(config as string).refresh === true;
  if (refresh) await settled.promise;
  return {
    sentConfig: JSON.parse(config as string) as { refresh: boolean; seenAt?: number },
    sentHeadline: headline(cardSent),
    sentText: readableText(cardSent),
    headline: headline(card.innerHTML),
    text: readableText(card.innerHTML),
    redrawn: card.innerHTML !== cardSent,
    busy: card.busy,
    asked,
  };
}

const headline = (html: string) => readableText(html.match(/<h2[^>]*>(.*?)<\/h2>/s)?.[1] ?? "");

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.setTimeout = realTimeout;
  globals.document = undefined;
  globals.window = undefined;
  setSystemTime();
});
afterAll(() => setAssignmentFetcher(null));

describe("a read-back no stands when the re-check gets no lookup's answer", () => {
  test("the page is sent as a no naming the logged plane, dated, and asks to be re-checked", async () => {
    const w = world("shed");
    const page = await open(w);
    expect(page.sentHeadline).toStartWith("No");
    expect(page.sentText).toContain("N1OLD");
    expect(page.sentText).toContain("Aircraft as of");
    expect(page.sentConfig.refresh).toBe(true);
    expect(page.sentConfig.seenAt).toBeGreaterThan(now - 6 * HOUR);
    expect(page.asked).toHaveLength(1);
  });

  for (const lookup of ["shed", "outage"] as const) {
    test(`lookup ${lookup}: the API answers with the same no, and the page keeps its own`, async () => {
      const w = world(lookup);
      // The API reads the last lookup back too, and says when it was.
      const api = await w.app.dispatch(
        req(`/api/check-flight?flight_number=UA457&date=${DATE}`, UA)
      );
      const body = await api.json();
      expect(api.status).toBe(200);
      expect(body.hasStarlink).toBe(false);
      expect(JSON.stringify(body)).toContain("N1OLD");
      expect(JSON.stringify(body)).not.toMatch(/chance/i);
      expect(body.read_back).toEqual({
        seen_at: expect.any(Number),
        lookup: lookup === "shed" ? "busy" : "failed",
      });

      const page = await open(w);
      expect(page.redrawn).toBe(false);
      expect(page.headline).toBe(page.sentHeadline);
      expect(page.headline).toStartWith("No");
      expect(page.text).toContain("N1OLD");
      expect(page.text).toContain("Aircraft as of");
      expect(page.text).not.toMatch(/chance/i);
      expect(page.busy).toBe(false);
    });
  }

  const noAnswer: Wire[] = [
    "odds",
    "network",
    "http503",
    "html",
    "empty_object",
    "null",
    "array",
    "hang",
  ];
  for (const wire of noAnswer) {
    test(`request ${wire}: the page keeps its no, dated, and stops showing as busy`, async () => {
      const w = world({ tail: "N1STR" });
      const page = await open(w, wire);
      expect(page.asked).toHaveLength(1);
      expect(page.redrawn).toBe(false);
      expect(page.headline).toStartWith("No");
      expect(page.text).toContain("N1OLD");
      expect(page.text).toContain("Aircraft as of");
      expect(page.busy).toBe(false);
      // Nothing reached the lookup, so nothing here could be a lookup's yes.
      expect(w.lookups()).toBe(0);
    });
  }

  test("the page as sent again after a shed re-check is the same no", async () => {
    // The clock is held while the page is sent twice: left running, a year's
    // turn between the two parted their headlines, though no answer had moved.
    setSystemTime(new Date());
    const w = world("shed");
    const first = await open(w);
    const again = await open(w);
    expect(again.sentHeadline).toBe(first.sentHeadline);
    expect(again.headline).toBe(first.sentHeadline);
  });
});

describe("a lookup that ran still redraws the page", () => {
  test("the same plane: the no is redrawn as made now, without the seen time", async () => {
    const page = await open(world({ tail: "N1OLD" }));
    expect(page.redrawn).toBe(true);
    expect(page.headline).toStartWith("No");
    expect(page.text).toContain("N1OLD");
    expect(page.text).not.toContain("Aircraft as of");
  });

  test("a swap onto another plane without Starlink: the no names the new plane", async () => {
    const page = await open(world({ tail: "N1NEW" }));
    expect(page.redrawn).toBe(true);
    expect(page.headline).toStartWith("No");
    expect(page.text).toContain("N1NEW");
    expect(page.text).not.toContain("N1OLD");
    expect(page.text).not.toContain("Aircraft as of");
  });

  test("a swap onto a Starlink plane: the page turns to yes", async () => {
    const page = await open(world({ tail: "N1STR" }));
    expect(page.redrawn).toBe(true);
    expect(page.headline).toStartWith("Yes");
    expect(page.text).toContain("N1STR");
    expect(page.text).not.toContain("N1OLD");
  });

  test("a lookup that found no departure: the page is redrawn as the API answers", async () => {
    const page = await open(world("empty"));
    expect(page.redrawn).toBe(true);
    expect(page.text).not.toContain("Aircraft as of");
  });
});

describe("a page sent as odds is redrawn as before", () => {
  // The log's plane reads as Starlink, and a yes is never read back: odds are sent.
  const UNLISTED = "N1UNT";
  test("lookup shed: the estimate is redrawn, since the page held no plane", async () => {
    const page = await open(world("shed", UNLISTED));
    expect(page.sentConfig.seenAt).toBeUndefined();
    expect(page.sentHeadline).not.toStartWith("No");
    expect(page.sentHeadline).not.toStartWith("Yes");
    expect(page.redrawn).toBe(true);
    expect(page.headline).not.toStartWith("Yes");
  });

  test("lookup shed: nothing turns a page into a yes", async () => {
    for (const logged of ["N1OLD", UNLISTED]) {
      const page = await open(world("shed", logged));
      expect(page.headline).not.toStartWith("Yes");
      expect(page.text).not.toContain('data-tone="yes"');
    }
  });

  test("request failed: the page stays as sent", async () => {
    const page = await open(world("shed", UNLISTED), "network");
    expect(page.redrawn).toBe(false);
    expect(page.busy).toBe(false);
  });
});

describe("the re-check's own rules", () => {
  const estimate = (message: string) => ({ hasStarlink: null, flights: [], message });

  test("the API's two notes for a lookup that did not answer are both read", () => {
    expect(lookupDidNotAnswer(estimate(`${FR24_SHED_NOTE} About 2% of flights.`))).toBe(true);
    expect(lookupDidNotAnswer(estimate(`${FR24_OUTAGE_NOTE} About 2% of flights.`))).toBe(true);
    // A leg's prefix comes before the note.
    expect(lookupDidNotAnswer(estimate(`LAX to ORD: ${FR24_SHED_NOTE}`))).toBe(true);
    // Where there is no estimate to show, the note doesn't promise one.
    expect(lookupDidNotAnswer(estimate("Live assignment lookup is busy. A partner's."))).toBe(true);
    expect(lookupDidNotAnswer(estimate("Aircraft assignment not yet published."))).toBe(false);
    expect(lookupDidNotAnswer({ hasStarlink: false, flights: [] })).toBe(false);
  });

  test("only a read-back answer is held, and only against a lookup that did not answer", () => {
    const shed = estimate(FR24_SHED_NOTE);
    expect(sentAnswerStands({ seenAt: now }, shed)).toBe(true);
    expect(sentAnswerStands({}, shed)).toBe(false);
    expect(sentAnswerStands({ seenAt: now }, estimate("Not yet published."))).toBe(false);
    expect(sentAnswerStands({ seenAt: now }, { hasStarlink: true, flights: [] })).toBe(false);
    // An estimate made without a lookup is never a yes, whatever it claims.
    expect(
      sentAnswerStands({ seenAt: now }, { hasStarlink: true, flights: [], message: FR24_SHED_NOTE })
    ).toBe(true);
  });

  test("an error body, a bad status and a body that is no answer all come back as none", async () => {
    const answers = (res: () => Response | Promise<Response>) =>
      fetchRecheck("/api/check-flight?x", async () => res(), 1000);
    expect(await answers(() => Response.json({ hasStarlink: false, flights: [] }))).not.toBeNull();
    expect(await answers(() => Response.json({ hasStarlink: null, flights: [] }))).not.toBeNull();
    expect(
      await answers(() => Response.json({ error: "Invalid date" }, { status: 400 }))
    ).toBeNull();
    expect(
      await answers(() => Response.json({ error: "x", hasStarlink: false, flights: [] }))
    ).toBeNull();
    expect(await answers(() => Response.json({ hasStarlink: "yes", flights: [] }))).toBeNull();
    expect(await answers(() => Response.json({ hasStarlink: true }))).toBeNull();
    expect(await answers(() => Response.json({ flights: [] }))).toBeNull();
    expect(await answers(() => new Response("", { status: 204 }))).toBeNull();
    expect(await answers(() => new Response("{", { status: 200 }))).toBeNull();
    expect(
      await answers(() => {
        throw new TypeError("Failed to fetch");
      })
    ).toBeNull();
  });

  test("a body that stalls after its headers ends at the deadline", async () => {
    const stalled = new Response(new ReadableStream({ start() {} }), { status: 200 });
    const began = Date.now();
    expect(await fetchRecheck("/api/check-flight?x", async () => stalled, 30)).toBeNull();
    expect(Date.now() - began).toBeLessThan(2000);
  });
});
