/**
 * "3 more planes got Starlink since your last visit on Dec 12": one quiet line
 * for a returning reader of the homepage or /fleet, linking the log that lists
 * them. The server renders it hidden, with the log's day counts on it
 * (install-days.ts); client/since-visit.ts compares them with what this
 * browser saw last time and fills it in, or leaves it hidden on a first visit
 * or when nothing is new. Nothing about the visit leaves the browser: the
 * link's mark says only that the log was reached by it.
 */
import { SINCE_VISIT_ID } from "../client/since-visit";
import { type InstallDays, daysAttr } from "../database/install-days";
import type { InstallLogVia } from "../observability/view-words";
import { LINK } from "./layout";

/** The line's link: the log, with a fragment its script reads to count the
 * view as the line's (newly_equipped.view via:since). The log's request
 * carries no fragment, so it is the same as any other's. */
const SINCE_MARK: InstallLogVia = "since";
export const SINCE_LINK = `/newly-equipped#${SINCE_MARK}`;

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
        <a href={SINCE_LINK} className={LINK} data-since-count="">
          Planes newly equipped
        </a>
        <span data-since-when="" />
      </p>{" "}
    </>
  );
}
