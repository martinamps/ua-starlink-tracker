/**
 * Every search box in Chromium: an email address, a name and a booking code
 * typed into it stay neither in the address bar nor in what the analytics
 * script sends. With scripts off no analytics runs, and the same forms still
 * answer.
 *
 * Nothing leaves this machine: a server of the test's own answers for the
 * three sites and the analytics, each under a .localhost name, and rewrites
 * their real names in what it serves. The analytics script it serves is a
 * stand-in that reports the page address as the real one does
 * (location.href, on load and on leaving).
 */

import type { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect } from "bun:test";
import { type Browser, type Page, chromium } from "playwright";
import { canonicalFlightInput } from "../src/airlines/flight-number";
import { SITES } from "../src/airlines/registry";
import { setAssignmentFetcher } from "../src/api/flight-verdict";
import { createApp } from "../src/server/app";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { closeBrowser, snapshotInMemory } from "./helpers";

const UA = "united.localhost";
const AS = "alaska.localhost";
const HUB = "airline.localhost";
const STAND_IN = "analytics.localhost";
const REAL: Record<string, string> = {
  [UA]: SITES.united.canonicalHost,
  [AS]: SITES.alaska.canonicalHost,
  [HUB]: SITES.airline.canonicalHost,
  [STAND_IN]: new URL(SITES.united.analytics?.scriptSrc ?? "").host,
};

const TYPED = ["someone@example.com", "Maria Garcia", "KQRTZX"];
const DAY = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

/** The pages that carry a box: each site's own, and one of each family. */
const PAGES: Array<[string, string]> = [
  [UA, "/"],
  [UA, "/check-flight"],
  [UA, "/check-flight/UA544"],
  [UA, "/check-flight/hello"],
  [UA, "/check-trip"],
  [UA, "/fleet"],
  [UA, "/route-planner"],
  [UA, "/how-to-check"],
  [UA, "/live-tv"],
  [AS, "/"],
  [AS, "/check-flight"],
  [AS, "/fleet"],
  [AS, "/route-planner"],
  [HUB, "/"],
  [HUB, "/fleet"],
  [HUB, "/routes/SFO-ZZZ"],
  [HUB, "/airlines/qatar"],
  [HUB, `/check-flight/VS3/${DAY}`],
];

let browser: Browser;
let db: Database;
let server: ReturnType<typeof Bun.serve>;
const at = (host: string) => `http://${host}:${server.port}`;
/** Each page address the analytics got. */
let sent: string[] = [];
let calls = 0;

const STAND_IN_SCRIPT = `(() => {
  const to = new URL("/event", document.currentScript.src);
  const say = () => navigator.sendBeacon(to, location.href + " " + document.referrer);
  say();
  addEventListener("pagehide", say);
})()`;

/** Whether `address` holds `typed`, in any spelling an address gives it. */
function holds(address: string, typed: string): boolean {
  const bare = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  let plain = address.replace(/\+/g, " ");
  try {
    plain = decodeURIComponent(plain);
  } catch {
    // Read as it stands.
  }
  return bare(plain).includes(bare(typed));
}

async function open(host: string, path: string, javaScriptEnabled: boolean): Promise<Page> {
  const context = await browser.newContext({ serviceWorkers: "block", javaScriptEnabled });
  context.setDefaultTimeout(5_000);
  const page = await context.newPage();
  await page.goto(`${at(host)}${path}`, { waitUntil: "load" });
  return page;
}

/** The visible text boxes of a page, by position. */
const BOXES = 'input:not([type]), input[type="text"], input[type="search"], textarea';

async function typeInto(page: Page, box: number, text: string): Promise<void> {
  const field = page.locator(BOXES).nth(box);
  await field.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.type(text);
}

/** Sends the box's form as Enter does, its other required fields filled. */
async function send(page: Page, box: number): Promise<void> {
  const field = page.locator(BOXES).nth(box);
  const form = field.locator("xpath=ancestor::form");
  if ((await form.count()) > 0) {
    for (const other of await form.locator("input[required]").all()) {
      if ((await other.inputValue()) !== "") continue;
      await other.fill((await other.getAttribute("type")) === "date" ? DAY : "SFO");
    }
  }
  await field.press("Enter");
}

browserDescribe(import.meta.path, NO_CHROMIUM, "typed text stays out of every address", () => {
  beforeAll(async () => {
    db = snapshotInMemory();
    const app = createApp(db);
    setAssignmentFetcher(async () => []);
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        const url = new URL(req.url);
        const host = url.hostname;
        if (host === STAND_IN) {
          if (url.pathname !== "/event") {
            return new Response(STAND_IN_SCRIPT, {
              headers: { "Content-Type": "text/javascript" },
            });
          }
          sent.push(await req.text());
          return new Response(null, { status: 202 });
        }
        const asSent = new Headers(req.headers);
        asSent.set("host", REAL[host]);
        const res = await app.dispatch(
          new Request(`http://x${url.pathname}${url.search}`, {
            method: req.method,
            headers: asSent,
            redirect: "manual",
          }),
          // A caller of its own each time: the page limit counts by address.
          {
            requestIP: () => ({
              address: `127.0.${++calls >> 8}.${calls & 255}`,
              family: "IPv4",
              port: 1,
            }),
          }
        );
        const headers = new Headers(res.headers);
        headers.delete("strict-transport-security");
        // Names the analytics by its real host.
        headers.delete("content-security-policy");
        const here = (text: string) =>
          Object.entries(REAL).reduce(
            (t, [name, real]) => t.replaceAll(`https://${real}`, `http://${name}:${server.port}`),
            text
          );
        const to = headers.get("location");
        if (to) headers.set("location", here(to));
        const html = (headers.get("content-type") ?? "").includes("text/html");
        const body = html ? here(await res.text()) : await res.arrayBuffer();
        return new Response(res.status === 304 ? null : body, { status: res.status, headers });
      },
    });
    browser = await chromium.launch({
      executablePath: CHROMIUM ?? undefined,
      timeout: 30_000,
      args: ["--host-resolver-rules=MAP *.localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
  }, 40_000);

  afterAll(async () => {
    setAssignmentFetcher(null);
    await closeBrowser(browser);
    server?.stop(true);
    db?.close();
  });

  for (const [host, path] of PAGES) {
    test(`${host}${path}: no box leaves typed text in an address`, async () => {
      const page = await open(host, path, true);
      try {
        const boxes = await page
          .locator(BOXES)
          .evaluateAll((els) =>
            els.flatMap((el, i) => (el.checkVisibility() ? [{ i, id: el.id }] : []))
          );
        expect(boxes.length, "a box to type in").toBeGreaterThan(0);
        for (const { i, id } of boxes) {
          for (const typed of TYPED) {
            sent = [];
            await page.goto(`${at(host)}${path}`, { waitUntil: "load" });
            await typeInto(page, i, typed);
            const held = await page.locator(BOXES).nth(i).inputValue();
            await send(page, i);
            await page.waitForLoadState("load");
            await page.waitForTimeout(100);
            const bar = page.url();
            const what = `${id} given “${typed}”`;
            expect(holds(bar, held), `${what}: the bar shows ${bar}`).toBe(false);
            // Leaving sends the page's address once more.
            await page.goto("about:blank");
            await page.waitForTimeout(50);
            expect(
              sent.filter((a) => holds(a, held)),
              `${what}: sent`
            ).toEqual([]);
            expect(sent.length, "the stand-in reports each page").toBeGreaterThan(0);
          }
        }
      } finally {
        await page.context().close();
      }
    }, 120_000);
  }

  for (const js of [true, false]) {
    test(`scripts ${js ? "on" : "off"}: the page says why, its box holds the text, and Back and reload are plain`, async () => {
      for (const host of [UA, AS]) {
        for (const typed of TYPED) {
          const read = canonicalFlightInput(typed);
          const page = await open(host, "/", js);
          try {
            await page.locator("#home-flight-search-number").fill(typed);
            await page.locator("#home-flight-search-number").press("Enter");
            await page.waitForURL(/\/check-flight/);
            expect(await page.textContent("h1")).toContain(`“${read}” isn't a flight number`);
            expect(await page.inputValue("#check-flight-form-number")).toBe(read);
            if (js) {
              await page.reload({ waitUntil: "load" });
              expect(page.url()).toBe(`${at(host)}/check-flight`);
              expect(await page.textContent("h1")).not.toContain("isn't a flight number");
            }
            await page.goBack({ waitUntil: "load" });
            expect(page.url()).toBe(`${at(host)}/`);
          } finally {
            await page.context().close();
          }
        }
      }
    }, 60_000);

    test(`scripts ${js ? "on" : "off"}: what the site reads still reaches its page`, async () => {
      const cases: Array<[string, string, string, RegExp]> = [
        [UA, "#home-flight-search-number", "UA544", /\/check-flight\/UA544(?:\/|$)/],
        [UA, "#home-flight-search-number", "544", /\/check-flight\/UA544(?:\/|$)/],
        [UA, "#home-flight-search-number", "United 544", /\/check-flight\/UA544(?:\/|$)/],
        [UA, "#home-flight-search-number", "ord to lax", /\/route-planner\/ORD\/LAX/],
        [UA, "#home-flight-search-number", "G7 4174", /\/check-flight\/UA4174/],
        [AS, "#home-flight-search-number", "as 1", /\/check-flight\/AS1(?:\/|$)/],
        [UA, "#fleet-q", "737", /\/fleet\?q=737$/],
        [HUB, "#fleet-q", "UA544", /united\.localhost.*\/check-flight\/UA544$/],
      ];
      for (const [host, box, typed, to] of cases) {
        const page = await open(host, box === "#fleet-q" ? "/fleet" : "/", js);
        try {
          await page.locator(box).fill(typed);
          await page.locator(box).press("Enter");
          await page.waitForURL(to);
          expect(page.url(), typed).toMatch(to);
        } finally {
          await page.context().close();
        }
      }
    }, 60_000);
  }

  test("a link that holds such a text is answered, and counted, at the plain address", async () => {
    for (const [host, path, plain] of [
      [UA, "/check-flight/Maria%20Garcia", "/check-flight"],
      [UA, "/check-flight?q=Maria+Garcia", "/check-flight"],
      [UA, "/check-flight?flight_number=Maria+Garcia", "/check-flight"],
      [UA, "/fleet?q=Maria+Garcia", "/fleet"],
      [HUB, "/?flight_number=Maria+Garcia", "/"],
      [HUB, "/fleet?q=Maria+Garcia", "/fleet"],
      [HUB, "/routes/?from=Maria+Garcia&to=SFO", "/routes/"],
      [HUB, `/check-flight/VS3/${DAY}?aircraft_type=Maria+Garcia`, `/check-flight/VS3/${DAY}`],
    ]) {
      sent = [];
      const page = await open(host, path, true);
      try {
        await page.waitForTimeout(100);
        expect(page.url(), path).toBe(`${at(host)}${plain}`);
        expect(sent.length, path).toBeGreaterThan(0);
        expect(sent.filter((a) => holds(a, "Maria Garcia"))).toEqual([]);
      } finally {
        await page.context().close();
      }
    }
  }, 60_000);

  test("the planner's boxes still hold what a link brought, and say why it is no airport", async () => {
    for (const [host, query, box] of [
      [UA, "origin=Maria+Garcia&destination=SFO", "#origin"],
      [AS, "origin=SFO&destination=Maria+Garcia", "#destination"],
    ]) {
      sent = [];
      const page = await open(host, `/route-planner?${query}`, true);
      try {
        await page.getByText(/No airport matches “Maria Garcia”/i).waitFor();
        expect((await page.inputValue(box)).toLowerCase()).toBe("maria garcia");
        expect(holds(page.url(), "Maria Garcia")).toBe(false);
        await page.goto("about:blank");
        expect(sent.filter((a) => holds(a, "Maria Garcia"))).toEqual([]);
      } finally {
        await page.context().close();
      }
    }
    // A whole route in one box, sent before the script split it.
    const page = await open(UA, "/route-planner?origin=SFO-EWR&destination=", true);
    try {
      expect(await page.inputValue("#origin")).toBe("SFO-EWR");
    } finally {
      await page.context().close();
    }
  }, 60_000);
});
