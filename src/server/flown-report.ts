/**
 * "Did it have Starlink?" on a flight that has flown: two buttons on the
 * flight's dated page, from two hours after the leg's scheduled arrival, and
 * the travellers' count beside the answer. A tap is stored with the flight,
 * the date, the leg, the plane our page named and what our page said of it
 * (src/database/flown-reports.ts). It never moves a verdict, a fleet count,
 * the consensus, or any API or MCP answer: nothing reads the rows but the
 * count on the same page.
 *
 * The tap rides the /static family (and so its `route` tag), like the share
 * and view beacons beside it: the tag budget has no room for a route of its own.
 *
 * Who is heard. Only our own page's script in a browser (fromOurPageInABrowser,
 * the share and view counts' test); a browser that says it is driven
 * (navigator.webdriver) sends nothing. A caller that forges both marks is
 * heard, and the limits below are what bound it:
 *
 * - The leg must be one our page names right now, open for answers: the
 *   server works the page's legs out again and takes nothing about the
 *   plane, the leg or the time from the caller.
 * - One answer per leg from one address (an IPv4 address or an IPv6 /64, as
 *   the caller cannot write it: ctx.peerIp), and ten taps in a day. A tap
 *   that reached the page's legs keeps its place in the ten whether or not it
 *   was stored: working the legs out costs a page build, so one address gets
 *   ten such builds a day here, under the page meter that also counts the tap.
 * - A date that no leg could be open on is turned away before any of that.
 * - Twenty per leg, so a leg's shown count can never pass twenty; and a day
 *   cap per site, so a flood across many addresses fills no disk.
 *
 * The address limits live in this process's memory, keyed by a hash under a
 * key made at start and never stored: a restart forgets them (the browser
 * still remembers its own answer), and the database holds nothing about who
 * answered.
 */

import { createHmac, randomBytes } from "node:crypto";
import type { AssignmentLogRow } from "../database/assignment-log";
import {
  type LegCounts,
  flownReportCounts,
  flownReportsSince,
  recordFlownReport,
} from "../database/flown-reports";
import { hasLeft } from "../database/left-departures";
import type { Database } from "../database/reader";
import {
  COUNTERS,
  type FlownOurAnswer,
  type FlownReportOutcome,
  metrics,
  normalizeFlownOurAnswer,
  normalizeFlownSaid,
  normalizeScopeTag,
} from "../observability/metrics";
import type { FlownSaid } from "../observability/view-words";
import { toIata } from "../utils/airport-code";
import { BASE_RESPONSE_HEADERS } from "../utils/constants";
import { error as logError } from "../utils/logger";
import { capBucket } from "./client-ip";
import { type RequestContext, tenantConfig, tenantScope } from "./context";
import { empty, methodNotAllowed } from "./respond";
import { fromOurPageInABrowser, shortBody } from "./share-tap";

export const FLOWN_REPORT_PATH = "/static/flown/report";

/** The buttons appear this long after the leg's scheduled arrival... */
export const REPORT_OPENS_AFTER_SEC = 2 * 3600;
/** ...and go this long after it. The count stays. */
export const REPORT_CLOSES_AFTER_SEC = 14 * 86400;
/** Answers one address may give in a day, across all flights. */
export const REPORTS_PER_ADDRESS_PER_DAY = 10;
/** Answers a leg keeps: the most its shown count can read. */
export const REPORTS_PER_LEG = 20;
/** Answers a site keeps in a day: far past a few hundred flown-page loads. */
export const REPORTS_PER_SITE_PER_DAY = 500;
/** "didnt UA1234 2026-12-01 SFO SFO EWR" is 36 bytes. */
const MAX_LINE = 48;
const DAY_MS = 86400 * 1000;
/** Addresses remembered at once; the oldest goes first past this. */
const MAX_ADDRESSES = 50_000;

/** A leg the page names, with the plane and what the page said of it. */
export interface NamedLeg {
  origin: string;
  destination: string | null;
  tail: string | null;
  answer: FlownOurAnswer;
}

/** A leg the page shows the block for: open for answers, or with answers. */
export interface ReportLeg extends NamedLeg {
  /** Scheduled arrival as last logged (unix seconds); null when none is held. */
  arrival: number | null;
  open: boolean;
  counts: LegCounts;
}

/** The leg scope of the page the buttons are on: what it was asked about. */
export interface ReportScope {
  origin: string | null;
  destination: string | null;
}

/** The legs of one dated page that take answers or show a count. */
export interface PageReportLegs {
  airline: string;
  legs: ReportLeg[];
}

/** Works out a dated page's legs as the page would show them now. */
export type ReportLegsFor = (
  ctx: RequestContext,
  flightNumber: string,
  date: string,
  scope: ReportScope
) => Promise<PageReportLegs | null>;

/** The leg's scheduled arrival from the logged rows: the named plane's row
 * first, else the newest row from that airport. */
function arrivalOf(leg: NamedLeg, history: readonly AssignmentLogRow[]): number | null {
  const from = history.filter(
    (r) => toIata(r.departure_airport) === leg.origin && r.arrival_time !== null
  );
  const own = from.filter((r) => r.tail_number === leg.tail);
  const pick = (own.length > 0 ? own : from).sort((a, b) => b.last_seen - a.last_seen)[0];
  return pick?.arrival_time ?? null;
}

/** Whether any leg of a flight on this local date could be open at `nowMs`.
 * A flight leaving on that local date leaves between 14 h before and 36 h
 * after that UTC midnight, and lands within a day after it leaves. */
export function dateCanBeOpen(date: string, nowMs: number): boolean {
  const day = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== date) return false;
  return (
    day <= nowMs - REPORT_OPENS_AFTER_SEC * 1000 + 14 * 3600 * 1000 &&
    day >= nowMs - REPORT_CLOSES_AFTER_SEC * 1000 - 3 * DAY_MS
  );
}

export function reportOpen(arrival: number | null, nowSec: number): boolean {
  return (
    arrival !== null &&
    nowSec >= arrival + REPORT_OPENS_AFTER_SEC &&
    nowSec <= arrival + REPORT_CLOSES_AFTER_SEC
  );
}

/**
 * The page's named legs that are open for answers or already carry some,
 * each with its arrival and counts. A leg not known to have left (hasLeft)
 * isn't open: a late flight's scheduled arrival passes with it at the gate. One per departure airport: the first the
 * page names.
 */
export function reportLegs(
  named: readonly NamedLeg[],
  history: readonly AssignmentLogRow[],
  counts: ReadonlyMap<string, LegCounts>,
  nowSec: number
): ReportLeg[] {
  const seen = new Set<string>();
  const out: ReportLeg[] = [];
  for (const leg of named) {
    if (!/^[A-Z]{3}$/.test(leg.origin) || seen.has(leg.origin)) continue;
    seen.add(leg.origin);
    const arrival = arrivalOf(leg, history);
    const c = counts.get(leg.origin) ?? { had: 0, didnt: 0 };
    const rows = history.filter((r) => toIata(r.departure_airport) === leg.origin);
    const open =
      reportOpen(arrival, nowSec) && hasLeft(rows, nowSec) && c.had + c.didnt < REPORTS_PER_LEG;
    if (open || c.had + c.didnt > 0) out.push({ ...leg, arrival, open, counts: c });
  }
  return out;
}

/** The words the page's buttons carry after the traveller's own: flight,
 * date, the leg's airport, then the page's scope ("-" for none). */
export function reportKey(
  flightNumber: string,
  date: string,
  origin: string,
  scope: ReportScope
): string {
  return `${flightNumber} ${date} ${origin} ${scope.origin ?? "-"} ${scope.destination ?? "-"}`;
}

export interface ReportLine {
  said: FlownSaid;
  flightNumber: string;
  date: string;
  origin: string;
  scope: ReportScope;
}

const AIRPORT = /^[A-Z]{3}$/;
const scopeWord = (w: string | undefined): string | null | undefined =>
  w === "-" ? null : w && AIRPORT.test(w) ? w : undefined;

/** A tap's line, or null for any other text. The flight's spelling is
 * checked by the caller against the page's own. */
export function parseReportLine(line: string | null): ReportLine | null {
  const words = (line ?? "").split(" ");
  if (words.length !== 6) return null;
  const said = normalizeFlownSaid(words[0]);
  const [, flightNumber, date, origin] = words;
  const so = scopeWord(words[4]);
  const sd = scopeWord(words[5]);
  if (!said || !/^[A-Z0-9]{2,8}$/.test(flightNumber) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return null;
  }
  if (!AIRPORT.test(origin) || so === undefined || sd === undefined) return null;
  return { said, flightNumber, date, origin, scope: { origin: so, destination: sd } };
}

export function countFlownReport(
  scope: string,
  action: FlownSaid | "other",
  outcome: FlownReportOutcome,
  answer?: FlownOurAnswer
): void {
  metrics.increment(COUNTERS.FLOWN_REPORT, {
    airline: normalizeScopeTag(scope),
    action,
    outcome,
    answer: normalizeFlownOurAnswer(answer),
  });
}

interface AddressMemory {
  /** When this address's answers were taken, the last day's. */
  taken: number[];
  /** Each leg it answered, with when, while the leg can still be answered. */
  legs: Map<string, number>;
}

/**
 * POST /static/flown/report, body "{had|didnt} {flight} {date} {airport}
 * {scope origin|-} {scope destination|-}". 202 when this address's answer
 * for the leg is held (stored now or before), 204 when it is not, so the
 * page thanks only a traveller who was heard; any other method is a 405.
 */
export function createFlownReportHandler(
  db: Database,
  legsFor: ReportLegsFor,
  clock: () => number = Date.now
): (ctx: RequestContext) => Promise<Response> {
  const salt = randomBytes(32);
  const addresses = new Map<string, AddressMemory>();
  let lastSweep = 0;

  const keyOf = (ctx: RequestContext) =>
    createHmac("sha256", salt)
      .update(capBucket(ctx.peerIp ?? ctx.ip))
      .digest("hex")
      .slice(0, 32);

  function sweep(now: number): void {
    if (now - lastSweep < 3600 * 1000) return;
    lastSweep = now;
    for (const [k, m] of addresses) {
      m.taken = m.taken.filter((t) => now - t < DAY_MS);
      for (const [leg, at] of m.legs) {
        if (now - at > REPORT_CLOSES_AFTER_SEC * 1000 + DAY_MS) m.legs.delete(leg);
      }
      if (m.taken.length === 0 && m.legs.size === 0) addresses.delete(k);
    }
  }

  function memoryOf(key: string): AddressMemory {
    let m = addresses.get(key);
    if (!m) {
      if (addresses.size >= MAX_ADDRESSES) {
        const oldest = addresses.keys().next().value;
        if (oldest !== undefined) addresses.delete(oldest);
      }
      m = { taken: [], legs: new Map() };
      addresses.set(key, m);
    }
    return m;
  }

  return async (ctx) => {
    if (ctx.req.method !== "POST") return methodNotAllowed(["POST"]);
    const headers = { ...BASE_RESPONSE_HEADERS, "Cache-Control": "no-store" };
    const heard = empty(202, headers);
    const unheard = empty(204, headers);
    const scope = tenantScope(ctx.tenant);
    const pinned = tenantConfig(ctx.tenant);
    if (!pinned || !ctx.site.features.flownReports || !fromOurPageInABrowser(ctx.req, ctx.url)) {
      countFlownReport(scope, "other", "refused");
      return unheard;
    }
    const line = parseReportLine(await shortBody(ctx.req, MAX_LINE));
    if (!line) {
      countFlownReport(scope, "other", "invalid");
      return unheard;
    }
    const now = clock();
    if (!dateCanBeOpen(line.date, now)) {
      countFlownReport(scope, line.said, "closed");
      return unheard;
    }
    sweep(now);
    const memory = memoryOf(keyOf(ctx));
    const legKey = reportKey(line.flightNumber, line.date, line.origin, {
      origin: null,
      destination: null,
    });
    if (memory.legs.has(legKey)) {
      countFlownReport(scope, line.said, "duplicate");
      return heard;
    }
    memory.taken = memory.taken.filter((t) => now - t < DAY_MS);
    if (memory.taken.length >= REPORTS_PER_ADDRESS_PER_DAY) {
      countFlownReport(scope, line.said, "limited");
      return unheard;
    }
    // Held before the page is worked out, so a second tap sent while the
    // first waits is a duplicate too. The leg is handed back unless the tap
    // is stored; the day's place is not, since the page work is done.
    memory.taken.push(now);
    memory.legs.set(legKey, now);
    const releaseLeg = () => memory.legs.delete(legKey);
    try {
      const page = await legsFor(ctx, line.flightNumber, line.date, line.scope);
      const leg = page?.legs.find((l) => l.origin === line.origin && l.open);
      if (!page || !leg) {
        releaseLeg();
        countFlownReport(scope, line.said, "closed");
        return unheard;
      }
      const nowSec = Math.floor(now / 1000);
      // Read again here: taps from other addresses may have landed while the
      // page was worked out, and nothing between this read and the insert waits.
      const held = flownReportCounts(db, page.airline, line.flightNumber, line.date).get(
        leg.origin
      );
      if (
        (held?.had ?? 0) + (held?.didnt ?? 0) >= REPORTS_PER_LEG ||
        flownReportsSince(db, page.airline, nowSec - 86400) >= REPORTS_PER_SITE_PER_DAY
      ) {
        releaseLeg();
        countFlownReport(scope, line.said, "full", leg.answer);
        return unheard;
      }
      recordFlownReport(
        db,
        {
          airline: page.airline,
          flightNumber: line.flightNumber,
          depDate: line.date,
          origin: leg.origin,
          destination: leg.destination,
          tail: leg.tail,
          ourAnswer: leg.answer,
          said: line.said,
        },
        nowSec
      );
      countFlownReport(scope, line.said, "stored", leg.answer);
      return heard;
    } catch (err) {
      releaseLeg();
      logError("flown report not stored", err);
      countFlownReport(scope, line.said, "closed");
      return unheard;
    }
  };
}
