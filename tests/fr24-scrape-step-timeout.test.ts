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

interface FakeRow {
  cells: string[];
}

interface FakeOpts {
  newContext?: () => Promise<unknown>;
  newPage?: () => Promise<unknown>;
  isVisible?: () => Promise<boolean>;
  count?: () => Promise<number>;
  /** Old-layout header rows for the expand loop. */
  tableRows?: FakeRow[];
  textContent?: (row: FakeRow) => Promise<string>;
}

function fakeBrowser(evaluate: (n: number) => Promise<unknown>, opts: FakeOpts = {}) {
  const closed: string[] = [];
  const clicked: string[] = [];
  let evaluations = 0;
  const handle = (row: FakeRow) => ({
    $$: async () =>
      row.cells.map((text) => ({
        textContent: () => (opts.textContent ? opts.textContent(row) : Promise.resolve(text)),
      })),
    click: async () => {
      clicked.push(row.cells[0]);
    },
  });
  const page = {
    goto: async () => ({ status: () => 200, headers: () => ({}) }),
    title: async () => "Hawaiian Airlines (HA) (HAL) fleet | Flightradar24",
    waitForTimeout: async () => {},
    locator: () => ({
      isVisible: opts.isVisible ?? (async () => false),
      count: opts.count ?? (async () => 0),
    }),
    keyboard: { press: async () => {} },
    waitForFunction: async () => {},
    evaluate: () => evaluate(++evaluations),
    $$: async () => (opts.tableRows ?? []).map(handle),
    close: async () => {
      closed.push("page");
    },
  };
  const context = {
    newPage: opts.newPage ?? (async () => page),
    close: async () => {
      closed.push("context");
    },
  };
  const browser = { newContext: opts.newContext ?? (async () => context) } as unknown as Browser;
  return { browser, closed, clicked };
}

const never = () => new Promise<never>(() => {});

const HA_ROWS = [
  {
    links: [
      { text: "N202HA", href: "/data/aircraft/n202ha" },
      { text: "Airbus A321-271N", href: "/data/aircraft/a21n" },
    ],
    cells: ["N202HA", "Airbus A321-271N"],
  },
];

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
    const answers = [undefined, "Number of aircraft1", HA_ROWS];
    const { browser } = fakeBrowser(async (n) => answers[n - 1]);
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.success).toBe(true);
    expect(result.aircraft).toEqual([{ registration: "N202HA", aircraftType: "Airbus A321-271N" }]);
  });
});

describe("FR24 fleet scrape: steps with no timeout of their own", () => {
  const answers = [undefined, "Number of aircraft3", HA_ROWS];
  const healthy = async (n: number) => answers[n - 1];

  test("a hung link count fails the scrape by name and closes the page", async () => {
    const { browser, closed } = fakeBrowser(healthy, { count: never });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result).toMatchObject({ success: false, aircraft: [] });
    expect(result.error).toBe("FR24 ha-hal count did not return in 0.05s");
    expect(closed).toEqual(["page", "context"]);
  });

  test("a hung read in the old layout's expand loop fails the scrape by name", async () => {
    const { browser, closed, clicked } = fakeBrowser(healthy, {
      count: async () => 1,
      tableRows: [{ cells: ["Airbus A321neo", "2"] }, { cells: ["Boeing 717", "1"] }],
      textContent: (row) =>
        row.cells[0] === "Boeing 717" ? never() : Promise.resolve(row.cells[1]),
    });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.success).toBe(false);
    expect(result.error).toBe("FR24 ha-hal expand cell text did not return in 0.05s");
    expect(clicked).toEqual(["Airbus A321neo"]);
    expect(closed).toEqual(["page", "context"]);
  });

  test("the old layout's expand loop still clicks every count row and parses", async () => {
    const { browser, clicked } = fakeBrowser(healthy, {
      count: async () => 1,
      tableRows: [
        { cells: ["Airbus A321neo", "2"] },
        { cells: ["N202HA", "Airbus A321-271N"] },
        { cells: ["Boeing 717", "1"] },
      ],
    });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.success).toBe(true);
    expect(clicked).toEqual(["Airbus A321neo", "Boeing 717"]);
    expect(result.aircraft).toEqual([{ registration: "N202HA", aircraftType: "Airbus A321-271N" }]);
  });

  test("a hung new context or new page fails the scrape by name", async () => {
    const ctx = fakeBrowser(healthy, { newContext: never });
    const r1 = await scrapeFlightRadar24Fleet("qr-qtr", ctx.browser, { stepTimeoutMs: 50 });
    expect(r1.error).toBe("FR24 qr-qtr new context did not return in 0.05s");

    const pg = fakeBrowser(healthy, { newPage: never });
    const r2 = await scrapeFlightRadar24Fleet("qr-qtr", pg.browser, { stepTimeoutMs: 50 });
    expect(r2.error).toBe("FR24 qr-qtr new page did not return in 0.05s");
    expect(pg.closed).toEqual(["context"]);
  });

  test("a hung consent check ends the consent loop, as any consent error does, and the scrape goes on", async () => {
    const { browser } = fakeBrowser(
      async (n) => [undefined, "Number of aircraft1", HA_ROWS][n - 1],
      {
        isVisible: never,
      }
    );
    const started = Date.now();
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.success).toBe(true);
    expect(result.aircraft).toHaveLength(1);
  });
});

describe("withTimeout", () => {
  test("passes a value through and rejects a late one with StepTimeoutError", async () => {
    expect(await withTimeout(Promise.resolve(7), 50, "x")).toBe(7);
    expect(
      await withTimeout(new Promise(() => {}), 10, "slow step").catch((e) => e)
    ).toBeInstanceOf(StepTimeoutError);
  });
});
