/**
 * "3 more planes got Starlink since your last visit on Dec 12": one quiet line
 * for a returning reader of the homepage or /fleet, linking the log that lists
 * them. The server renders it hidden, with the log's day counts on it
 * (install-days.ts); client/since-visit.ts compares them with what this
 * browser saw last time and fills it in, or leaves it hidden on a first visit
 * or when nothing is new. Nothing about the visit leaves the browser.
 */
import { SINCE_VISIT_ID } from "../client/since-visit";
import { type InstallDays, daysAttr } from "../database/install-days";
import { LINK } from "./layout";

export function SinceVisitLine({
  days,
  className = "",
}: { days: InstallDays | null | undefined; className?: string }) {
  if (!days) return null;
  // Spaces either side: read as plain text, its words never run into the
  // ones around it (tests/plain-text.test.ts).
  return (
    <>
      {" "}
      <p
        id={SINCE_VISIT_ID}
        hidden
        data-today={days.today}
        data-from={days.from}
        data-found={daysAttr(days.days)}
        className={`text-sm text-secondary text-pretty ${className}`}
      >
        {/* Words for a reader with no script, who never sees the line: the
          script writes the count over them. */}
        <a href="/newly-equipped" className={LINK} data-since-count="">
          Planes newly equipped
        </a>
        <span data-since-when="" />
      </p>{" "}
    </>
  );
}
