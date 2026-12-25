/**
 * Qatar Airways flight status API client.
 *
 * `POST https://qoreservices.qatarairways.com/fltstatus-services/flight/getStatus`
 * is the endpoint behind Qatar's own flight status page. Two query modes:
 *
 *   by-flight: { flightNumber: "001", carrier: "QR", scheduledDate: "YYYY-MM-DD",
 *                departureStation: null, arrivalStation: null }
 *   by-route:  { departureStation: "DOH", arrivalStation: "LHR",
 *                scheduledDate: "YYYY-MM-DD" }
 *
 * The response carries `flights[].equipmentDetails.equipmentCode` (IATA 3-letter
 * type code, e.g. "77W", "351", "789"). It does NOT expose tail/registration —
 * Qatar's portal never renders that. So this is a per-flight equipment oracle,
 * not a per-tail wifi source like the United verifier.
 *
 * For Qatar that's enough: B777 + A350 + 787-8 are 100% Starlink (complete
 * Q2 2025 / Dec 2025 / Aug 2026), 787-9 is rolling, the A321neo is unconfirmed,
 * A380/A330/A320/737 have no plan. The
 * equipment code per scheduled flight + date is the verdict.
 *
 * No auth, 500-1500ms latency. Every request names the tracker and nothing
 * else (src/utils/tracker-agent.ts). A refusal throws SiteRefusedError and is
 * never retried; the ingester then holds the reader (src/database/reader-hold.ts).
 */

import type { AircraftTiming } from "../airlines/aircraft-timing";
import { qatarEquipment, qatarStarlinkPhase } from "../airlines/registry";
import { COUNTERS, DISTRIBUTIONS, metrics, normalizeAirlineTag } from "../observability";
import { localDateISO } from "../utils/airport-tz";
import { error as logError, warn } from "../utils/logger";
import { SiteRefusedError, readUnlessRefused } from "../utils/site-refusal";
import { sleep } from "../utils/sleep";
import { QATAR_READER_USER_AGENT } from "../utils/tracker-agent";

// Only a test passes another site: a stand-in on this machine.
export const QATAR_STATUS_SITE = "https://qoreservices.qatarairways.com";
export const QATAR_STATUS_PATH = "/fltstatus-services/flight/getStatus";

export interface QatarFlight {
  flightNumber: string;
  /** Operating carrier and its marketed number; a by-route result can carry
   * another airline's leg or a codeshare, which must not feed QR answers. */
  carrier?: string | null;
  mktFlightNumber?: string | null;
  /** IATA equipment code, e.g. "77W", "351", "789" */
  equipmentCode: string | null;
  departureAirport: string | null;
  arrivalAirport: string | null;
  /** "ARRIVED" | "DEPARTED" | "ENRT" | "SCHEDULED" | "CANCELLED" | "DIVERTED" | … */
  flightStatus: string | null;
  /** epoch seconds (UTC) */
  scheduledDeparture: number | null;
  scheduledArrival: number | null;
}

interface RawFlight {
  carrier?: { carrier?: string; flightNumber?: string; mktFlightNumber?: string };
  equipmentDetails?: { equipmentCode?: string };
  departureStation?: { airportCode?: string };
  arrivalStation?: { airportCode?: string };
  flightStatus?: string;
  flightNumber?: string;
  departureDateScheduledUTC?: string;
  arrivalDateScheduledUTC?: string;
}

interface RawResponse {
  flights?: RawFlight[];
  errorObject?: { errorName?: string }[];
  captchaRequired?: boolean;
}

function parseUtc(s: string | undefined): number | null {
  if (!s) return null;
  // Format: "Tue Apr 21 2026 22:50" — implicit UTC per the *UTC field name.
  const t = Date.parse(`${s} UTC`);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

function normalize(raw: RawFlight): QatarFlight {
  return {
    flightNumber: String(raw.flightNumber ?? raw.carrier?.flightNumber ?? ""),
    carrier: raw.carrier?.carrier ?? null,
    mktFlightNumber: raw.carrier?.mktFlightNumber ?? null,
    equipmentCode: raw.equipmentDetails?.equipmentCode ?? null,
    departureAirport: raw.departureStation?.airportCode ?? null,
    arrivalAirport: raw.arrivalStation?.airportCode ?? null,
    flightStatus: raw.flightStatus ?? null,
    scheduledDeparture: parseUtc(raw.departureDateScheduledUTC),
    scheduledArrival: parseUtc(raw.arrivalDateScheduledUTC),
  };
}

// p95 latency is ~300ms; 5s is already 16× that. 2 retries with short backoff
// shave a ~3.5% transient timeout rate (server-process contention at boot) to
// ~0.04% without meaningfully slowing the once-hourly ingest run.
const FETCH_TIMEOUT_MS = 5_000;
const MAX_RETRIES = 2;
const RETRY_BACKOFF_MS = 1_500;

/** One route call as its caller sees it. */
export interface RouteCall {
  /** In: without the retries. */
  once: boolean;
  /** Out: the site sent data or an error message of its own, so a null is no
   * silence. */
  answered: boolean;
  /** Out: requests made beyond the first, each after one that was lost. */
  retries: number;
}

/** Null is an outage; a refusal throws SiteRefusedError. */
async function postStatus(
  body: object,
  queryType: "flight" | "route",
  site: string,
  call?: RouteCall
): Promise<RawResponse | null> {
  const start = Date.now();
  const tags = {
    vendor: "qatar",
    type: queryType,
    status: "error",
    airline: normalizeAirlineTag("QR"),
  };
  const retries = call?.once ? 0 : MAX_RETRIES;
  try {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        if (call) call.retries++;
        await sleep(RETRY_BACKOFF_MS);
      }
      try {
        const res = await fetch(`${site}${QATAR_STATUS_PATH}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "User-Agent": QATAR_READER_USER_AGENT,
            Accept: "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        const answer = await readUnlessRefused(res);
        if (!res.ok) {
          // A 5xx is worth retrying; a 4xx won't change.
          if (attempt < retries && res.status >= 500) {
            lastErr = new Error(`HTTP ${res.status}`);
            continue;
          }
          tags.status = "http_error";
          warn(`qatar-status HTTP ${res.status}`);
          return null;
        }
        let json: RawResponse;
        try {
          json = JSON.parse(answer) as RawResponse;
        } catch {
          // A page where the data should be: asking again won't change it.
          tags.status = "parse_error";
          warn("qatar-status answered with something other than JSON");
          return null;
        }
        if (json.captchaRequired) throw new SiteRefusedError("challenge", "captchaRequired");
        tags.status = "success";
        if (call) call.answered = true;
        return json;
      } catch (err) {
        if (err instanceof SiteRefusedError) {
          tags.status = err.reason === "rate_limited" ? "rate_limited" : "refused";
          throw err;
        }
        lastErr = err;
        if (attempt < retries) {
          warn(`qatar-status attempt ${attempt + 1} failed, retrying: ${(err as Error)?.message}`);
        }
      }
    }
    logError("qatar-status fetch failed after retries", lastErr);
    return null;
  } finally {
    const duration = Date.now() - start;
    metrics.increment(COUNTERS.VENDOR_REQUEST, tags);
    metrics.distribution(DISTRIBUTIONS.VENDOR_DURATION_MS, duration, tags);
  }
}

/**
 * Map a 200-with-errorObject response to the caller's return: FS_NOT_FOUND is
 * the normal "no flight on that date" ([]); any other in-band error
 * (maintenance, schema change, soft block) is an outage (null) so the
 * ingester's routes_failed gate fires instead of pruning and stamping success
 * over a drained table. undefined = no in-band error, proceed.
 */
function inBandError(r: RawResponse, label: string): QatarFlight[] | null | undefined {
  if (!r.errorObject?.length) return undefined;
  if (r.errorObject.some((e) => e.errorName === "FS_NOT_FOUND")) return [];
  warn(`qatar-status ${label}: ${r.errorObject.map((e) => e.errorName).join(",")}`);
  return null;
}

/**
 * Fetch all QR flights matching a 3-digit flight number on a given date (DOH
 * local — the API treats `scheduledDate` as the operating-day key, which for
 * QR0xx out of DOH equals DOH local; westbound returns can resolve to the
 * prior local day, so callers may want to retry day-1 on FS_NOT_FOUND).
 */
export async function fetchByFlight(
  flightNumber: number | string,
  dateISO: string,
  site = QATAR_STATUS_SITE
): Promise<QatarFlight[] | null> {
  const fn = String(flightNumber).replace(/\D/g, "").padStart(3, "0");
  const r = await postStatus(
    {
      departureStation: null,
      arrivalStation: null,
      scheduledDate: dateISO,
      flightNumber: fn,
      carrier: "QR",
    },
    "flight",
    site
  );
  if (!r) return null;
  const err = inBandError(r, `by-flight QR${fn}/${dateISO}`);
  if (err !== undefined) return err;
  return (r.flights ?? []).map(normalize);
}

/**
 * Fetch all QR flights on a route on a given date. Returns one row per
 * scheduled flight number (a route may run several daily flights with
 * different equipment). Null is an outage; a refusal throws SiteRefusedError.
 */
export async function fetchByRoute(
  origin: string,
  destination: string,
  dateISO: string,
  site = QATAR_STATUS_SITE,
  call?: RouteCall
): Promise<QatarFlight[] | null> {
  const r = await postStatus(
    {
      departureStation: origin.toUpperCase(),
      arrivalStation: destination.toUpperCase(),
      scheduledDate: dateISO,
    },
    "route",
    site,
    call
  );
  if (!r) return null;
  const err = inBandError(r, `by-route ${origin}-${destination}/${dateISO}`);
  if (err !== undefined) return err;
  return (r.flights ?? []).map(normalize);
}

export type QatarWifi = "Starlink" | "Rolling" | "None";

/**
 * IATA-equipment-code adapter over the registry's canonical QR phase table
 * (QATAR_PHASE_BY_FAMILY — program changes happen there, not here).
 *
 * "Rolling" callers should render as "may have Starlink" rather than a
 * yes/no — the answer flips per-tail and we have no per-tail signal yet.
 * Unknown codes return None so they sort with non-equipped aircraft — which is
 * why this feeds only the stored qatar_schedule.wifi_verdict column and must
 * never drive an answer: an unrecognised code is not a no. Answers classify
 * with qatarEquipmentClass at read time.
 */
export function qatarEquipmentToWifi(equipmentCode: string | null | undefined): QatarWifi {
  const phase = qatarStarlinkPhase(qatarEquipment(equipmentCode)?.family ?? null);
  if (phase === "confirmed") return "Starlink";
  if (phase === "rolling" || phase === "unconfirmed") return "Rolling";
  return "None";
}

export type QatarClass = "yes" | "rolling" | "no" | "unknown";

/**
 * Read-time answer class for an equipment code. Unlike qatarEquipmentToWifi,
 * an unmapped or missing code is "unknown", never "no", so a new Qatar code
 * can't silently become a confident negative. A type we know but nobody has
 * confirmed (the A321neo) is "unknown" too. A phase-table edit reclassifies
 * every stored row on the next read.
 */
export function qatarEquipmentClass(equipmentCode: string | null | undefined): QatarClass {
  const phase = qatarStarlinkPhase(qatarEquipment(equipmentCode)?.family ?? null);
  if (phase === "confirmed") return "yes";
  if (phase === "rolling") return "rolling";
  if (phase === "negative") return "no";
  return "unknown";
}

/** Qatar publishes equipment about this many DOH-local days ahead. */
export const QATAR_PUBLISHED_DAYS_FORWARD = 6;

/** Qatar's schedule names the aircraft type, not the airframe: the timing rule
 * the pages and the flight-check answers both state (aircraftTiming). */
export const QATAR_AIRCRAFT_TIMING: AircraftTiming = {
  by: "schedule",
  days: QATAR_PUBLISHED_DAYS_FORWARD,
};

/** YYYY-MM-DD in DOH local time (UTC+3, no DST). */
export function dohDateISO(epochSec: number): string {
  return localDateISO(epochSec, "Asia/Qatar");
}

/**
 * Days from DOH-local today to the queried date. Qatar's schedule window is
 * keyed on DOH operating days, so a UTC or traveller-local "today" would put
 * the window edge up to a day off for late-evening lookups.
 */
export function qatarDaysOut(dateISO: string, nowSec: number): number {
  const q = Date.parse(`${dateISO}T00:00:00Z`);
  const today = Date.parse(`${dohDateISO(nowSec)}T00:00:00Z`);
  return Math.round((q - today) / 86_400_000);
}

/**
 * True for IATA equipment codes Qatar uses on freighter aircraft (Qatar Cargo).
 * The flight-status API exposes both passenger and freighter schedules; we
 * filter freighters at ingest because they're not bookable by passengers.
 */
export function isQatarFreighterEquipment(equipmentCode: string | null | undefined): boolean {
  const family = qatarEquipment(equipmentCode)?.family;
  return family === "B777F" || family === "B747F";
}

/** Display name from the registry's QATAR_EQUIPMENT table; unknown codes
 * render as-is so new equipment is visible rather than hidden. */
export function qatarEquipmentName(equipmentCode: string | null | undefined): string {
  if (!equipmentCode) return "Unknown";
  return qatarEquipment(equipmentCode)?.name ?? equipmentCode;
}
