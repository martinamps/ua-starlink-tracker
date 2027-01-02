/**
 * Renders static/og.html headlessly and saves 1200x630 .webp social cards.
 *
 * Pulls live counts from /api/fleet-summary (or a per-tenant /api/data) so the
 * hero number and rollout curve stay current. Run via `bun run generate-og` or
 * the daily GitHub Action.
 */
import "../src/playwright-env";
import path from "node:path";
import { type Page, chromium } from "playwright";
import { BY_TYPE_CARD_CAPTION, trackingMethod } from "../src/airlines/published-count";
import { AIRLINES, type AirlineConfig, SITES, siteForAirline } from "../src/airlines/registry";
import { formatFactDate } from "../src/airlines/rollout-facts";
import { pctWhole } from "../src/components/ui/format";
import { isBulkGid } from "../src/database/database";
import { denominatorIsPublishable, shareCardFile } from "../src/utils/share-cards";

const OG_HTML = path.resolve(import.meta.dir, "../static/og.html");
const OUT_DIR = path.resolve(import.meta.dir, "../static");
const HUB_HOST = SITES.airline.canonicalHost;
const W = 1200;
const H = 630;

export interface Summary {
  airlines: Array<{
    code: string;
    name: string;
    installed: number;
    total: number;
    /** Null where the pages give no share. No card reads it. */
    percentage: number | null;
    /** The airline's own dated count, present only while that airline's site
     * leads with it (leadCount). */
    airlineCount?: { installed: number; total: number; asOf: string };
    /** The same count over the aircraft `installed` counts, present only while
     * the hub's pages lead that airline's row with it (rowLead). Absent from a
     * server that predates it. */
    airlineOperatedCount?: { installed: number; total: number; asOf: string };
  }>;
}
export interface ApiData {
  starlinkPlanes: Array<{ DateFound: string | null; sheet_gid?: string | null }>;
  lastUpdated?: string;
  /** Absent from a server that predates it. */
  countedAt?: string | null;
}

/** A shared PNG outlives its numbers, so every card carries the date of the
 * counts on it: lastUpdated is held back while a source is quiet, and the
 * counts go on. */
export const countDate = (data: ApiData | null | undefined) => data?.countedAt ?? data?.lastUpdated;

export interface CardSpec {
  file: string;
  params: URLSearchParams;
  desc: string;
}

/** YYYY-MM-DD for the card stamp; "" when the stamp is missing or unparseable,
 * which renders no date rather than a wrong one. */
export function cardDate(lastUpdated: string | null | undefined): string {
  const t = Date.parse(lastUpdated ?? "");
  return Number.isNaN(t) ? "" : new Date(t).toISOString().slice(0, 10);
}

/** The hub grid asserts every airline's number at once, so the only date for
 * which the whole card is true is the OLDEST of them. */
export function oldestCardDate(stamps: Array<string | null | undefined>): string {
  const days = stamps.map(cardDate).filter(Boolean).sort();
  return days[0] ?? "";
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(15000),
      headers: { Accept: "application/json" },
    });
    return r.ok ? ((await r.json()) as T) : null;
  } catch {
    return null;
  }
}

/** Cumulative install count over time, downsampled to ~120 points. Bulk-gid
 * rows (seeds, type-rule settles, FlyerTalk backfills) are excluded — they
 * stamp one run date across many tails and would chart a fabricated cliff. */
export function rolloutSeries(planes: ApiData["starlinkPlanes"], nowMs = Date.now()): number[] {
  const dates = planes
    .filter((p) => !isBulkGid(p.sheet_gid))
    .map((p) => p.DateFound)
    .filter((d): d is string => !!d && /^\d{4}-\d{2}-\d{2}/.test(d))
    .sort();
  if (dates.length < 2) return [];
  const start = new Date(dates[0] as string).getTime();
  const end = nowMs;
  const n = Math.min(120, Math.max(2, Math.ceil((end - start) / 86400000)));
  const series: number[] = [];
  let cursor = 0;
  for (let i = 0; i < n; i++) {
    const t = new Date(start + (i / (n - 1)) * (end - start)).toISOString().slice(0, 10);
    while (cursor < dates.length && (dates[cursor] as string) <= t) cursor++;
    series.push(cursor);
  }
  return series;
}

// Share cards ship as PNG (pastes cleanly everywhere users share them), and
// unlike the webp og cards they are committed to git every night — so they
// render at 1x, not the og cards' deviceScaleFactor 2. Measured on the UA card:
// 112KB at 2x vs 39KB at 1x. At ~5 cards a night that is the difference between
// ~200MB and ~70MB of git objects a year, for output already at 1200x630, the
// size social platforms want.
async function renderPng(page: Page, params: URLSearchParams, out: string) {
  await page.goto(`file://${OG_HTML}?${params}`, { waitUntil: "networkidle", timeout: 15000 });
  await Bun.write(out, await page.screenshot({ type: "png" }));
}

async function renderWebp(page: Page, params: URLSearchParams, out: string) {
  await page.goto(`file://${OG_HTML}?${params}`, { waitUntil: "networkidle", timeout: 15000 });
  // Chromium can't screenshot to webp directly; capture PNG then re-encode in-page
  // with canvas.toDataURL('image/webp') — keeps it dependency-free.
  const png = await page.screenshot({ type: "png" });
  const dataUrl = `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
  const webpBase64 = await page.evaluate(
    ([url, w, h]) =>
      new Promise<string>((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = w as number;
          canvas.height = h as number;
          const ctx = canvas.getContext("2d");
          if (!ctx) return reject(new Error("no 2d ctx"));
          ctx.drawImage(img, 0, 0, w as number, h as number);
          resolve(canvas.toDataURL("image/webp", 0.92).split(",")[1] as string);
        };
        img.onerror = () => reject(new Error("image load failed"));
        img.src = url as string;
      }),
    [dataUrl, W, H] as const
  );
  await Bun.write(out, Buffer.from(webpBase64, "base64"));
}

/**
 * The hub grid's cards. An airline gets a percent only where its page, its
 * badge and its share card would print one (denominatorIsPublishable): a
 * roster with aircraft outside the programme, or a count above its total, is
 * drawn as the count alone. Worked from the counts, never the summary's own
 * `percentage`. Where the airline's own count leads its row on the hub's
 * pages, it leads the card too, and hubGridNote says whose it is and its date.
 */
export type HubGridCard = { name: string; accent: string } & ({ pct: number } | { count: number });

const hubFigure = (a: Summary["airlines"][number]) => a.airlineOperatedCount ?? a;

export function hubGridCards(summary: Summary): HubGridCard[] {
  return summary.airlines.map((a) => {
    const card = {
      name: a.name.replace(/ Airlines?$/, "").toUpperCase(),
      accent: AIRLINES[a.code]?.brand.accentColor.replace("#", "") ?? "0ea5e9",
    };
    const { installed, total } = hubFigure(a);
    const shared = denominatorIsPublishable(
      installed,
      total,
      AIRLINES[a.code]?.rollout.rosterIsProgramScope ?? false
    );
    return shared ? { ...card, pct: pctWhole(installed, total) } : { ...card, count: installed };
  });
}

/** "ALASKA'S SHARE: ITS OWN COUNT, DEC 1, 2026": the line under the hub grid for each
 * card whose number is the airline's own; "" where every number is ours. */
export function hubGridNote(summary: Summary): string {
  return summary.airlines
    .flatMap((a) => {
      const cfg = AIRLINES[a.code];
      return cfg && a.airlineOperatedCount
        ? [
            `${cfg.shortName}'s share: its own count, ${formatFactDate(a.airlineOperatedCount.asOf)}`,
          ]
        : [];
    })
    .join(" · ")
    .toUpperCase();
}

/**
 * The number on one airline's cards, the words under it and the date on it.
 * People open the page from the picture, so both lead with one figure: where
 * the airline's own count leads the page, it leads here in the page's words,
 * with that count's date and not ours. Otherwise the figure is our count, and
 * for an airline whose page adds a partner's aircraft the note says that this
 * number doesn't.
 */
function cardFigure(cfg: AirlineConfig, a: Summary["airlines"][number]) {
  const own = a.airlineCount;
  const partners = cfg.programmePartners?.partners.map((p) => p.label).join(" and ");
  if (own && denominatorIsPublishable(own.installed, own.total, true)) {
    const caption = `OF ${own.total} PLANES HAVE STARLINK, PER ${cfg.shortName.toUpperCase()}`;
    return {
      count: own.installed,
      ogSub: caption,
      shareSub: caption,
      note: partners ? `${partners.toUpperCase()} INCLUDED` : "",
      asOf: own.asOf,
    };
  }
  // Known by aircraft type: the number is a sum of fleet-list rows.
  const byType = trackingMethod(cfg) === "type";
  const alone = byType ? BY_TYPE_CARD_CAPTION : "AIRCRAFT WITH STARLINK";
  // Same rule as /badge.svg — both hand this ratio to somebody else's
  // page. Publishing "OF 61 AIRCRAFT" here while the badge deliberately
  // withheld it made two surfaces in one branch disagree on one number.
  const shared =
    !byType && denominatorIsPublishable(a.installed, a.total, cfg.rollout.rosterIsProgramScope);
  return {
    count: a.installed,
    ogSub: alone,
    shareSub: shared ? `OF ${a.total} AIRCRAFT HAVE STARLINK` : alone,
    note: partners ? `${cfg.shortName.toUpperCase()}-OPERATED ONLY` : "",
    asOf: null,
  };
}

const cardDesc = (c: HubGridCard) => ("pct" in c ? `${c.name}=${c.pct}%` : `${c.name}=${c.count}`);

/**
 * Card derivation: summary → one spec per renderable tenant card, hub card
 * last. The injected getData fetches a tenant's rollout history — it is only
 * called for tenants that pass the skip rules, so the fetch list and the
 * card list cannot drift. No browser; tests pass a stub fetcher.
 */
export async function buildCardSpecs(
  summary: Summary,
  getData: (code: string, host: string) => Promise<ApiData | null>,
  nowMs = Date.now()
): Promise<CardSpec[]> {
  const specs: CardSpec[] = [];
  const stamps: Array<string | undefined> = [];

  // ── per-airline cards ───────────────────────────────────────────────────────
  for (const a of summary.airlines) {
    if (a.installed === 0) continue; // no point in a "0 aircraft" hero number
    const cfg = AIRLINES[a.code];
    const host = siteForAirline(a.code)?.canonicalHost;
    if (!cfg || !host) {
      console.warn(
        `og-images: no ${cfg ? "site" : "registry"} entry for airline ${a.code} — skipping card`
      );
      continue;
    }

    // Sparkline only when the tenant's rollout history resolved — the count
    // alone is still useful.
    const data = await getData(a.code, host);
    const figure = cardFigure(cfg, a);
    // The curve is the aircraft we found, so it never stands beside a count
    // that is the airline's own.
    const series = data && !figure.asOf ? rolloutSeries(data.starlinkPlanes, nowMs) : [];
    stamps.push(countDate(data));

    specs.push({
      file: path.basename(cfg.brand.socialImagePath),
      params: new URLSearchParams({
        layout: "count",
        label: `${cfg.name.toUpperCase()} STARLINK TRACKER`,
        domain: host,
        accent: cfg.brand.accentColor.replace("#", ""),
        count: String(figure.count),
        sub: figure.ogSub,
        note: figure.note,
        series: series.join(","),
        date: cardDate(figure.asOf ?? countDate(data)),
      }),
      desc: `${a.code} count=${figure.count} sparkline=${series.length > 1}`,
    });
  }

  // ── hub card ────────────────────────────────────────────────────────────────
  const cards = hubGridCards(summary);
  specs.push({
    file: path.basename(SITES.airline.brand.socialImagePath),
    params: new URLSearchParams({
      layout: "grid",
      label: "AIRLINE STARLINK TRACKER",
      domain: HUB_HOST,
      accent: SITES.airline.brand.accentColor.replace("#", ""),
      cards: JSON.stringify(cards),
      caption: "PER-AIRCRAFT STARLINK WIFI STATUS",
      note: hubGridNote(summary),
      date: oldestCardDate(stamps),
    }),
    desc: cards.map(cardDesc).join(" "),
  });

  return specs;
}

/**
 * Downloadable share-stat cards, one per renderable tenant plus the hub grid.
 * Same skip rules as the og cards (zero-installed and unregistered airlines
 * never get a card) but a separate spec list: og cards are the social-preview
 * contract, share cards are the user-facing download, and the two may diverge
 * in copy without touching each other.
 */
export function buildShareCardSpecs(
  summary: Summary,
  countDateOf: (code: string) => string | null | undefined = () => null
): CardSpec[] {
  const specs: CardSpec[] = [];

  for (const a of summary.airlines) {
    if (a.installed === 0) continue;
    const cfg = AIRLINES[a.code];
    const host = siteForAirline(a.code)?.canonicalHost;
    if (!cfg || !host) continue; // buildCardSpecs already warned for these
    const figure = cardFigure(cfg, a);
    specs.push({
      file: shareCardFile(a.code),
      params: new URLSearchParams({
        layout: "count",
        label: `${cfg.name.toUpperCase()} STARLINK TRACKER`,
        domain: host,
        accent: cfg.brand.accentColor.replace("#", ""),
        count: String(figure.count),
        sub: figure.shareSub,
        note: figure.note,
        date: cardDate(figure.asOf ?? countDateOf(a.code)),
      }),
      desc: `share ${a.code} ${figure.count} ${figure.shareSub}`,
    });
  }

  const cards = hubGridCards(summary);
  specs.push({
    file: shareCardFile("ALL"),
    params: new URLSearchParams({
      layout: "grid",
      label: "AIRLINE STARLINK TRACKER",
      domain: HUB_HOST,
      accent: SITES.airline.brand.accentColor.replace("#", ""),
      cards: JSON.stringify(cards),
      caption: "PER-AIRCRAFT STARLINK WIFI STATUS",
      note: hubGridNote(summary),
      date: oldestCardDate(summary.airlines.map((a) => countDateOf(a.code))),
    }),
    desc: `share hub ${cards.map(cardDesc).join(" ")}`,
  });

  return specs;
}

async function main() {
  const summary = await getJson<Summary>(`https://${HUB_HOST}/api/fleet-summary`);
  if (!summary) {
    console.error(`fatal: could not fetch https://${HUB_HOST}/api/fleet-summary`);
    process.exit(1);
  }

  // One fetch pass feeds both spec builders: the og cards need the rollout
  // history, the share cards need the same payload's count date, and
  // fetching twice would let the two card families date differently.
  const dataByCode = new Map<string, ApiData | null>();
  const specs = await buildCardSpecs(summary, async (code, host) => {
    if (!dataByCode.has(code)) {
      dataByCode.set(code, await getJson<ApiData>(`https://${host}/api/data`));
    }
    return dataByCode.get(code) ?? null;
  });
  specs.push(...buildShareCardSpecs(summary, (code) => countDate(dataByCode.get(code))));

  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  const viewport = { width: W, height: H };
  const ogPage = await browser.newPage({ viewport, deviceScaleFactor: 2 });
  const sharePage = await browser.newPage({ viewport, deviceScaleFactor: 1 });
  const generated: string[] = [];
  for (const spec of specs) {
    const out = path.join(OUT_DIR, spec.file);
    if (spec.file.endsWith(".png")) await renderPng(sharePage, spec.params, out);
    else await renderWebp(ogPage, spec.params, out);
    generated.push(`${spec.file}  ${spec.desc}`);
  }

  await browser.close();
  console.log(`Generated ${generated.length} OG images @ ${W}x${H}:\n  ${generated.join("\n  ")}`);
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
