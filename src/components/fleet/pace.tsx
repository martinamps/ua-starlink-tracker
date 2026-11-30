import { Fragment } from "react";
import type { FleetPageData } from "../../types";
import { Section } from "../layout";
import { fmt, monthDay } from "../ui/format";

export function InstallPaceSection({
  pace,
  projectionHref,
}: {
  pace: FleetPageData["installPace"];
  /** /install-rate when this host serves it: the monthly pace against the
   * airline's stated targets. The link promises no more than that page gives,
   * and that page states no finish date of ours. */
  projectionHref?: string | null;
}) {
  if (!pace || pace.weeks.length === 0) return null;
  const totalRecent = pace.weeks.reduce((s, w) => s + w.installs, 0);
  if (totalRecent === 0 && pace.express.starlink === 0 && pace.mainline.starlink === 0) return null;
  const peak = Math.max(1, ...pace.weeks.map((w) => w.installs));
  const first = pace.weeks[0];
  const current = pace.weeks[pace.weeks.length - 1];

  return (
    <Section
      wide
      title="Install pace"
      dek={
        <>
          Aircraft added per week: {fmt(totalRecent)} in the last {pace.weeks.length} weeks, this
          week so far included.
        </>
      }
    >
      <div
        className="flex items-end gap-1.5 h-28"
        role="img"
        aria-label={pace.weeks
          .map((w) => `Week of ${monthDay(w.weekStart)}: ${fmt(w.installs)}`)
          .join(", ")}
      >
        {pace.weeks.map((w) => (
          <Fragment key={w.weekStart}>
            <div className="flex-1 flex flex-col items-center gap-1">
              <span className="text-xs text-secondary tabular-nums">
                {w.installs > 0 ? fmt(w.installs) : ""}
              </span>{" "}
              <div
                className={`w-full bg-[var(--color-accent)] rounded-t ${
                  w === current ? "opacity-40" : "opacity-80"
                }`}
                style={{ height: `${(w.installs / peak) * 80}px` }}
              />
            </div>{" "}
          </Fragment>
        ))}
      </div>{" "}
      <div className="flex justify-between text-xs text-muted mt-1">
        <span>Week of {monthDay(first.weekStart)}</span> <span>This week so far</span>
      </div>{" "}
      {projectionHref && (
        <p className="text-sm text-secondary mt-4 text-pretty">
          <a href={projectionHref} className="text-accent hover:underline">
            Monthly pace against stated targets →
          </a>
        </p>
      )}
    </Section>
  );
}
