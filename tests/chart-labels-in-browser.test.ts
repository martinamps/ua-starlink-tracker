/**
 * The rollout charts as a phone draws them: no text on other text, none off
 * the screen, every marker named once, at the usual text size and at twice it.
 *
 * Each chart is drawn from made-up counts at set clocks, so the turn of the
 * year and the day United passes 880 are both seen here whatever day the
 * suite runs. The page holds the chart, the site's own stylesheet and nothing
 * else, in a column as wide as /install-rate's. Its fonts are not loaded, so
 * the text is as wide as it ever gets. Every request is refused.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Browser, type Page, chromium } from "playwright";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  CumulativeInstallsChart,
  MonthlyInstallsBars,
} from "../src/components/charts/cumulative-installs";
import { chartModel, plotLabels } from "../src/components/charts/rollout-math";
import { fmt } from "../src/components/ui/format";
import type { InstallRateStats } from "../src/utils/install-rate";
import { CHROMIUM, NO_CHROMIUM, browserDescribe, test } from "./browser";
import { CLOCK_DAYS, COUNTS, alaskaStats, unitedStats } from "./chart-label-fixture";
import { closeBrowser } from "./helpers";

let browser: Browser;
let page: Page;

const WIDTHS = [320, 360, 390, 768, 1280];

const chartOf = (stats: InstallRateStats) =>
  renderToStaticMarkup(
    createElement(CumulativeInstallsChart, { stats, accent: "#0ea5e9", airlineName: "United" })
  );

/** Every piece of text drawn, and what is wrong with where it sits. */
async function look(html: string, width: number, textSize: number) {
  await page.setViewportSize({ width, height: 900 });
  return page.evaluate(
    async ({ html, textSize }) => {
      document.documentElement.style.fontSize = `${textSize}%`;
      const main = document.querySelector("main") as HTMLElement;
      main.innerHTML = html;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const lines: Array<{ text: string; box: DOMRect }> = [];
      const walk = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const text = (n.nodeValue ?? "").trim();
        if (!text) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const box of range.getClientRects()) {
          if (box.width > 1) lines.push({ text, box });
        }
      }
      const faults: string[] = [];
      const screen = document.documentElement.clientWidth;
      lines.forEach(({ text, box: a }, i) => {
        if (a.left < 0 || a.right > screen) faults.push(`"${text}" off the screen`);
        for (const { text: other, box: b } of lines.slice(i + 1)) {
          const across = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const down = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          // A line's box is taller than its letters by about a quarter.
          if (across > 1 && down > a.height * 0.25) faults.push(`"${text}" on "${other}"`);
        }
      });
      return { faults, texts: lines.map((l) => l.text) };
    },
    { html, textSize }
  );
}

browserDescribe(import.meta.path, NO_CHROMIUM, "the rollout charts on a phone", () => {
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: CHROMIUM ?? undefined });
    const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block" });
    await context.route("**/*", (route) => route.abort());
    page = await context.newPage();
    const css = readFileSync(join(import.meta.dir, "..", "static", "tailwind.css"), "utf8");
    // The page's own gutters and the panel's padding, together, on each side.
    await page.setContent(
      `<!doctype html><style>${css}</style><body style="margin:0"><main style="max-width:50rem;margin:0 auto;padding:1rem 2.3rem"></main></body>`
    );
  }, 30_000);
  afterAll(() => closeBrowser(browser), 40_000);

  const cases: Array<readonly [string, () => InstallRateStats]> = [
    ...CLOCK_DAYS.flatMap((day) =>
      COUNTS.map((n) => [`United at ${n} on ${day}`, () => unitedStats(n, day)] as const)
    ),
    ...CLOCK_DAYS.map((day) => [`Alaska on ${day}`, () => alaskaStats(day)] as const),
  ];
  for (const [name, stats] of cases) {
    test(name, async () => {
      const s = stats();
      const model = chartModel(s);
      if (!model) throw new Error("no chart drawn");
      const html = chartOf(s);
      for (const width of WIDTHS) {
        for (const textSize of [100, 200]) {
          const { faults, texts } = await look(html, width, textSize);
          expect({ width, textSize, faults }).toEqual({ width, textSize, faults: [] });
          // Beside its marker or in the list below, each name is there once.
          const named = plotLabels(model).map((l) => fmt(l.value));
          expect(texts.filter((t) => named.includes(t)).sort()).toEqual([...named].sort());
        }
      }
    });
  }

  test("United's names stand beside their markers on a phone at the usual text size", async () => {
    const html = chartOf(unitedStats(803, "2026-12-26"));
    for (const width of [320, 360, 390]) {
      await look(html, width, 100);
      const inPlot = await page.evaluate(() => {
        const plot = (document.querySelector("figure > div") as HTMLElement).innerText;
        return ["803", "880"].filter((n) => plot.includes(n));
      });
      expect(inPlot).toEqual(["803", "880"]);
    }
  });

  test("Alaska's four stand beside their markers on a wide screen, in the list on a phone", async () => {
    const names = ["147", "171", "201", "379"];
    // In December the markers still stand too near the axis for their names.
    for (const day of CLOCK_DAYS.filter((d) => d >= "2027")) {
      const html = chartOf(alaskaStats(day));
      for (const [width, beside] of [
        [390, []],
        [1280, names],
      ] as const) {
        await look(html, width, 100);
        const inPlot = await page.evaluate((names) => {
          const plot = (document.querySelector("figure > div") as HTMLElement).innerText;
          return names.filter((n) => plot.includes(n));
        }, names);
        expect({ day, width, inPlot }).toEqual({ day, width, inPlot: [...beside] });
      }
    }
  });

  test("the monthly bars are one width and carry a count at every size", async () => {
    const stats = unitedStats(885, "2027-01-15");
    const tallest = fmt(Math.max(...stats.months.map((m) => m.installs)));
    const html = renderToStaticMarkup(createElement(MonthlyInstallsBars, { stats, accent: "red" }));
    for (const width of WIDTHS) {
      for (const textSize of [100, 200]) {
        const { faults, texts } = await look(html, width, textSize);
        expect({ width, textSize, faults }).toEqual({ width, textSize, faults: [] });
        expect(texts).toContain(tallest);
        const spread = await page.evaluate(() => {
          const w = [...document.querySelectorAll("figure [title]")].map(
            (b) => b.getBoundingClientRect().width
          );
          return Math.max(...w) - Math.min(...w);
        });
        expect(spread).toBeLessThan(1);
      }
    }
  });
});
