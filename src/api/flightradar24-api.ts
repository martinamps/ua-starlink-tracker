/**
 * FlightRadar24 API Client
 * Free API for fetching flight data by aircraft registration
 */

import { SAME_DEPARTURE_SEC, unixNow } from "../database/sql/windows";
import {
  COUNTERS,
  flightAirlineTag,
  metrics,
  normalizeAirlineTag,
  normalizeFlightStatus,
} from "../observability";
import type { Flight } from "../types";
import { airportLocalDate } from "../utils/airport-tz";
import { flyingOrder } from "../utils/leg-order";
import { info, warn } from "../utils/logger";
import { sleep } from "../utils/sleep";
import { fr24Fetch } from "./fr24-browser-transport";
import {
  type DayGap,
  type ListReply,
  failedReply,
  listRowsWithin,
  noteListReply,
  resetListRows,
} from "./fr24-listing";
import { currentLookupAsker } from "./lookup-budget";

type FlightUpdate = Pick<
  Flight,
  "flight_number" | "departure_airport" | "arrival_airport" | "departure_time" | "arrival_time"
> & {
  /** When the leg left, once it has; absent before. The shop-exit clock and
   * the overlap hold (withoutOverlappingLegs) read it. An estimate is no
   * departure: a ferry stored at a late estimate that then left on time would
   * look withdrawn to the next lookup. */
  departed_at?: number;
  /** The feed lists the leg as cancelled; absent on every other leg. */
  cancelled?: true;
  /** The leg is flown and over: it is no part of the plane's schedule. */
  landed?: true;
};

function departedAt(time: FR24ListFlight["time"]): number | null {
  return time.real?.departure || null;
}

/** FR24 transport/HTTP/parse failure — never "no data published". Callers
 * catch exactly this so DB errors can't masquerade as vendor outages. */
export class Fr24UnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Fr24UnavailableError";
  }
}

interface FR24Flight {
  identification: {
    id: string | null;
    row: number;
    number: {
      default: string;
      alternative: string | null;
    };
    callsign: string | null;
  };
  status: {
    live: boolean;
    text: string;
    icon: string;
    generic: {
      status: {
        text: string;
        type: string;
        color: string;
      };
      eventTime: {
        utc: number;
        local: number;
      };
    };
  };
  aircraft: {
    model: {
      code: string;
      text: string;
    };
    registration: string;
  };
  airport: {
    origin: {
      code: {
        iata: string;
        icao: string;
      };
    } | null;
    destination: {
      code: {
        iata: string;
        icao: string;
      };
    } | null;
  };
  time: {
    scheduled: {
      departure: number | null;
      arrival: number | null;
    };
    real: {
      departure: number | null;
      arrival: number | null;
    };
    estimated: {
      departure: number | null;
      arrival: number | null;
    };
  };
}

/**
 * The feed's words for a cancelled flight, lowercase. A leg is cancelled only
 * by a word in this list: any other word, and none at all, is a flight that
 * still flies. "canceled" is the word on FlightRadar24's airport boards, as the
 * notes at browser-use.com/skills/flightradar24 list them (24 Dec 2026). No
 * answer of this feed has been seen with it, nor with the two places
 * statusTexts looks, so the counter starlink.fr24.flight_status is what
 * confirms both: it shows the word to add, or "missing" alone where the word
 * stands somewhere else.
 */
const CANCELLED_WORDS: ReadonlySet<string> = new Set(["canceled"]);

type FlightStatus = { status?: { text?: unknown; generic?: { status?: { text?: unknown } } } };

/** What the feed says of one listed flight in each of its two places, the bare
 * word and the label ("Estimated dep 12:58"), lowercase. */
function statusTexts(flight: FlightStatus): string[] {
  return [flight.status?.generic?.status?.text, flight.status?.text]
    .map((text) => (typeof text === "string" ? text.trim().toLowerCase() : ""))
    .filter((text) => text !== "");
}

const firstWord = (text: string) => text.split(/\s+/)[0];

/** Listed as cancelled, in either place. A leg with a real departure or arrival
 * time left, whatever its word. */
export function isCancelled(
  flight: FlightStatus & { time?: Partial<Pick<FR24Flight["time"], "real">> }
): boolean {
  if (flight.time?.real?.departure || flight.time?.real?.arrival) return false;
  return statusTexts(flight).some((text) => CANCELLED_WORDS.has(firstWord(text)));
}

/**
 * The entries of one answer that are cancelled departures. The feed can keep
 * the cancelled entry of a flight it lists again as running, reinstated or at
 * another time, and drops neither once that one has landed: only here, with
 * the whole answer in hand, can the running entry speak for the flight.
 */
function cancelledEntries(flights: readonly FR24ListFlight[]): Set<FR24ListFlight> {
  const digits = (f: FR24ListFlight) =>
    [f.identification?.number?.default, f.identification?.callsign].map(
      (n) => n?.match(/(\d{1,4})[A-Z]?$/)?.[1] ?? null
    );
  const from = (f: FR24ListFlight) =>
    f.airport?.origin?.code?.iata || f.airport?.origin?.code?.icao || "";
  const at = (f: FR24ListFlight) =>
    f.time?.scheduled?.departure || f.time?.estimated?.departure || 0;
  const same = (a: FR24ListFlight, b: FR24ListFlight) => {
    if (from(a) !== from(b)) return false;
    const [number, callsign] = digits(a);
    const other = digits(b);
    if (!other.some((n) => n !== null && (n === number || n === callsign))) return false;
    if (Math.abs(at(a) - at(b)) < SAME_DEPARTURE_SEC) return true;
    const date = airportLocalDate(from(a), at(a));
    return date !== null && date === airportLocalDate(from(b), at(b));
  };
  const running = flights.filter((f) => !isCancelled(f));
  return new Set(flights.filter((f) => isCancelled(f) && !running.some((r) => same(f, r))));
}

const unlistedTexts = new Set<string>();

/** Counts the status words of one answer, so the words the feed really sends
 * can be read off the metric. A flight whose two places differ counts under
 * both words: the one that matters may stand in either. A text that starts with
 * a word the metric has no name for is logged, once, without its figures. */
function countStatusWords(
  flights: readonly FlightStatus[],
  type: "flights" | "assignments",
  airline: string
): void {
  const wordOf = (text: string | null) => normalizeFlightStatus(text && firstWord(text));
  const words = new Map<string, number>();
  for (const f of flights) {
    const texts = statusTexts(f);
    const said = new Set((texts.length > 0 ? texts : [null]).map(wordOf));
    for (const word of said) words.set(word, (words.get(word) ?? 0) + 1);
    for (const text of texts) {
      if (wordOf(text) !== "other") continue;
      const plain = text
        .replace(/[^\p{L}\s-]+/gu, " ")
        .trim()
        .split(/\s+/)
        .slice(0, 4)
        .join(" ");
      if (!plain || unlistedTexts.has(plain) || unlistedTexts.size >= 20) continue;
      unlistedTexts.add(plain);
      info(`FR24 flight status not listed: ${plain.slice(0, 60)}`);
    }
  }
  for (const [word, n] of words) {
    metrics.increment(COUNTERS.FR24_FLIGHT_STATUS, { word, type, airline }, n);
  }
}

interface FR24Response {
  result: {
    response: {
      data: FR24Flight[];
    };
  };
}

// Module-scope so ALL FlightRadar24API instances share one rate-limit clock.
// Four instances exist (server, mcp-server, flight-updater, scripts) — per-instance
// state meant 4x the intended request rate.
let lastRequestTime = 0;
// Whose lookup took the slot at lastRequestTime, the one the next slot is
// spaced from: the asking request's share key, or null for a job's own.
let lastSlotOwner: string | null = null;
export const MIN_REQUEST_INTERVAL = 2000; // 2s between requests to avoid 402 rate limits

// The slot is claimed synchronously: reading lastRequestTime, sleeping, then
// stamping it let concurrent callers read the same stamp and fire together
// (2,184 FR24 calls/hr against a nominal 1,800 on 2026-09-03). Returns null,
// claiming nothing, when the slot is further out than the caller can wait.
export function reserveFr24Slot(
  nowMs = Date.now(),
  maxWaitMs = Number.POSITIVE_INFINITY,
  owner: string | null = currentLookupAsker()?.key ?? null
): number | null {
  const slot = Math.max(nowMs, lastRequestTime + MIN_REQUEST_INTERVAL);
  if (slot - nowMs > maxWaitMs) return null;
  lastRequestTime = slot;
  lastSlotOwner = owner;
  return slot - nowMs;
}

// One search of our extension has up to six lookups open (lookup-budget.ts,
// EXTENSION_ALLOWANCE): one with a slot and five in line. So an address may
// have five in line, and the line holds two such searches. With five places
// for everybody, a search for connections filled it, and a second person's
// cards were refused one after another: about one live answer of ten.
//
// It is no longer than that because each lookup in it has already claimed one
// of the fifteen a minute that everyone shares (flight-verdict.ts, fr24Bucket):
// with no limit a burst spread over ten addresses held all fifteen while a
// person arriving was refused.
export const FR24_TURN_LINE_PER_ADDRESS = 5;
export const FR24_TURN_LINE_MAX = 2 * FR24_TURN_LINE_PER_ADDRESS;

interface InLine {
  /** Whose it is (lookupShareKey); null for a local call. */
  key: string | null;
}
// Lookups waiting their turn for a slot, oldest first.
let turnLine: InLine[] = [];
// The addresses that had a turn lately, the latest last. As many as the line
// holds are enough: one forgotten counts as one that had none.
let hadTurn: InLine["key"][] = [];

// Addresses take turns: next is the oldest lookup of the address that has gone
// longest without one, so each has its first before any has a second.
function nextInLine(): InLine {
  return turnLine.reduce((next, one) =>
    hadTurn.indexOf(one.key) < hadTurn.indexOf(next.key) ? one : next
  );
}

/**
 * Claims a slot for a caller that would sooner wait than be refused, and lets
 * everybody else go first. For `turnMs` it takes a slot only once one is free
 * now, so it holds no later one that a caller arriving could have had. Then,
 * rather than be refused, it takes one within `maxWaitMs`. Addresses take turns
 * (nextInLine), and an address's lookups are served in the order they came: a
 * job's slot would otherwise let a later one wake ahead of an earlier one,
 * which then ran out of time. Returns the wait for its slot, or null when none
 * was to be had, or the line has no room for it.
 */
export async function claimFr24SlotInTurn(
  turnMs: number,
  maxWaitMs: number,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> } = { now: Date.now, sleep }
): Promise<number | null> {
  const me: InLine = { key: currentLookupAsker()?.key ?? null };
  const mine = turnLine.filter((one) => one.key === me.key).length;
  if (mine >= FR24_TURN_LINE_PER_ADDRESS || turnLine.length >= FR24_TURN_LINE_MAX) return null;
  const endsAt = clock.now() + turnMs;
  turnLine.push(me);
  try {
    for (;;) {
      const now = clock.now();
      const over = now >= endsAt;
      const waitMs = nextInLine() === me ? reserveFr24Slot(now, over ? maxWaitMs : 0) : null;
      if (waitMs !== null) {
        hadTurn = [...hadTurn.filter((key) => key !== me.key), me.key].slice(-FR24_TURN_LINE_MAX);
      }
      if (waitMs !== null || over) return waitMs;
      const freeInMs = lastRequestTime + MIN_REQUEST_INTERVAL - now;
      await clock.sleep(Math.min(endsAt - now, Math.max(1, freeInMs)));
    }
  } finally {
    turnLine = turnLine.filter((one) => one !== me);
  }
}

/** The share key whose lookup took the last slot claimed; null for a job's own, or none yet. */
export function lastFr24SlotOwner(): string | null {
  return lastSlotOwner;
}

// Tests share one process-wide slot clock; without this a test's timing
// depends on how many slots earlier files happened to claim.
export function resetFr24SlotClock(): void {
  lastRequestTime = 0;
  lastSlotOwner = null;
  turnLine = [];
  hadTurn = [];
  resetListRows();
}

export const FR24_QUEUE_SHED_MESSAGE = "shed: queue";

export const FR24_ASSIGNMENT_FETCH_TIMEOUT_MS = 8000;

// A caller with a deadline spends it on the queue first; the fetch gets what
// is left, never more than the usual timeout.
export function assignmentFetchTimeoutMs(
  deadlineMs: number | undefined,
  elapsedMs: number
): number {
  if (deadlineMs === undefined) return FR24_ASSIGNMENT_FETCH_TIMEOUT_MS;
  return Math.max(0, Math.min(FR24_ASSIGNMENT_FETCH_TIMEOUT_MS, deadlineMs - elapsedMs));
}

// FR24 lists a registration's flights newest-first. Capping that list unsorted
// kept a busy regional tail's furthest-future legs and dropped the leg in the
// air plus the next several hours (310 of 561 UA tails sat at the old cap of 10,
// 256 of them with their first row over an hour after the refresh; prod
// snapshot 2026-08-29).
export const FR24_UPCOMING_CAP = 16;

export interface FlightRoute {
  origin: string;
  destination: string;
  departure_time: number;
  duration_sec: number;
}

type Fr24Fetch = typeof fr24Fetch;

// Beside the legs of one lookup, the days its number is listed around a date
// it isn't on (dayInList). Kept off the array, whose shape its readers share.
const dayGaps = new WeakMap<object, DayGap>();

/** The days a lookup's reply lists the number on, before and after a date it has no flight on. */
export const dayGapOf = (legs: object): DayGap | undefined => dayGaps.get(legs);

export function setDayGap(legs: object, gap: DayGap | undefined): void {
  if (gap) dayGaps.set(legs, gap);
}

/** The local date a lookup asks about, from the noon UTC it is asked by. */
const askedDate = (targetDateUnix: number) =>
  new Date(targetDateUnix * 1000).toISOString().slice(0, 10);

// A plane's list reaches some 60 to 70 hours ahead, which 25 rows hold.
const PLANE_ROWS = 25;
const UNDATED_ROUTE_ROWS = 20;

/** A number's rows; a body that isn't FR24's JSON, or whose list isn't one, is a reply that failed. */
function readList(body: string, note: (got: "failed") => unknown): FR24Flight[] {
  try {
    const data: FR24Response = JSON.parse(body);
    const rows = data.result?.response?.data || [];
    if (!Array.isArray(rows) || rows.some((r) => !r))
      throw new Error("FR24 list: not a list of rows");
    return rows;
  } catch (err) {
    note("failed");
    throw err;
  }
}

export class FlightRadar24API {
  private baseUrl = "https://api.flightradar24.com/common/v1";

  constructor(private fetchFr24: Fr24Fetch = fr24Fetch) {}

  // Uncapped, the Nth concurrent caller sleeps ~2s×(N-1) behind every slot
  // already claimed in this process — past the extension's 10s fetch timeout.
  private async waitForRateLimit(maxWaitMs?: number, turnMs?: number) {
    const waitMs = turnMs
      ? await claimFr24SlotInTurn(turnMs, maxWaitMs ?? 0)
      : reserveFr24Slot(Date.now(), maxWaitMs);
    if (waitMs === null) throw new Fr24UnavailableError(FR24_QUEUE_SHED_MESSAGE);
    if (waitMs > 0) await sleep(waitMs);
  }

  private async retryWithBackoff<T>(
    operation: () => Promise<T>,
    {
      airline,
      maxRetries = 3,
      requestType = "flights",
      maxWaitMs,
      turnMs,
    }: {
      airline: string;
      maxRetries?: number;
      requestType?: string;
      maxWaitMs?: number;
      turnMs?: number;
    }
  ): Promise<T> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await this.waitForRateLimit(maxWaitMs, turnMs);
        return await operation();
      } catch (error: any) {
        if (error instanceof Fr24UnavailableError) throw error;
        const errorMessage = error?.message || String(error);
        // FR24 throttles a busy session with bare 400s (not 429): every retry
        // inside the same window fails, the same query succeeds minutes later.
        // Space those retries like rate limits instead of hammering at 2-8s.
        const throttleCode = errorMessage.match(/error: (400|402|429)$/)?.[1];
        const isRateLimit = throttleCode !== undefined;

        if (isRateLimit) {
          metrics.increment(COUNTERS.VENDOR_REQUEST, {
            vendor: "fr24",
            type: requestType,
            status: "rate_limited",
            http_status: throttleCode,
            airline,
          });
        }

        if (attempt < maxRetries) {
          const baseDelay = isRateLimit
            ? Math.min(120000, 2 ** attempt * 30000)
            : Math.min(30000, 2 ** attempt * 2000);
          const jitter = Math.random() * 1000;
          const delay = baseDelay + jitter;

          warn(
            `FR24 API error: ${errorMessage} - waiting ${Math.round(delay / 1000)}s before retry ${attempt + 1}/${maxRetries}`
          );
          await sleep(delay);
          continue;
        }
        throw error;
      }
    }
    throw new Error("Max retries exceeded");
  }

  /**
   * Get upcoming flights for a specific aircraft by registration/tail number
   */
  async getUpcomingFlights(
    tailNumber: string,
    {
      flightNumberSource = "callsign",
      airlineCode,
      withCancelled = false,
      withLanded = false,
    }: {
      flightNumberSource?: FlightNumberSource;
      /** The tail's airline, when the caller knows it; tags the vendor metric. */
      airlineCode?: string | null;
      /** Also return the legs listed as cancelled, marked so (parseUpcomingFlights). */
      withCancelled?: boolean;
      /** Also return the legs that have landed, marked so. */
      withLanded?: boolean;
    } = {}
  ): Promise<FlightUpdate[]> {
    const airline = airlineCode ? normalizeAirlineTag(airlineCode) : "unmapped";
    return this.retryWithBackoff(
      async () => {
        // FR24 API expects registration without the leading 'N' for some queries,
        // but works fine with the full registration
        const url = `${this.baseUrl}/flight/list.json?query=${tailNumber}&fetchBy=reg&page=1&limit=${PLANE_ROWS}`;

        const response = await this.fetchFr24(url, 30000);

        if (!response.ok) {
          if (response.status === 404) {
            info(`No flights found for tail number: ${tailNumber}`);
            metrics.increment(COUNTERS.VENDOR_REQUEST, {
              vendor: "fr24",
              type: "flights",
              status: "success",
              airline,
            });
            return [];
          }
          metrics.increment(COUNTERS.VENDOR_REQUEST, {
            vendor: "fr24",
            type: "flights",
            status: "error",
            http_status: String(response.status),
            airline,
          });
          throw new Error(`FlightRadar24 API error: ${response.status}`);
        }

        metrics.increment(COUNTERS.VENDOR_REQUEST, {
          vendor: "fr24",
          type: "flights",
          status: "success",
          airline,
        });
        const data: FR24Response = JSON.parse(response.body);
        const flights = data.result?.response?.data || [];
        const now = unixNow();
        noteListReply("flights", PLANE_ROWS, flights, airline, now);

        if (flights.length === 0) {
          return [];
        }

        countStatusWords(flights, "flights", airline);
        return parseUpcomingFlights(flights, now, undefined, {
          flightNumberSource,
          withCancelled,
          withLanded,
        });
      },
      { airline }
    );
  }

  /**
   * Look up what route(s) a flight NUMBER operates around a given date.
   * FR24 returns schedules ~1 week forward. We return all distinct routes
   * in a ±36h window around the target date (or all upcoming if no date).
   */
  async getFlightRoutes(
    flightNumber: string,
    targetDateUnix?: number,
    opts: {
      maxWaitMs?: number;
      /** Queue wait plus fetch must end inside this; the fetch timeout shrinks by the wait. */
      deadlineMs?: number;
    } = {}
  ): Promise<FlightRoute[]> {
    const airline = flightAirlineTag(flightNumber);
    // No retry: this answers a person waiting on a tool call. A queue shed
    // throws Fr24UnavailableError, an FR24 failure throws a plain Error whose
    // message ends in the HTTP status, so the request-path guards can tell a
    // throttle from an outage (flight-verdict.ts, guardedFlightRoutes).
    const startedMs = Date.now();

    await this.waitForRateLimit(opts.maxWaitMs);

    // Undated, every row counts, and a long list goes back to routes the
    // number no longer flies: that ask stays as short as it was.
    const timeoutMs = assignmentFetchTimeoutMs(opts.deadlineMs, Date.now() - startedMs);
    const asked = targetDateUnix ? listRowsWithin(timeoutMs, unixNow()) : UNDATED_ROUTE_ROWS;
    const url = `${this.baseUrl}/flight/list.json?query=${encodeURIComponent(flightNumber)}&fetchBy=flight&page=1&limit=${asked}`;
    const date = targetDateUnix ? askedDate(targetDateUnix) : undefined;
    const note = (got: ListReply) => noteListReply("routes", asked, got, airline, unixNow(), date);

    let response: Awaited<ReturnType<Fr24Fetch>>;
    try {
      response = await this.fetchFr24(url, timeoutMs);
    } catch (err) {
      metrics.increment(COUNTERS.VENDOR_REQUEST, {
        vendor: "fr24",
        type: "routes",
        status: "error",
        airline,
      });
      note("failed");
      throw err;
    }

    if (!response.ok) {
      metrics.increment(COUNTERS.VENDOR_REQUEST, {
        vendor: "fr24",
        type: "routes",
        status: response.status === 402 || response.status === 429 ? "rate_limited" : "error",
        http_status: String(response.status),
        airline,
      });
      note(failedReply(response.status));
      throw new Error(`FR24 routes error: ${response.status}`);
    }

    const flights = readList(response.body, note);
    note(flights);

    metrics.increment(COUNTERS.VENDOR_REQUEST, {
      vendor: "fr24",
      type: "routes",
      status: flights.length > 0 ? "success" : "empty",
      airline,
    });

    // Dedupe by (origin, destination), keep the departure closest to target date.
    // Capture duration so callers can show trip time even for mainline routes
    // (which don't appear in our Starlink-plane-only upcoming_flights table).
    const routes = new Map<string, FlightRoute>();

    for (const f of flights) {
      const origin = f.airport.origin?.code.iata;
      const dest = f.airport.destination?.code.iata;
      const depTime = f.time.scheduled.departure || f.time.estimated.departure || 0;
      const arrTime = f.time.scheduled.arrival || f.time.estimated.arrival || 0;
      if (!origin || !dest || depTime === 0) continue;

      if (targetDateUnix && Math.abs(depTime - targetDateUnix) > 36 * 3600) continue;

      const key = `${origin}-${dest}`;
      const existing = routes.get(key);
      if (
        !existing ||
        (targetDateUnix &&
          Math.abs(depTime - targetDateUnix) < Math.abs(existing.departure_time - targetDateUnix))
      ) {
        routes.set(key, {
          origin,
          destination: dest,
          departure_time: depTime,
          duration_sec: arrTime > depTime ? arrTime - depTime : 0,
        });
      }
    }

    return [...routes.values()].sort((a, b) => a.departure_time - b.departure_time);
  }

  /**
   * Get individual flight assignments (tail numbers) for a flight number around
   * a target date. Unlike getFlightRoutes this does NOT dedupe by route — if
   * UA671 flies JAX→DEN then DEN→SBA on the same day, both are returned.
   * Throws Fr24UnavailableError after retries are exhausted: an FR24 outage
   * must stay distinguishable from "no assignment published" (= empty array).
   */
  async getFlightAssignments(
    flightNumber: string,
    targetDateUnix: number,
    opts: {
      maxRetries?: number;
      maxWaitMs?: number;
      /** Waits its turn this long before it queues (claimFr24SlotInTurn). */
      turnMs?: number;
      /** Queue wait plus fetch must end inside this; the fetch timeout shrinks by the wait. */
      deadlineMs?: number;
    } = {}
  ): Promise<
    Array<{
      origin: string;
      destination: string;
      departure_time: number;
      arrival_time: number;
      tail_number: string | null;
      aircraft_model: string | null;
      /** The feed lists the leg as cancelled; absent on every other leg. */
      cancelled?: true;
      /** When the leg really left; absent before. */
      departed_at?: number;
    }>
  > {
    const airline = flightAirlineTag(flightNumber);
    const startedMs = Date.now();

    try {
      return await this.retryWithBackoff(
        async () => {
          const timeoutMs = assignmentFetchTimeoutMs(opts.deadlineMs, Date.now() - startedMs);
          const asked = listRowsWithin(timeoutMs, unixNow());
          const url = `${this.baseUrl}/flight/list.json?query=${encodeURIComponent(flightNumber)}&fetchBy=flight&page=1&limit=${asked}`;
          const note = (got: ListReply) =>
            noteListReply("assignments", asked, got, airline, unixNow(), askedDate(targetDateUnix));
          const response = await this.fetchFr24(url, timeoutMs).catch((err) => {
            note("failed");
            throw err;
          });

          if (!response.ok) {
            note(failedReply(response.status));
            metrics.increment(COUNTERS.VENDOR_REQUEST, {
              vendor: "fr24",
              type: "assignments",
              status: response.status === 402 || response.status === 429 ? "rate_limited" : "error",
              http_status: String(response.status),
              airline,
            });
            throw new Error(`FR24 assignments error: ${response.status}`);
          }

          // Parse before counting success: a 200 Cloudflare interstitial is
          // still a vendor failure.
          const flights = readList(response.body, note);
          metrics.increment(COUNTERS.VENDOR_REQUEST, {
            vendor: "fr24",
            type: "assignments",
            status: "success",
            airline,
          });
          const gap = note(flights);
          countStatusWords(flights, "assignments", airline);

          const cancelled = cancelledEntries(flights);
          const out = [];
          for (const f of flights) {
            // A cancelled entry of a departure that another entry lists as running.
            if (isCancelled(f) && !cancelled.has(f)) continue;
            const origin = f.airport?.origin?.code?.iata;
            const dest = f.airport?.destination?.code?.iata;
            const depTime = f.time?.scheduled?.departure || f.time?.estimated?.departure || 0;
            const arrTime = f.time?.scheduled?.arrival || f.time?.estimated?.arrival || 0;
            const departed = f.time?.real?.departure;
            if (!origin || !dest || depTime === 0) continue;
            if (Math.abs(depTime - targetDateUnix) > 24 * 3600) continue;

            out.push({
              origin,
              destination: dest,
              departure_time: depTime,
              arrival_time: arrTime,
              // No plane flies a cancelled leg, whichever one is still named on it.
              ...(cancelled.has(f)
                ? { tail_number: null, aircraft_model: null, cancelled: true as const }
                : {
                    tail_number: f.aircraft?.registration || null,
                    aircraft_model: f.aircraft?.model?.text || null,
                    ...(departed ? { departed_at: departed } : {}),
                  }),
            });
          }

          out.sort(flyingOrder);
          setDayGap(out, gap);
          return out;
        },
        {
          airline,
          // The request path passes 0: a throttle retry sleeps 30s inline, which
          // is what stretched one /api/check-flight span to 34.5s on 2026-09-06.
          maxRetries: opts.maxRetries ?? 1,
          requestType: "assignments",
          maxWaitMs: opts.maxWaitMs,
          turnMs: opts.turnMs,
        }
      );
    } catch (err) {
      if (err instanceof Fr24UnavailableError) throw err;
      throw new Fr24UnavailableError(err instanceof Error ? err.message : String(err));
    }
  }
}

export type FR24ListFlight = Pick<FR24Flight, "identification" | "airport" | "time"> & FlightStatus;

export type FlightNumberSource = "callsign" | "marketing";

const NUMERIC_FLIGHT = /^[A-Z0-9]{2,3}\d{1,4}$/;

/**
 * upcoming_flights.flight_number for one FR24 leg. "callsign" keeps the
 * operating code (SKW4783) for FlightAware links. "marketing" is for carriers
 * whose callsigns are alphanumeric (AFR26CE) and match no marketed number:
 * number.default, or null to drop a leg that carries none.
 */
export function pickFlightNumber(
  flight: Pick<FR24Flight, "identification">,
  source: FlightNumberSource
): string | null {
  const id = flight.identification;
  if (source === "marketing") return id.number.default || null;
  // An ATC callsign with a letter suffix (SKW302M for UA5352) matches no
  // marketed number, so the departure was invisible to every flight lookup.
  if (id.callsign && !NUMERIC_FLIGHT.test(id.callsign)) {
    const numbered = [id.number.alternative, id.number.default].find(
      (n): n is string => !!n && NUMERIC_FLIGHT.test(n)
    );
    if (numbered) return numbered;
  }
  return id.callsign || id.number.alternative || id.number.default || "";
}

/**
 * Not-yet-landed legs (airborne ones included), nearest departure first, capped.
 *
 * A leg listed as cancelled is left out: it flies nobody. `withCancelled` adds
 * those after the capped list, marked so, for the caller that has to take what
 * it stored of them back; not one that the list also has as running. They come
 * whether or not their time has passed, as the log may hold one from before the
 * feed gave it up. `withLanded` adds the ones that left and are in, for the
 * caller that notes when they left.
 */
export function parseUpcomingFlights(
  flights: FR24ListFlight[],
  nowSec: number,
  cap = FR24_UPCOMING_CAP,
  opts: {
    flightNumberSource?: FlightNumberSource;
    withCancelled?: boolean;
    withLanded?: boolean;
  } = {}
): FlightUpdate[] {
  const source = opts.flightNumberSource ?? "callsign";
  const cancelled = cancelledEntries(flights);
  const legs = (listed: FR24ListFlight[]) =>
    listed
      .map((flight) => {
        const departed = departedAt(flight.time);
        return {
          flight_number: pickFlightNumber(flight, source),
          departure_airport:
            flight.airport.origin?.code.iata || flight.airport.origin?.code.icao || "",
          arrival_airport:
            flight.airport.destination?.code.iata || flight.airport.destination?.code.icao || "",
          departure_time: flight.time.scheduled.departure || flight.time.estimated.departure || 0,
          arrival_time: flight.time.scheduled.arrival || flight.time.estimated.arrival || 0,
          ...(departed ? { departed_at: departed } : {}),
        };
      })
      .filter(
        (f): f is FlightUpdate =>
          f.flight_number !== null && Boolean(f.departure_airport && f.arrival_airport)
      )
      .sort((a, b) => a.departure_time - b.departure_time);
  const ahead = (flight: FR24ListFlight) => {
    const departureTime = flight.time.scheduled.departure || flight.time.estimated.departure || 0;
    // Keep flights that haven't landed yet — including ones currently
    // airborne. Filtering on departure alone evicts in-progress flights
    // when updateFlights() does its DELETE+INSERT, which starves the
    // /fleet live-airborne pulse. Use the LATEST known arrival
    // (scheduled||estimated short-circuits on a past scheduled time
    // for delayed flights).
    const arrivalTime = Math.max(
      flight.time.scheduled.arrival ?? 0,
      flight.time.estimated.arrival ?? 0
    );
    return arrivalTime > nowSec || departureTime > nowSec;
  };
  const running = flights.filter((flight) => !isCancelled(flight));
  return [
    ...legs(running.filter(ahead)).slice(0, cap),
    ...(opts.withCancelled
      ? legs([...cancelled]).map((f): FlightUpdate => ({ ...f, cancelled: true }))
      : []),
    ...(opts.withLanded
      ? legs(running.filter((f) => !ahead(f) && departedAt(f.time) !== null)).map(
          (f): FlightUpdate => ({ ...f, landed: true })
        )
      : []),
  ];
}
