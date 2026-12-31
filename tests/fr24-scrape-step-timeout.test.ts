/**
 * A hung page.evaluate on an FR24 fleet page fails that scrape by name, in the
 * step's time, and still closes its page and context. On 3 Dec two such hangs
 * each ran to fleet-sync's 120 s deadline and the log never named the call.
 * No network: a fake browser stands in for Playwright and FR24.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Browser } from "playwright";
import {
  type FleetPageRow,
  readFleetPage,
  scrapeFlightRadar24Fleet,
} from "../src/scripts/flightradar24-scraper";
import { StepTimeoutError, withTimeout } from "../src/utils/sleep";

interface FakeRow {
  cells: string[];
}

interface FakeOpts {
  newContext?: () => Promise<unknown>;
  newPage?: () => Promise<unknown>;
  isVisible?: () => Promise<boolean>;
  /** Runs when a button of the consent box is pressed. */
  answer?: () => void;
  /** The page's own HTTP status; 200 when left out. */
  status?: number;
  count?: () => Promise<number>;
  /** Old-layout header rows for the expand loop. */
  tableRows?: FakeRow[];
  textContent?: (row: FakeRow) => Promise<string>;
  /** Answers the reads of the whole list, by number; [] rows when left out. */
  list?: (n: number) => Promise<{ text: string; rows: FleetPageRow[] }>;
}

const realNow = Date.now.bind(Date);
/** The fake page's waits return at once and move the clock on by this instead. */
let skipped = 0;
let clock: { mockRestore(): void };
beforeEach(() => {
  skipped = 0;
  clock = spyOn(Date, "now").mockImplementation(() => realNow() + skipped);
});
afterEach(() => clock.mockRestore());

function fakeBrowser(evaluate: (n: number) => Promise<unknown>, opts: FakeOpts = {}) {
  const closed: string[] = [];
  const clicked: string[] = [];
  let evaluations = 0;
  let listReads = 0;
  const frame = {};
  const handle = (row: FakeRow) => ({
    $$: async () =>
      row.cells.map((text) => ({
        textContent: () => (opts.textContent ? opts.textContent(row) : Promise.resolve(text)),
      })),
    click: async () => {
      clicked.push(row.cells[0]);
    },
  });
  const page: Record<string, unknown> = {
    goto: async () => {
      const status = opts.status ?? 200;
      return { status: () => status, ok: () => status < 300, headers: () => ({}) };
    },
    title: async () => "Hawaiian Airlines (HA) (HAL) fleet | Flightradar24",
    waitForTimeout: async (ms: number) => {
      skipped += ms;
    },
    locator: () => ({
      isVisible: opts.isVisible ?? (async () => false),
      count: opts.count ?? (async () => 0),
    }),
    keyboard: { press: async () => {} },
    click: async () => opts.answer?.(),
    waitForFunction: async () => {},
    // The last read of the rows runs the same function as the reads of the
    // whole list: it is the one that comes after the scroll and the page text.
    evaluate: async (fn: unknown) => {
      if (fn !== readFleetPage) return evaluate(++evaluations);
      if (evaluations >= 2) return { text: "", rows: await evaluate(++evaluations) };
      return (opts.list ?? (async () => ({ text: "", rows: [] })))(++listReads);
    },
    mainFrame: () => frame,
    on: () => page,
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
  return { browser, closed, clicked, listReads: () => listReads, scrolled: () => evaluations > 0 };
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
    const started = realNow();
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(realNow() - started).toBeLessThan(2000);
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
    const started = realNow();
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(realNow() - started).toBeLessThan(2000);
    expect(result.success).toBe(true);
    expect(result.aircraft).toHaveLength(1);
  });
});

describe("FR24 fleet scrape: the whole list, read early", () => {
  const whole = { text: "Number of aircraft1", rows: HA_ROWS };
  const untouched = () => Promise.reject(new Error("the slower steps were run"));

  test("a list that is there at once is read twice, and ends the scrape before the scroll", async () => {
    const { browser, closed, listReads } = fakeBrowser(untouched, { list: async () => whole });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.success).toBe(true);
    expect(result.aircraft).toEqual([{ registration: "N202HA", aircraftType: "Airbus A321-271N" }]);
    expect(listReads()).toBe(2);
    expect(closed).toEqual(["page", "context"]);
  });

  test("a list shorter than the page's own count is not taken; the next, whole one is", async () => {
    const { browser, listReads } = fakeBrowser(untouched, {
      list: async (n) => (n < 3 ? { ...whole, text: "Number of aircraft2" } : whole),
    });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.aircraft).toHaveLength(1);
    expect(listReads()).toBe(4);
  });

  test("a count that grows with its rows is not taken while it grows", async () => {
    const rows = [201, 202, 203, 204].map((n) => ({
      links: [
        { text: `N${n}HA`, href: `/data/aircraft/n${n}ha` },
        { text: "Airbus A321-271N", href: "/data/aircraft/a21n" },
      ],
      cells: [`N${n}HA`, "Airbus A321-271N"],
    }));
    const { browser } = fakeBrowser(untouched, {
      list: async (n) => {
        const drawn = rows.slice(0, n);
        return { text: `Number of aircraft${drawn.length}`, rows: drawn };
      },
    });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.aircraft).toHaveLength(4);
  });

  for (const later of ["-", "Loading..."]) {
    test(`"${later}" in a type's place is a type still to come`, async () => {
      const [row] = HA_ROWS;
      const early = {
        ...whole,
        rows: [{ links: row.links.slice(0, 1), cells: ["N202HA", later] }],
      };
      const typed = fakeBrowser(untouched, { list: async (n) => (n < 4 ? early : whole) });
      const a = await scrapeFlightRadar24Fleet("ha-hal", typed.browser, { stepTimeoutMs: 50 });
      expect(a.aircraft[0].aircraftType).toBe("Airbus A321-271N");

      const stalls = fakeBrowser(untouched, {
        list: (n) => (n < 3 ? Promise.resolve(early) : never()),
      });
      const b = await scrapeFlightRadar24Fleet("ha-hal", stalls.browser, { stepTimeoutMs: 50 });
      expect(b.aircraft).toEqual([{ registration: "N202HA", aircraftType: "" }]);
    });
  }

  test("a page that asks for consent is not read before it is answered", async () => {
    let answered = false;
    const { browser, listReads } = fakeBrowser(untouched, {
      isVisible: async () => !answered,
      list: async () => {
        expect(answered).toBe(true);
        return whole;
      },
      answer: () => {
        answered = true;
      },
    });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result).toMatchObject({ success: true, aircraft: [{ registration: "N202HA" }] });
    expect(listReads()).toBe(1);
  });

  test("a page that came as a refusal is not read early", async () => {
    const { browser, listReads } = fakeBrowser(untouched, { status: 403, list: async () => whole });
    await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    // The one read of the slower steps, 5 s after the load as before.
    expect(listReads()).toBe(1);
    expect(skipped).toBeGreaterThanOrEqual(5_000);
  });

  test("a whole list with a type missing waits for the type, and is used if the page then stalls", async () => {
    const [row] = HA_ROWS;
    const untyped = { ...whole, rows: [{ links: row.links.slice(0, 1), cells: ["N202HA", ""] }] };
    const typed = fakeBrowser(untouched, { list: async (n) => (n < 3 ? untyped : whole) });
    const a = await scrapeFlightRadar24Fleet("ha-hal", typed.browser, { stepTimeoutMs: 50 });
    expect(a.aircraft[0].aircraftType).toBe("Airbus A321-271N");

    const stalls = fakeBrowser(untouched, {
      list: (n) => (n < 3 ? Promise.resolve(untyped) : never()),
    });
    const b = await scrapeFlightRadar24Fleet("ha-hal", stalls.browser, { stepTimeoutMs: 50 });
    expect(b).toMatchObject({ success: true, aircraft: [{ registration: "N202HA" }] });
  });

  test("a stall that ends still gets its list from the slower steps", async () => {
    const { browser, listReads, scrolled } = fakeBrowser(untouched, {
      list: (n) => (n === 1 ? never() : Promise.resolve(whole)),
    });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result.success).toBe(true);
    expect(listReads()).toBe(2);
    expect(scrolled()).toBe(false);
  });

  test("a fleet the page counts as none is still a success, by the slower steps", async () => {
    const { browser } = fakeBrowser(async (n) => [undefined, "Number of aircraft0", []][n - 1], {
      list: async () => ({ text: "Number of aircraft0", rows: [] }),
    });
    const result = await scrapeFlightRadar24Fleet("ha-hal", browser, { stepTimeoutMs: 50 });
    expect(result).toMatchObject({ success: true, aircraft: [] });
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
