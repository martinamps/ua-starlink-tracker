/**
 * What a visitor types that is no flight, plane or airport is answered at the
 * page's plain address, which is in the bar before the analytics script reads
 * it, and a trace or a log line says only that there was such a text
 * (typed-text-stays-out-in-browser.test.ts has the browser's half).
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { type CheckAnyBody, hubAnswerPath } from "../src/client/flight-search";
import { tracer } from "../src/observability/tracer";
import { createApp } from "../src/server/app";
import { openSnapshot, req } from "./helpers";

const app = createApp(openSnapshot());
const UA = SITES.united.canonicalHost;
const AS = SITES.alaska.canonicalHost;
const HUB = SITES.airline.canonicalHost;
const TYPED = ["someone@example.com", "Maria Garcia", "KQRTZX"];
const DAY = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

let restore: Array<() => void> = [];
afterEach(() => {
  for (const r of restore) r();
  restore = [];
});

async function get(path: string, host: string) {
  const res = await app.dispatch(req(path, host));
  return { status: res.status, to: res.headers.get("location"), html: await res.text() };
}

/** The path the page puts in the address bar, before the analytics script. */
function shown(html: string): string | null {
  const at = html.match(/<script>history\.replaceState\(null,"",("[^"]*")\+location\.hash\)/);
  if (!at) return null;
  const analytics = html.indexOf("/js/script.js");
  if (analytics >= 0) expect(at.index).toBeLessThan(analytics);
  return JSON.parse(at[1]);
}

/** The tags of every request span while `fn` runs. */
async function spansOf(fn: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const spans: Record<string, unknown>[] = [];
  const spy = spyOn(tracer, "trace").mockImplementation(((
    _name: string,
    run: (s: unknown) => unknown
  ) => {
    const tags: Record<string, unknown> = {};
    spans.push(tags);
    return run({
      addTags: (t: Record<string, unknown>) => Object.assign(tags, t),
      setTag: (k: string, v: unknown) => {
        tags[k] = v;
      },
      context: () => null,
    });
  }) as typeof tracer.trace);
  restore.push(() => spy.mockRestore());
  await fn();
  return spans;
}

describe("the page of a text nobody could read", () => {
  const cases: Array<[string, (typed: string) => string, string, number]> = [
    [UA, (t) => `/check-flight/${t}`, "/check-flight", 404],
    [UA, (t) => `/check-flight/${t}/${DAY}`, "/check-flight", 404],
    [AS, (t) => `/check-flight/${t}`, "/check-flight", 404],
    [UA, (t) => `/check-flight?q=${t}`, "/check-flight", 200],
    [
      UA,
      (t) => `/check-flight?q=${t}&utm_source=opensearch`,
      "/check-flight?utm_source=opensearch",
      200,
    ],
    [UA, (t) => `/fleet?q=${t}`, "/fleet", 200],
    [HUB, (t) => `/fleet?q=${t}`, "/fleet", 200],
    [HUB, (t) => `/?flight_number=${t}&x=1`, "/?x=1", 200],
    [HUB, (t) => `/routes/?from=${t}&to=SFO`, "/routes/", 200],
    [HUB, (t) => `/check-flight/VS3/${DAY}?aircraft_type=${t}`, `/check-flight/VS3/${DAY}`, 200],
  ];
  for (const [host, path, plain, status] of cases) {
    test(`${host}${path("…")} shows ${plain}, and still holds the text`, async () => {
      for (const typed of TYPED) {
        const r = await get(path(encodeURIComponent(typed)), host);
        expect([r.status, r.to], typed).toEqual([status, null]);
        expect(shown(r.html), typed).toBe(plain);
        expect(r.html, typed).toContain(`value="${typed}"`);
      }
    });
  }

  test("an address the site reads stays as it is", async () => {
    for (const [host, path] of [
      [UA, "/check-flight"],
      [UA, "/check-flight/UA544"],
      [UA, `/check-flight/UA544/${DAY}`],
      [UA, "/check-flight/DL123"],
      [UA, "/fleet?q=737"],
      [HUB, "/?flight_number=LX23"],
      [HUB, "/routes/?from=Paris&to=SFO"],
      [HUB, `/check-flight/QR1/${DAY}?origin=DOH&destination=LHR`],
    ]) {
      expect(shown((await get(path, host)).html), path).toBeNull();
    }
  });

  test("markup in the text is printed, not run", async () => {
    const text = encodeURIComponent("</script><img src=x>");
    for (const path of [`/check-flight/${text}`, `/fleet?q=${text}`]) {
      expect((await get(path, UA)).html, path).not.toContain("<img src=x>");
    }
  });
});

test("a typed aircraft type is in the hub answer's address only once it is read", () => {
  const asked = new URLSearchParams({ date: DAY, aircraft_type: "Maria Garcia", origin: "LHR" });
  const said = (answer: string) => ({ airline_statement: { answer } }) as unknown as CheckAnyBody;
  for (const unread of ["needs_type", "other_type"]) {
    expect(hubAnswerPath("VS3", asked, {}, said(unread))).toBe(
      `/check-flight/VS3/${DAY}?origin=LHR`
    );
  }
  expect(hubAnswerPath("VS3", asked, {}, said("likely"))).toContain("aircraft_type=");
});

describe("our own traces and logs", () => {
  test("a request span keeps a flight's path, and of other text only that it was one", async () => {
    const spans = await spansOf(async () => {
      for (const typed of TYPED) {
        await get(`/check-flight/${encodeURIComponent(typed)}/${DAY}`, UA);
        await get(`/check-flight/${encodeURIComponent(typed)}`, HUB);
        await get(`/fleet?q=${encodeURIComponent(typed)}`, UA);
      }
      await get(`/check-flight/UA544/${DAY}`, UA);
    });
    const urls = spans.map((s) => s["http.url"]).filter(Boolean);
    expect(new Set(urls)).toEqual(
      new Set(["/check-flight/(not a flight number)", "/fleet", `/check-flight/UA544/${DAY}`])
    );
    for (const typed of TYPED) expect(JSON.stringify(spans)).not.toContain(typed);
  });
});
