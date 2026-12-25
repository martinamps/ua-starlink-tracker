/**
 * Alaska Airlines flight-status `__data.json` client.
 *
 * `https://www.alaskaair.com/status/{flight}/{YYYY-MM-DD}/__data.json` is a
 * SvelteKit-serialized SSR data payload. It serves both Alaska and Hawaiian
 * (post-merger) flights — `isHawaiian` distinguishes. Plain HTTP, no auth.
 * Every request names the tracker (src/utils/tracker-agent.ts). A refusal
 * throws SiteRefusedError, and the verifier then holds the reader
 * (src/database/reader-hold.ts).
 *
 * The Hawaiian wifi label on the rendered page is template-derived from
 * `isHawaiian` + `equipmentType` (not a backend field), so this endpoint is a
 * tail/type oracle, not an independent per-tail wifi source. See
 * ops/hawaiian-sourcing.md.
 *
 * fetchAlaskaFlightStatus is consumed by the alaska-json verifier (next slice);
 * shipped here so the client and the seed-hawaiian type map land together.
 */

import { hawaiianStarlinkPhase, phaseToStatus, providerLabel } from "../airlines/registry";
import { COUNTERS, DISTRIBUTIONS, metrics, normalizeAirlineTag } from "../observability";
import { error as logError, warn } from "../utils/logger";
import { SiteRefusedError, readUnlessRefused } from "../utils/site-refusal";
import { ALASKA_READER_USER_AGENT } from "../utils/tracker-agent";
import { fieldPaths, isFieldName } from "./alaska-fields";

// Only a test passes another site: a stand-in on this machine.
export const ALASKA_STATUS_SITE = "https://www.alaskaair.com";
export const alaskaStatusPath = (flightNumber: number | string, dateISO: string) =>
  `/status/${flightNumber}/${dateISO}/__data.json`;

export interface AlaskaFlightStatus {
  flightNumber: string;
  tailNumber: string | null;
  carrierCode: string | null;
  equipmentType: string | null;
  equipmentName: string | null;
  operatingAirlineCode: string | null;
  isHawaiian: boolean;
  codeshares: { marketingAirlineCode: string; marketingFlightNumber: string }[];
}

type SvelteKitData = {
  type: "data";
  nodes: ({ type: "data"; data: unknown[] } | null)[];
};

/** SvelteKit's `devalue` flat encoding: index 0 is the root object whose
 * values are indices into the same array; -1 = undefined. */
function hydrate(data: unknown[], idx: number): unknown {
  if (idx === -1) return undefined;
  const v = data[idx];
  if (Array.isArray(v)) return v.map((i) => hydrate(data, i as number));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, i] of Object.entries(v as Record<string, number>)) {
      out[k] = hydrate(data, i);
    }
    return out;
  }
  return v;
}

/**
 * An answer with no data node, as its shape alone: the top-level key names and
 * each node's type, never a value. It tells a page Alaska has not published
 * (a flight not yet on sale) from a site that changed what it sends.
 */
export function payloadShape(body: unknown): string {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return `payload is ${body === null ? "null" : Array.isArray(body) ? "a list" : typeof body}`;
  }
  const keys = Object.keys(body).filter(isFieldName).slice(0, 12);
  const nodes = (body as { nodes?: unknown }).nodes;
  const types = Array.isArray(nodes)
    ? nodes.slice(0, 12).map((n) => {
        const type = (n as { type?: unknown } | null)?.type;
        return n === null
          ? "null"
          : typeof type === "string" && /^[a-z_]{1,16}$/.test(type)
            ? type
            : "other";
      })
    : null;
  return `top-level keys: ${keys.join(", ") || "none"}; nodes: ${types ? types.join(", ") || "none" : "not a list"}`;
}

/**
 * Returns null only when the fetch SUCCEEDED but no flight is published for
 * that number/date — that is a real observation. Transport/HTTP/parse
 * failures THROW so callers can leave verification state untouched and retry;
 * a refusal throws SiteRefusedError, after which nothing is to be retried.
 */
export async function fetchAlaskaFlightStatus(
  flightNumber: number | string,
  dateISO: string,
  airline: string,
  /** Given the field names of an answer that parsed, never a value (alaska-fields.ts). */
  onFieldNames?: (paths: string[]) => void,
  site = ALASKA_STATUS_SITE
): Promise<AlaskaFlightStatus | null> {
  const url = `${site}${alaskaStatusPath(flightNumber, dateISO)}`;
  const start = Date.now();
  const airlineTag = normalizeAirlineTag(airline);
  let status = "error";
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": ALASKA_READER_USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    const answer = await readUnlessRefused(res);
    if (!res.ok) {
      warn(`alaska-status ${flightNumber}/${dateISO} → HTTP ${res.status}`);
      throw new Error(`alaska-status HTTP ${res.status}`);
    }
    const body = JSON.parse(answer) as SvelteKitData;
    // SvelteKit emits root→leaf; the page node (with `flights`) is last.
    const node = [...(body.nodes ?? [])].reverse().find((n) => n?.type === "data");
    if (!node?.data) {
      status = "parse_error";
      warn(`alaska-status ${flightNumber}/${dateISO}: no data node; ${payloadShape(body)}`);
      throw new Error(`alaska-status ${flightNumber}/${dateISO}: unparseable payload`);
    }
    const root = hydrate(node.data, 0) as {
      flightNumber?: string;
      flights?: Record<string, unknown>[];
    };
    if (onFieldNames) {
      try {
        onFieldNames(fieldPaths(root));
      } catch (err) {
        // The names are a side note: a failure to keep them costs no answer.
        warn(`alaska-status field names not kept: ${String(err)}`);
      }
    }
    const f = root.flights?.[0];
    if (!f) {
      status = "success";
      return null;
    }
    status = "success";
    return {
      flightNumber: String(root.flightNumber ?? flightNumber),
      tailNumber: (f.tailNumber as string) ?? null,
      carrierCode: (f.carrierCode as string) ?? null,
      equipmentType: (f.equipmentType as string) ?? null,
      equipmentName: (f.equipmentName as string) ?? null,
      operatingAirlineCode: (f.operatingAirlineCode as string) ?? null,
      isHawaiian: f.isHawaiian === true,
      codeshares: ((f.codeshares as AlaskaFlightStatus["codeshares"]) ?? []).filter(
        (c) => c?.marketingAirlineCode
      ),
    };
  } catch (err) {
    if (err instanceof SiteRefusedError) {
      status = err.reason === "rate_limited" ? "rate_limited" : "refused";
    } else {
      logError(`alaska-status ${flightNumber}/${dateISO} failed`, err);
    }
    throw err;
  } finally {
    const duration = Date.now() - start;
    const tags = { vendor: "alaska", type: "status", status, airline: airlineTag };
    metrics.increment(COUNTERS.VENDOR_REQUEST, tags);
    metrics.distribution(DISTRIBUTIONS.VENDOR_DURATION_MS, duration, tags);
  }
}

export type HawaiianWifi = "Starlink" | "None" | "pending";
export type AlaskaWifi = "Starlink" | null;

/**
 * Thin keyspace adapter over the registry's canonical HA phase table.
 * Missing/unrecognized types return null — only a recognized non-Starlink
 * type (717) is negative evidence.
 */
export function hawaiianTypeToStarlink(
  equipmentType: string | null | undefined
): HawaiianWifi | null {
  const phase = hawaiianStarlinkPhase(equipmentType);
  if (phase === "rolling") return "pending";
  return providerLabel(phaseToStatus(phase));
}
