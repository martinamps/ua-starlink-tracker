import React from "react";
import { LINK } from "./layout";
import { fmt, longSourceDate } from "./ui/format";

/** A finished month with an account worth reading, and how many it listed. */
export interface MonthSummary {
  month: string;
  listed: number;
}

/** "Month by month: November 2026 (77 planes)", newest first: the line the
 * timeline, install pace and newly equipped pages carry to each account. */
export function MonthAccountLinks({
  months,
  className = "",
}: {
  months?: readonly MonthSummary[];
  className?: string;
}) {
  if (!months || months.length === 0) return null;
  const newest = [...months].reverse();
  return (
    <p className={`text-sm text-secondary ${className}`}>
      Month by month:{" "}
      {newest.map((m, i) => (
        <React.Fragment key={m.month}>
          {i > 0 && " · "}
          <a href={`/timeline/${m.month}`} className={LINK}>
            {longSourceDate(m.month)}
          </a>{" "}
          ({fmt(m.listed)} planes)
        </React.Fragment>
      ))}
    </p>
  );
}
