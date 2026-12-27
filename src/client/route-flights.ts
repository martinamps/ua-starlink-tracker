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
  boardDek,
  hasVerifiedRow,
  rowAircraft,
  rowMarker,
} from "../components/route-flights-copy";
import { TABLE, TABLE_FRAME_EARLY } from "../components/ui/box-classes";
import { pillStyle, toneColor } from "../components/ui/tone-classes";
import { esc } from "./esc";
import { oddsNoteHtml } from "./odds-note";

const TH =
  "border-b border-subtle pb-2 pr-3 last:pr-0 text-left font-mono text-xs uppercase tracking-wider text-muted";
const TD = "border-b border-subtle py-2 tabular-nums";

/** The API's page for the row; a board cached before the key links as it did. */
const rowPage = (r: RouteFlightRow, board: RouteFlightBoard): string =>
  r.page ?? `/check-flight/${r.flight_number}${board.date ? `/${board.date}` : ""}`;

function row(r: RouteFlightRow, board: RouteFlightBoard, lazy: boolean): string {
  const time = r.departure_label
    ? `<span class="text-muted"> · ${esc(r.departure_label)}</span>`
    : "";
  const aircraft = rowAircraft(r);
  const type = aircraft[0]
    ? `<span class="text-muted sm:hidden"> · ${esc(aircraft[0])}</span>`
    : "";
  const marker = rowMarker(r, board);
  const mark = marker ? `<span class="text-xs text-muted"> · ${esc(marker)}</span>` : "";
  const pill = assignmentPill(r);
  const tone = assignedTone(r.assignment);
  const assigned = pill
    ? `<div class="mt-1"><span class="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium" style="${pillStyle(toneColor(tone))}">${esc(pill)}</span></div>`
    : "";
  const types = esc(aircraft.join(", ")) || "—";
  return `<tr class="align-top"><td class="${TD} pr-3"><a href="${esc(rowPage(r, board))}" class="font-mono text-primary hover:text-accent transition-colors">${esc(r.flight_number)}</a>${time}${type}${mark}${assigned}</td><td class="${TD} hidden sm:table-cell pr-3 text-secondary">${types}</td><td class="${TD} text-right">${oddsCellHtml(r, { lazy })}</td></tr>`;
}

/**
 * The board for the planner, or "" when the pair has no nonstop (the
 * itineraries below already say so). `footerAction` is trusted markup for
 * the note's per-route action slot. With `historySrc` the cells ship without
 * their history cards, as the route page's do, and the first one opened is
 * drawn from that address: the planner page drawn on the server.
 */
export function renderRouteFlights(
  board: RouteFlightBoard,
  footerAction = "",
  historySrc?: string
): string {
  if (board.flights.length === 0) return "";
  const lazy = historySrc !== undefined;
  const frame = lazy ? ` data-history-src="${esc(historySrc)}"` : "";
  const pagePath = `/route-planner/${encodeURIComponent(board.origin)}/${encodeURIComponent(board.destination)}${board.date ? `?date=${board.date}` : ""}`;
  const rel = board.date ? ' rel="nofollow"' : "";
  const head = `<h2 class="font-display text-xl text-primary">Nonstop flights</h2><p class="mt-1 text-sm text-secondary text-pretty">${esc(boardDek(board))}</p>${oddsNoteHtml(board.odds_note, "mt-2 text-sm text-secondary text-pretty")}`;
  const table = `<div class="${TABLE_FRAME_EARLY}"${frame}><table class="${TABLE}"><thead><tr><th scope="col" class="${TH}">Flight</th><th scope="col" class="${TH} hidden sm:table-cell">Aircraft</th><th scope="col" class="${TH} text-right">Odds</th></tr></thead><tbody>${board.flights.map((r) => row(r, board, lazy)).join("")}</tbody></table></div><p class="mt-3 text-xs"><a href="${pagePath}"${rel} class="text-accent hover:underline">Route page →</a></p>`;
  const legend = hasVerifiedRow(board) ? ` ${esc(VERIFIED_LEGEND)}` : "";
  const action = footerAction ? ` ${footerAction}` : "";
  return `${head}<div class="bg-surface border border-subtle rounded-lg p-4 mt-4 mb-8">${table}<p class="mt-4 text-xs text-muted">${esc(board.note)}${legend}${action}</p></div>`;
}
