/**
 * A hung page.evaluate on an FR24 fleet page fails that scrape by name, in the
 * step's time, and still closes its page and context. On 3 Dec two such hangs
 * each ran to fleet-sync's 120 s deadline and the log never named the call.
 * No network: a fake browser stands in for Playwright and FR24.
 */

import { describe, expect, test } from "bun:test";
import type { Browser } from "playwright";
import { scrapeFlightRadar24Fleet } from "../src/scripts/flightradar24-scraper";
import { StepTimeoutError, withTimeout } from "../src/utils/sleep";

function fakeBrowser(evaluate: (n: number) => Promise<unknown>) {
  const closed: string[] = [];
  let evaluations = 0;
  const page = {
    goto: async () => ({ status: () => 200, headers: () => ({}) }),
    title: async () => "Hawaiian Airlines (HA) (HAL) fleet | Flightradar24",
    waitForTimeout: async () => {},
    locator: () => ({ isVisible: async () => false, count: async () => 0 }),
    waitForFunction: async () => {},
    evaluate: () => evaluate(++evaluations),
    $$: async () => [],
    close: async () => {
      closed.push("page");
    },
  };
  const context = {
    newPage: async () => page,
    close: async () => {
      closed.push("context");
    },
  };
  const browser = { newContext: async () => context } as unknown as Browser;
  return { browser, closed };
}

describe("FR24 fleet scrape step timeout", () => {
  test("a page.evaluate that never returns fails the scrape by step name, and closes the page", async () => {
    const { browser, closed } = fakeBrowser(() => new Promise(() => {}));
    const started = Date.now();
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.success).toBe(false);
    expect(result.error).toBe("FR24 ha-hal scroll did not return in 0.05s");
    expect(closed).toEqual(["page", "context"]);
  });

  test("a hang later in the page is named too", async () => {
    const { browser } = fakeBrowser((n) => (n === 1 ? Promise.resolve() : new Promise(() => {})));
    const result = await scrapeFlightRadar24Fleet("qr-qtr", browser, { stepTimeoutMs: 50 });
    expect(result.error).toBe("FR24 qr-qtr page text did not return in 0.05s");
  });

  test("a page that answers in time still parses", async () => {
    const rows = [
      {
        links: [
          { text: "N202HA", href: "/data/aircraft/n202ha" },
          { text: "Airbus A321-271N", href: "/data/aircraft/a21n" },
        ],
        cells: ["N202HA", "Airbus A321-271N"],
      },
    ];
    const answers = [undefined, "Number of aircraft1", rows];
    const { browser } = fakeBrowser(async (n) => answers[n - 1]);
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.success).toBe(true);
    expect(result.aircraft).toEqual([{ registration: "N202HA", aircraftType: "Airbus A321-271N" }]);
  });
});

describe("withTimeout", () => {
  test("passes a value through and rejects a late one with StepTimeoutError", async () => {
    expect(await withTimeout(Promise.resolve(7), 50, "x")).toBe(7);
    await expect(withTimeout(new Promise(() => {}), 10, "slow step")).rejects.toBeInstanceOf(
      StepTimeoutError
    );
  });
});
