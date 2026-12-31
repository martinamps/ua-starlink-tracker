import { type CSSProperties, Fragment } from "react";
import type { FleetPageData } from "../../types";
import { Section } from "../layout";
import { quietListSentence } from "../quiet-list";
import { fmt, monthDay } from "../ui/format";

export function InstallPaceSection({
  pace,
  projectionHref,
  quietSince,
}: {
  pace: FleetPageData["installPace"];
  /** /install-rate when this host serves it: the monthly pace against the
   * airline's stated targets. The link promises no more than that page gives,
   * and that page states no finish date of ours. */
  projectionHref?: string | null;
  /** The last day the list or the count grew, once it has gone quiet
   * (getListQuietSince). */
  quietSince?: string | null;
}) {
  if (!pace || pace.weeks.length === 0) return null;
  const totalRecent = pace.weeks.reduce((s, w) => s + w.installs, 0);
  // The weeks leave out planes added in bulk, so a fleet can grow through ten
  // empty ones, as Alaska's did; an empty chart would say that installs stopped.
  if (totalRecent === 0) return null;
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
          week so far included.{quietSince && ` ${quietListSentence(quietSince)}`}
        </>
      }
    >
      <div className="pace-frame">
        <div
          className="pace-chart flex items-end gap-1.5 h-28"
          role="img"
          aria-label={pace.weeks
            .map((w) => `Week of ${monthDay(w.weekStart)}: ${fmt(w.installs)}`)
            .join(", ")}
        >
          {/* Count over bar, drawn bottom up; in a narrow frame each week is
              a row of date, bar and count instead (.pace-chart in tailwind.css). */}
          {pace.weeks.map((w) => (
            <Fragment key={w.weekStart}>
              <div className="pace-week flex-1 flex flex-col-reverse items-center gap-1">
                <span className="pace-when text-xs text-muted tabular-nums">
                  {monthDay(w.weekStart)}
                </span>{" "}
                <div
                  className={`pace-bar w-full bg-[var(--color-accent)] rounded-t ${
                    w === current ? "opacity-40" : "opacity-80"
                  }`}
                  style={{ "--share": w.installs / peak } as CSSProperties}
                />{" "}
                <span className="pace-count text-xs text-secondary tabular-nums">
                  {w.installs > 0 ? fmt(w.installs) : ""}
                </span>
              </div>{" "}
            </Fragment>
          ))}
        </div>{" "}
        <div className="pace-axis flex justify-between text-xs text-muted mt-1">
          <span>Week of {monthDay(first.weekStart)}</span> <span>This week so far</span>
        </div>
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
