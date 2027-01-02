import type React from "react";
import type { RouteFlightBoard, RouteFlightRow } from "../api/route-flights";
import { FIELD_CLASS } from "./flight-search-form";
import { ClientScriptTag, DataTable, LINK, Section, Td, Th, buttonClass } from "./layout";
import { oddsCellHtml } from "./odds-history";
import { OddsNoteLine } from "./odds-note";
import {
  VERIFIED_LEGEND,
  assignedTone,
  assignmentPill,
  boardDek,
  emptyBoardMessage,
  hasVerifiedRow,
  rowAircraft,
  rowMarker,
} from "./route-flights-copy";
import { Pill } from "./ui/tone";

function FlightCell({ row, board }: { row: RouteFlightRow; board: RouteFlightBoard }) {
  const pill = assignmentPill(row);
  const marker = rowMarker(row, board);
  const [type] = rowAircraft(row);
  return (
    <Td className="pr-3">
      <a href={row.page} className="font-mono text-primary hover:text-accent transition-colors">
        {row.flight_number}
      </a>
      {row.departure_label && <span className="text-muted"> · {row.departure_label}</span>}
      {type && <span className="text-muted sm:hidden"> · {type}</span>}
      {marker && <span className="text-xs text-muted"> · {marker}</span>}
      {pill && " "}
      {pill && (
        <div className="mt-1">
          <Pill tone={assignedTone(row.assignment)}>{pill}</Pill>
        </div>
      )}
    </Td>
  );
}

/** A date the board was asked for and leaves out, and why (unusedDateNote). */
export interface UnusedDate {
  /** YYYY-MM-DD for the date box, or "" where what was sent is no date. */
  day: string;
  note: string;
}

/** The nonstop board: every flight on the pair, in boardOrder. */
export function RouteFlightsSection({
  board,
  path,
  plannerHref,
  unusedDate,
  movedNote,
  footerAction,
}: {
  board: RouteFlightBoard;
  /** The page's own path, which the date form GETs. */
  path: string;
  /** The planner's connections for the pair; null where it lists none. */
  plannerHref: string | null;
  unusedDate?: UnusedDate | null;
  /** That flight numbers listed here may be on other routes by the board's
   * day, as the planner says it (plannedMoveNote). */
  movedNote?: string | null;
  /** Rendered after the note: the slot for a per-route action (e.g. alerts). */
  footerAction?: React.ReactNode;
}) {
  const empty = emptyBoardMessage(board);
  const shownDate = board.date ?? (unusedDate?.day || undefined);
  const historySrc = `/api/route-flights?${new URLSearchParams({
    origin: board.origin,
    destination: board.destination,
    ...(board.date ? { date: board.date } : {}),
    history: "1",
  })}`;
  return (
    <Section id="all-flights" title="Nonstop flights" dek={empty ? undefined : boardDek(board)}>
      {board.nonstop && (
        <form
          method="get"
          action={path}
          className="mb-4 flex flex-wrap items-end gap-2"
          aria-label="Filter by date"
        >
          <label className="min-w-0 text-xs text-muted" htmlFor="board-date">
            Date
            <input
              id="board-date"
              type="date"
              name="date"
              defaultValue={shownDate}
              className={`${FIELD_CLASS} mt-1 sm:w-auto`}
            />
          </label>{" "}
          {/* On a phone the button is as tall as the 44px field beside it. */}
          <button type="submit" className={`${buttonClass("secondary", "sm")} max-sm:min-h-11`}>
            Filter
          </button>{" "}
          {shownDate && (
            <a href={path} className={`text-xs ${LINK}`}>
              Clear
            </a>
          )}
        </form>
      )}{" "}
      {unusedDate && (
        <>
          <p className="mb-4 text-sm text-secondary text-pretty">{unusedDate.note}</p>{" "}
        </>
      )}
      {movedNote && (
        <>
          <p className="mb-4 text-sm text-secondary text-pretty">{movedNote}</p>{" "}
        </>
      )}
      {board.odds_note && (
        <OddsNoteLine
          note={board.odds_note}
          className="mb-4 max-w-2xl text-sm text-secondary text-pretty"
        />
      )}{" "}
      {empty ? (
        <p className="text-sm text-secondary">
          {empty}
          {plannerHref && " "}
          {plannerHref && (
            <a href={plannerHref} className={LINK}>
              Compare connections
            </a>
          )}
        </p>
      ) : (
        <DataTable stackEarly data-history-src={historySrc}>
          <thead>
            <tr>
              <Th>Flight</Th>
              <Th optional>Aircraft</Th>
              <Th numeric>Odds</Th>
            </tr>
          </thead>
          <tbody>
            {board.flights.map((row) => (
              <tr key={row.flight_number} className="align-top">
                <FlightCell row={row} board={board} />
                <Td optional className="pr-3 text-secondary">
                  {rowAircraft(row).join(", ") || "—"}
                </Td>
                <Td numeric>
                  <div
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: oddsCellHtml escapes every value; the planner's bundle draws the same cell
                    dangerouslySetInnerHTML={{ __html: oddsCellHtml(row, { lazy: true }) }}
                  />
                </Td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}{" "}
      <p className="mt-4 text-xs text-muted">
        {board.note}
        {hasVerifiedRow(board) && ` ${VERIFIED_LEGEND}`}
        {footerAction && <> {footerAction}</>}
      </p>
      {board.flights.some((f) => f.history) && <ClientScriptTag name="route-board" />}
    </Section>
  );
}
