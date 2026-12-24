import type { ReportLeg, ReportScope } from "../../server/flown-report";
import { REPORTS_PER_LEG, reportKey } from "../../server/flown-report";
import { routePairLabel } from "../../utils/airport-places";
import { Eyebrow, Panel, buttonClass } from "../layout";
import { fmt } from "../ui/format";

/**
 * "Did it have Starlink?" beside a flown flight's answer: two buttons while
 * the leg takes answers, and what travellers said, as their word. Nothing here
 * changes the answer above it.
 */

/** What a tap keeps, said where the tap is made. */
export const FLOWN_REPORT_NOTE =
  "A tap keeps the flight, the date, the leg, the plane we named, our answer, yours and the hour, and nothing about you. We count one answer per leg from each connection.";

const people = (n: number) => `${fmt(n)} ${n === 1 ? "traveller" : "travellers"}`;

/** "2 travellers said it had Starlink; 1 said it didn't." */
export function countLine(had: number, didnt: number): string {
  const parts: string[] = [];
  if (had > 0) parts.push(`${people(had)} said it had Starlink`);
  if (didnt > 0) parts.push(`${parts.length > 0 ? fmt(didnt) : people(didnt)} said it didn't`);
  return `${parts.join("; ")}.`;
}

function LegReport({
  leg,
  flightNumber,
  date,
  scope,
  several,
}: {
  leg: ReportLeg;
  flightNumber: string;
  date: string;
  scope: ReportScope;
  several: boolean;
}) {
  const total = leg.counts.had + leg.counts.didnt;
  return (
    <div
      className="mt-3 first:mt-0"
      {...(leg.open
        ? { "data-flown-report": reportKey(flightNumber, date, leg.origin, scope) }
        : {})}
    >
      {several && (
        <p className="text-sm font-semibold text-primary">
          {leg.destination ? routePairLabel(leg.origin, leg.destination) : `From ${leg.origin}`}
        </p>
      )}
      {leg.open && (
        <>
          <div data-flown-buttons="">
            <p className="text-sm text-secondary text-pretty">
              Were you on it? Tell us what you found on board.
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className={buttonClass("secondary", "sm")} data-said="had">
                It had Starlink
              </button>
              <button type="button" className={buttonClass("secondary", "sm")} data-said="didnt">
                It didn't
              </button>
            </div>
          </div>
          <p className="text-sm text-secondary" aria-live="polite" data-flown-thanks="" hidden />
        </>
      )}
      {total > 0 && (
        <p className="mt-2 text-sm text-secondary text-pretty">
          {countLine(leg.counts.had, leg.counts.didnt)} Their word, not checked by us: it doesn't
          change our answer.{total >= REPORTS_PER_LEG && ` We keep the first ${REPORTS_PER_LEG}.`}
        </p>
      )}
    </div>
  );
}

export function FlownReportPanel({
  legs,
  flightNumber,
  date,
  scope,
}: {
  legs: ReportLeg[];
  flightNumber: string;
  date: string;
  scope: ReportScope;
}) {
  const several = legs.length > 1;
  return (
    <Panel>
      <Eyebrow>Did it have Starlink? Travellers' word</Eyebrow>
      {legs.map((leg) => (
        <LegReport
          key={leg.origin}
          leg={leg}
          flightNumber={flightNumber}
          date={date}
          scope={scope}
          several={several}
        />
      ))}
      {legs.some((l) => l.open) && (
        <p className="mt-3 text-xs text-muted text-pretty">{FLOWN_REPORT_NOTE}</p>
      )}
    </Panel>
  );
}
