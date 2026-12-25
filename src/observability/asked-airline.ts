/**
 * Demand for airlines we don't answer, by airline. A flight number whose
 * carrier no site answers, and a name the airline-status tool holds nothing
 * on, each write one `asked-airline` log line: the code or name asked, which
 * surface, and who asked. The code space is open (any two letters), so it
 * stays out of metric tags; the log keeps 15 days, and the read-back is a
 * DDSQL group-by on `@data.code` / `@data.name` (docs/OBSERVABILITY.md).
 *
 * An airline held only by its own statement (Virgin Atlantic, SAS) has no
 * plane to name per flight, so the hub answers most of its numbers "depends
 * on the aircraft". Which numbers people ask is the demand there: a person's
 * ask of one writes a `statement` line with the canonical flight number, so a
 * week's group-by on `@data.flight` says whether a few flights carry most asks.
 *
 * Nothing of the asker is kept: no address, no agent, no query beyond the
 * airline code, the canonical flight number or the cleaned, truncated name.
 */

import { info, warn } from "../utils/logger";
import { type UnparsedShape, classifyLookupCaller, classifyRequest } from "./metrics";

/** people: our own pages or our store extension (a script can forge either).
 * unsure: a browser's agent off our pages (the API opened directly, another
 * site, a script dressed as a browser). assistant: an MCP client.
 * robot: named crawlers, bare scripts, our own live check. */
export type Asker = "people" | "unsure" | "assistant" | "robot";

export interface AskedBy {
  /** page | api | extension | other | mcp — classifyLookupCaller's words */
  caller: string;
  client_class: string;
  asker: Asker;
}

export function askedByRequest(req: Request, url: URL): AskedBy {
  const caller = classifyLookupCaller(req, url);
  return {
    caller,
    client_class: classifyRequest(req, url),
    asker:
      caller === "page" || caller === "extension"
        ? "people"
        : caller === "api"
          ? "unsure"
          : "robot",
  };
}

/** `clientClass` is classifyMcpClient's word for the call's agent. */
export function askedByMcp(clientClass: string): AskedBy {
  return {
    caller: "mcp",
    client_class: clientClass,
    asker: clientClass === "bot" || clientClass === "unknown" ? "robot" : "assistant",
  };
}

/**
 * The carrier designator a typed flight number opens with: three letters
 * before the digits is an ICAO code (DAL123, UAE5), otherwise the two-character
 * IATA code (DY123, 3K5, W61). Anything that isn't a flight number's shape is
 * "unparsed": the raw input is never kept.
 */
export function askedCarrierCode(flightNumber: string | null | undefined): string {
  const fn = (flightNumber ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s\-.]/g, "");
  const icao = fn.match(/^([A-Z]{3})\d{1,4}[A-Z]?$/);
  if (icao) return icao[1];
  const iata = fn.match(/^([A-Z][A-Z0-9]|\d[A-Z])\d{1,4}[A-Z]?$/);
  return iata ? iata[1] : "unparsed";
}

const NAME_MAX = 40;

// An "@" anywhere, or two labels joined by a dot ending in a 2+-letter label
// (example.com, mail.co.uk), is a mail address or a site, never an airline's
// name. "u.s. air" and "tui & co." don't match.
const ADDRESS_SHAPE = /@|[\p{L}\p{M}\p{N}_-]\.\p{L}{2,}/u;

/**
 * An airline name as asked, made safe to keep: lowercased, letters, digits and
 * the marks airline names use (space - ' & .) only, a run of four or more
 * digits blanked to "#" (no phone or booking number survives), 40 characters
 * at most. A name holding a mail address or a domain is "blank", as is one
 * empty after cleaning; a non-string argument is "non_string".
 */
export function askedAirlineName(raw: unknown): string {
  if (typeof raw !== "string") return "non_string";
  const folded = raw.normalize("NFKC").toLowerCase();
  if (ADDRESS_SHAPE.test(folded)) return "blank";
  const cleaned = folded
    .replace(/[^\p{L}\p{N} &'.-]/gu, " ")
    .replace(/\d{4,}/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX)
    .trim();
  return cleaned || "blank";
}

export type AskedAirline =
  | {
      kind: "flight";
      code: string;
      /** Only with code "unparsed": what the input looked like (classifyUnparsedShape). */
      shape?: UnparsedShape;
      /** check_flight | check_any_flight | predict_flight | mcp */
      route: string;
      /** the tenant or MCP scope asked: UA | HA | AS | QR | ALL … */
      site: string;
      by: AskedBy;
    }
  | {
      kind: "status";
      name: string;
      route: "mcp";
      site: string;
      by: AskedBy;
    }
  | {
      kind: "statement";
      /** the airline's IATA code: VS | SK | EI … */
      code: string;
      /** the canonical number answered (SAS909 typed is SK909), never the raw input */
      flight: string;
      /** flight.lookup_result's outcome word: no_data is "depends on the aircraft" */
      outcome: string;
      route: "check_any_flight";
      site: string;
      by: AskedBy;
    };

// A flood of asks (one robot, 500 a day on 2 Dec) must not become a flood of
// log lines: the metric still counts every ask, the log keeps the first
// LINES_PER_MINUTE each minute and says how many it left out.
const LINES_PER_MINUTE = 120;
let minute = -1;
let written = 0;
let dropped = 0;

/** Swappable for tests; production writes one info line. */
export const askedAirlineLog = {
  write(data: Record<string, string>): void {
    info("asked-airline", data);
  },
  overCap(count: number): void {
    warn(`asked-airline: ${count} line(s) over the ${LINES_PER_MINUTE}-a-minute cap left out`);
  },
};

export function logAskedAirline(ask: AskedAirline, now: number = Date.now()): void {
  const m = Math.floor(now / 60_000);
  if (m !== minute) {
    if (dropped > 0) askedAirlineLog.overCap(dropped);
    minute = m;
    written = 0;
    dropped = 0;
  }
  if (written >= LINES_PER_MINUTE) {
    dropped++;
    return;
  }
  written++;
  const { by } = ask;
  askedAirlineLog.write({
    ...askedWhat(ask),
    route: ask.route,
    site: ask.site,
    asker: by.asker,
    caller: by.caller,
    client_class: by.client_class,
  });
}

function askedWhat(ask: AskedAirline): Record<string, string> {
  switch (ask.kind) {
    case "flight":
      return { kind: ask.kind, code: ask.code, ...(ask.shape ? { shape: ask.shape } : {}) };
    case "status":
      return { kind: ask.kind, name: ask.name };
    case "statement":
      return { kind: ask.kind, code: ask.code, flight: ask.flight, outcome: ask.outcome };
  }
}

/** Test hook: forget the current minute's tally. */
export function resetAskedAirlineCap(): void {
  minute = -1;
  written = 0;
  dropped = 0;
}
