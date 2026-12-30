/**
 * The site page that answers the same question an MCP tool just answered,
 * and keeps answering it after the chat ends (a swapped aircraft, a newly
 * assigned flight). The pages and their gates are answer-page.ts's, shared
 * with the API's `page` key: no gate passed, no link.
 *
 * `utm_source=mcp` is how the visit-source tag (observability/metrics.ts)
 * counts the person who follows one, as `mcp-link`: most MCP clients open
 * links with no referrer. Only this exact spelling counts there.
 */
import type { AirlineConfig } from "../airlines/registry";
import type { ScopedReader } from "../database/reader";
import {
  type AnswerPage,
  answerPageUrl,
  flightAnswerPage,
  hubRouteAnswerPage,
  plannerAnswerPage,
  routeAnswerPage,
} from "./answer-page";

const MCP_UTM_SOURCE = "mcp";

export type LivePage = { kind: "flight" | "flown" | "route" | "planner"; url: string };

const LEADS: Record<LivePage["kind"], string> = {
  flight: "Live answer, updated if the aircraft is swapped",
  flown: "The flight's page",
  route: "Live route page, updated as aircraft are assigned",
  planner: "Live route planner for this trip",
};

/** The one plain line an answer ends with. */
export function livePageLine(page: LivePage): string {
  return `${LEADS[page.kind]}: ${page.url}`;
}

function live(kind: LivePage["kind"], page: AnswerPage | null): LivePage | null {
  return page ? { kind, url: answerPageUrl(page, { utm_source: MCP_UTM_SOURCE }) } : null;
}

export function flightLivePage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  flightNumber: string,
  date: string | null,
  kind: "flight" | "flown" = "flight"
): LivePage | null {
  return live(kind, flightAnswerPage(cfg, reader, flightNumber, date));
}

export function routeLivePage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string
): LivePage | null {
  return live("route", routeAnswerPage(cfg, reader, origin, destination));
}

export function plannerLivePage(
  cfg: AirlineConfig,
  reader: ScopedReader,
  origin: string,
  destination: string,
  date: string | null
): LivePage | null {
  return live("planner", plannerAnswerPage(cfg, reader, origin, destination, date));
}

/** The hub's pair page, for the hub server's route answers across airlines. */
export function hubRouteLivePage(
  getReader: (code: string) => ScopedReader,
  origin: string,
  destination: string
): LivePage | null {
  return live("route", hubRouteAnswerPage(getReader, origin, destination));
}
