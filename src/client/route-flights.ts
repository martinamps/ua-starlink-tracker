/**
 * The planner's copy of the route page's nonstop board (components/
 * route-flights.tsx), drawn from /api/route-flights. Wording and tones come
 * from the same module, so the two surfaces phrase a row identically.
 */
import type { RouteFlightBoard, RouteFlightRow } from "../api/route-flights";
import { oddsCellHtml } from "../components/odds-history";
import {
  VERIFIED_LEGEND,
  assignedTone,
  assignmentPill,
  boardLine,
  hasVerifiedRow,
  nextPlane,
  rankGroup,
  rowAircraft,
  rowMarker,
} from "../components/route-flights-copy";
import { EYEBROW_TEXT, TABLE, TABLE_FRAME_EARLY } from "../components/ui/box-classes";
import { pillStyle, toneColor } from "../components/ui/tone-classes";
import { esc } from "./esc";
import { oddsNoteHtml } from "./odds-note";

const TH = `border-b border-subtle pb-2 pr-3 last:pr-0 text-left ${EYEBROW_TEXT}`;
const TD = "border-b border-subtle py-2 tabular-nums";

/** " · 737 MAX 9", when there is something to say. */
const also = (text: string | null | undefined, cls: string): string =>
  text ? `<span class="${cls}"> · ${esc(text)}</span>` : "";

/** `next`: on a list for no one day, the row with the plane of its next departure. */
type Row = RouteFlightRow & { next?: RouteFlightRow };

/**
 * The board as it is listed. The API's order puts the flights with
 * a Starlink plane first. That is the answer for a chosen day; with none
 * chosen, those planes are today's or tomorrow's, and a green "Starlink" at
 * the top was read as a yes about the reader's own trip, over flights with
 * better odds (San Francisco to Seattle: 45% above 72%). So without a date a
 * row shows its usual odds and is ranked by them. Its next plane stands beside
 * its day in plain words: as a pill, even a grey one, readers took it for a
 * moment as the flight's own answer.
 */
const listed = (board: RouteFlightBoard): RouteFlightBoard & { flights: Row[] } =>
  board.date
    ? board
    : {
        ...board,
        flights: board.flights
          .map((r) => ({ ...r, assignment: null, next: r }))
          .sort(
            (a, b) => rankGroup(a) - rankGroup(b) || (b.probability ?? -1) - (a.probability ?? -1)
          ),
      };

function row(r: Row, board: RouteFlightBoard, lazy: boolean): string {
  const aircraft = rowAircraft(r);
  const beside =
    also([r.departure_label, r.arrival_label].filter(Boolean).join(", "), "text-muted") +
    also(aircraft[0], "text-muted sm:hidden") +
    also(rowMarker(r, board), "text-xs text-muted");
  const pill = assignmentPill(r);
  const next = r.next && nextPlane(r.next);
  const assigned = pill
    ? `<div class="mt-1"><span class="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium" style="${pillStyle(toneColor(assignedTone(r.assignment)))}">${esc(pill)}</span></div>`
    : next
      ? `<div class="text-xs text-muted">${esc(next)}</div>`
      : "";
  const types = esc(aircraft.join(", ")) || "—";
  return `<tr class="align-top"><td class="${TD} pr-3"><a href="${esc(r.page)}" class="font-mono text-primary hover:text-accent transition-colors">${esc(r.flight_number)}</a>${beside}${assigned}</td><td class="${TD} hidden sm:table-cell pr-3 text-secondary">${types}</td><td class="${TD} text-right">${oddsCellHtml(r, { lazy })}</td></tr>`;
}

/**
 * The board for the planner, or "" when the pair has no nonstop (the
 * itineraries below already say so). `stopLine` is trusted markup, the way
 * down to a better trip with a stop. With `historySrc` the cells ship without
 * their history cards, as the route page's do, and the first one opened is
 * drawn from that address: the planner page drawn on the server.
 */
export function renderRouteFlights(
  asked: RouteFlightBoard,
  stopLine = "",
  historySrc?: string
): string {
  if (asked.flights.length === 0) return "";
  const board = listed(asked);
  const lazy = historySrc !== undefined;
  const frame = lazy ? ` data-history-src="${esc(historySrc)}"` : "";
  const pagePath = `/route-planner/${encodeURIComponent(board.origin)}/${encodeURIComponent(board.destination)}${board.date ? `?date=${board.date}` : ""}`;
  const rel = board.date ? ' rel="nofollow"' : "";
  const head = `<h2 class="font-display text-xl text-primary">Nonstop flights</h2><p class="mt-1 text-sm text-secondary text-pretty">${esc(boardLine(board, "each airport"))}</p>${stopLine}${oddsNoteHtml(board.odds_note, "mt-2 text-sm text-secondary text-pretty")}`;
  const table = `<div class="${TABLE_FRAME_EARLY}"${frame}><table class="${TABLE}"><thead><tr><th scope="col" class="${TH}">Flight</th><th scope="col" class="${TH} hidden sm:table-cell">Aircraft</th><th scope="col" class="${TH} text-right">${board.date ? "" : "Usual "}Odds</th></tr></thead><tbody>${board.flights.map((r) => row(r, board, lazy)).join("")}</tbody></table></div><p class="mt-3 text-xs"><a href="${pagePath}"${rel} class="text-accent hover:underline">Route page →</a></p>`;
  const legend = hasVerifiedRow(board) ? ` ${esc(VERIFIED_LEGEND)}` : "";
  return `${head}<div class="bg-surface border border-subtle rounded-lg p-4 mt-4 mb-8">${table}<p class="mt-4 text-xs text-muted">${esc(board.note)}${legend}</p></div>`;
}
