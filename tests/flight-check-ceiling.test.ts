/**
 * The store's extension (1.2.0) asks United's flight check for every card on
 * a Google Flights page and carries no mark: a browser's agent, no referrer,
 * no origin, no `client`. Paging through dates sent up to 187 calls a minute
 * from one address against a ceiling of 100, and a refused lookup draws no
 * badge. Such a call (telemetry's `direct`) is now counted in the address's
 * extension bucket: 300 a minute, shared with the tagged extension.
 *
 * Everything here is about how wide that room is, and that it is no wider.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { classifyVisitSource, metrics } from "../src/observability/metrics";
import { API_RATE_LIMIT, EXTENSION_RATE_LIMIT, createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const UA_HOST = "unitedstarlinktracker.com";
const HUB_HOST = "airlinestarlinktracker.com";
const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
/** What Chrome puts on a service worker's plain fetch to a host it holds permission for. */
const STORE_EXTENSION = { "User-Agent": CHROME_UA, "Sec-Fetch-Site": "none" };
const CHECK = "/api/check-flight?flight_number=UA123&date=2026-12-01";

// An answered check of a flight we hold no row for asks the lookup vendor
// which plane flies it. Only the count of answers matters here, so the vendor
// is a stand-in that knows nothing.
beforeAll(() => setAssignmentFetcher(async () => []));
afterAll(() => setAssignmentFetcher(null));

let nextAddress = 0;
function address(): string {
  nextAddress++;
  return `203.0.113.${nextAddress}`;
}

type Call = { path?: string; host?: string; headers?: Record<string, string>; method?: string };

function limiter() {
  const app = createApp(openSnapshot());
  const send = (ip: string, call: Call = {}) =>
    app.dispatch(
      req(call.path ?? CHECK, call.host ?? UA_HOST, {
        method: call.method ?? "GET",
        headers: { ...(call.headers ?? STORE_EXTENSION), "cf-connecting-ip": ip },
      })
    );
  /** How many calls one address is answered before its first refusal, up to `n` sent. */
  const answeredOf = async (n: number, call: Call = {}, ip = address()) => {
    for (let i = 0; i < n; i++) {
      if ((await send(ip, call)).status === 429) return i;
    }
    return n;
  };
  return { send, answeredOf };
}

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

function captureIncrements() {
  const calls: Array<{ name: string; tags: Record<string, unknown> }> = [];
  const original = metrics.increment;
  metrics.increment = (name, tags) => {
    calls.push({ name, tags: (tags ?? {}) as Record<string, unknown> });
    original(name, tags);
  };
  restore = () => {
    metrics.increment = original;
  };
  return calls;
}

describe("the store extension's calls to United's flight check", () => {
  test("one address is answered 300 times in a minute and refused at 301", async () => {
    const { send } = limiter();
    const ip = address();
    const statuses: number[] = [];
    for (let i = 0; i <= EXTENSION_RATE_LIMIT; i++) statuses.push((await send(ip)).status);
    expect(EXTENSION_RATE_LIMIT).toBe(300);
    expect(statuses.slice(0, EXTENSION_RATE_LIMIT)).not.toContain(429);
    expect(statuses[EXTENSION_RATE_LIMIT]).toBe(429);
  });

  test("the limiter reads the word telemetry gives the call", () => {
    const url = new URL(`https://${UA_HOST}${CHECK}`);
    const call = new Request(url, { headers: STORE_EXTENSION });
    expect(classifyVisitSource(call, url, "browser")).toBe("direct");
  });

  test("the count is per address", async () => {
    const { answeredOf } = limiter();
    expect(await answeredOf(EXTENSION_RATE_LIMIT + 1)).toBe(EXTENSION_RATE_LIMIT);
    expect(await answeredOf(EXTENSION_RATE_LIMIT + 1)).toBe(EXTENSION_RATE_LIMIT);
  });
});

describe("no wider than that", () => {
  const elsewhere: Array<[string, Record<string, string>]> = [
    ["a referrer from another site", { Referer: "https://example.com/flights" }],
    ["an origin from another site", { Origin: "https://example.com" }],
    ["a search engine's page", { Referer: "https://www.google.com/travel/flights" }],
    [
      "another extension's origin",
      { Origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" },
    ],
    ["a cross-site fetch that hides its referrer", { "Sec-Fetch-Site": "cross-site" }],
    ["our own page's fetch", { "Sec-Fetch-Site": "same-origin" }],
    [
      "our own page's fetch, with its referrer",
      { "Sec-Fetch-Site": "same-origin", Referer: `https://${UA_HOST}/check-flight` },
    ],
  ];
  for (const [name, extra] of elsewhere) {
    test(`${name} keeps the shared ${API_RATE_LIMIT}`, async () => {
      const { answeredOf } = limiter();
      const headers = { ...STORE_EXTENSION, ...extra };
      expect(await answeredOf(EXTENSION_RATE_LIMIT + 1, { headers })).toBe(API_RATE_LIMIT);
    });
  }

  test("a caller that sends no fetch metadata keeps the shared 100", async () => {
    const { answeredOf } = limiter();
    const headers = { "User-Agent": CHROME_UA };
    expect(await answeredOf(EXTENSION_RATE_LIMIT + 1, { headers })).toBe(API_RATE_LIMIT);
  });

  const notBrowsers: Array<[string, Record<string, string>]> = [
    ["no agent", {}],
    ["curl", { "User-Agent": "curl/8.5.0" }],
    ["a script", { "User-Agent": "python-requests/2.32.3" }],
    ["Googlebot's name", { "User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" }],
    ["our own live check", { "User-Agent": `${CHROME_UA} ua-starlink-live-check/2 (bot)` }],
    [
      "the known scraper's agent",
      {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36",
      },
    ],
  ];
  for (const [name, agent] of notBrowsers) {
    test(`${name} keeps the shared 100, whatever else it sends`, async () => {
      const { answeredOf } = limiter();
      const headers = { ...agent, "Sec-Fetch-Site": "none" };
      expect(await answeredOf(EXTENSION_RATE_LIMIT + 1, { headers })).toBe(API_RATE_LIMIT);
    });
  }

  const otherRoutes: Array<[string, Call]> = [
    ["another API route", { path: "/api/fleet-summary" }],
    ["the route predictor", { path: "/api/predict-flight?flight_number=UA123" }],
    ["the flight check under a longer path", { path: "/api/check-flight/" }],
    ["the hub's flight check", { path: CHECK, host: HUB_HOST }],
    [
      "the hub's any-airline check",
      { path: "/api/check-any-flight?flight_number=UA123", host: HUB_HOST },
    ],
    ["a flight page", { path: "/check-flight/UA123" }],
    ["the badge", { path: "/badge.svg" }],
    ["an MCP call", { path: "/mcp", method: "POST" }],
    ["a preflight of the flight check", { method: "OPTIONS" }],
    ["a HEAD of the flight check", { method: "HEAD" }],
  ];
  for (const [name, call] of otherRoutes) {
    test(`${name} keeps its 100 for the same caller`, async () => {
      const { answeredOf } = limiter();
      expect(await answeredOf(EXTENSION_RATE_LIMIT + 1, call)).toBe(API_RATE_LIMIT);
    });
  }

  test("tagged and untagged extension calls share one 300, not 300 each", async () => {
    const { send, answeredOf } = limiter();
    const ip = address();
    const tagged = { path: `${CHECK}&client=ext-2.5.0`, headers: { "User-Agent": CHROME_UA } };
    expect(await answeredOf(200, tagged, ip)).toBe(200);
    expect(await answeredOf(200, {}, ip)).toBe(100);
    expect((await send(ip, tagged)).status).toBe(429);
    expect((await send(ip)).status).toBe(429);
  });

  test("an address gets no more in all than a client mark already bought it", async () => {
    const { answeredOf } = limiter();
    const ip = address();
    const shapes: Call[] = [
      {},
      { path: `${CHECK}&client=ext-2.5.0` },
      { path: `${CHECK}&client=ext-1.2.0`, headers: { "User-Agent": CHROME_UA } },
      { headers: { "User-Agent": CHROME_UA } },
      { headers: { ...STORE_EXTENSION, Referer: "https://example.com/" } },
      { headers: { ...STORE_EXTENSION, "Sec-Fetch-Site": "same-origin" } },
      { headers: { "User-Agent": "curl/8.5.0", "Sec-Fetch-Site": "none" } },
      { path: "/api/fleet-summary" },
    ];
    let answered = 0;
    for (const shape of shapes) answered += await answeredOf(EXTENSION_RATE_LIMIT + 1, shape, ip);
    expect(answered).toBe(EXTENSION_RATE_LIMIT + API_RATE_LIMIT);
  });

  test("a spent extension bucket leaves the address's other calls their own 100", async () => {
    const { answeredOf } = limiter();
    const ip = address();
    expect(await answeredOf(EXTENSION_RATE_LIMIT + 1, {}, ip)).toBe(EXTENSION_RATE_LIMIT);
    const ownPage = { headers: { ...STORE_EXTENSION, "Sec-Fetch-Site": "same-origin" } };
    expect(await answeredOf(API_RATE_LIMIT + 1, ownPage, ip)).toBe(API_RATE_LIMIT);
  });
});

describe("what a refused call is told, and what is counted", () => {
  async function refusal(call: Call, sent: number) {
    const { send } = limiter();
    const ip = address();
    let last: Response | null = null;
    for (let i = 0; i <= sent; i++) last = await send(ip, call);
    if (!last) throw new Error("nothing sent");
    return { status: last.status, headers: [...last.headers].sort(), body: await last.text() };
  }

  test("the 429 is the one every other caller gets, byte for byte", async () => {
    const direct = await refusal({}, EXTENSION_RATE_LIMIT);
    const shared = await refusal({ headers: { "User-Agent": CHROME_UA } }, API_RATE_LIMIT);
    expect(direct.status).toBe(429);
    expect(direct).toEqual(shared);
    expect(direct.headers).toContainEqual(["retry-after", "60"]);
  });

  test("the refusal's metric has the same tag keys, and names the bucket that refused", async () => {
    const calls = captureIncrements();
    await refusal({ headers: { "User-Agent": CHROME_UA } }, API_RATE_LIMIT);
    const shared = calls.filter((c) => c.name === "http.rate_limited");
    calls.length = 0;
    await refusal({}, EXTENSION_RATE_LIMIT);
    const direct = calls.filter((c) => c.name === "http.rate_limited");
    expect(shared.length).toBe(1);
    expect(direct.length).toBe(1);
    expect(Object.keys(direct[0].tags).sort()).toEqual(Object.keys(shared[0].tags).sort());
    expect(shared[0].tags).toMatchObject({ bucket: "api", client_class: "browser" });
    expect(direct[0].tags).toMatchObject({
      route: "/api/check-flight",
      bucket: "ext",
      client_class: "browser",
      airline: "united",
    });
    const counted = calls.filter((c) => c.name === "http.request");
    expect(counted.length).toBe(EXTENSION_RATE_LIMIT + 1);
    expect(counted.at(-1)?.tags).toMatchObject({ status_code: 429, visit_source: "direct" });
  });
});
