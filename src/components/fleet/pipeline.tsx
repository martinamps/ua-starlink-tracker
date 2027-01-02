import { Fragment, type ReactNode } from "react";
import { aircraftName } from "../../airlines/aircraft-families";
import { TYPE_DISPLAY } from "../../airlines/aircraft-pages";
import { AIRLINES } from "../../airlines/registry";
import { likelyShopExitOf, shopExitTimelineOf } from "../../database/shop-exit";
import type {
  FleetMovement,
  FleetProgressRow,
  FleetProgressTailRow,
  LikelyShopExitRow,
  SheetModNote,
  ShopExitRow,
} from "../../types";
import { STATION_NAMES, stationPhrase } from "../../utils/mod-stations";
import { utcToday } from "../../utils/sheet-mod-note";
import { sheetRowDated } from "../../utils/sheet-stamp";
import { EYEBROW, H2, LINK, PANEL, SECTION_WIDE, StatValue, WRAP_AT_LARGE_TEXT } from "../layout";
import {
  LIKELY_ID,
  LIKELY_TITLE,
  LikelyShopExitLine,
  LikelyShopExitNote,
  ShopExitTimelineLine,
} from "../shop-exit-timeline";
import { EYEBROW_TEXT } from "../ui/box-classes";
import { capitalize, fmt, monthDay, pct, shortDate } from "../ui/format";
import { Meter } from "../ui/meter";
import { PROVIDER_LABEL } from "./providers";

export type PipelineMap = Map<string, FleetProgressTailRow>;

/** "MLB Melbourne, FL · MIA Miami, FL" for every decodable code in `codes`:
 * mobile has no hover, so each code painted on a chip is spelled out once. */
export function stationKey(codes: Array<string | null>): string {
  return [...new Set(codes)]
    .filter((c): c is string => !!c && !!STATION_NAMES[c])
    .sort()
    .map((c) => `${c} ${STATION_NAMES[c]}`)
    .join(" · ");
}

/** Progress-sheet column code ("39M", "77W") as the aircraft name the rest of the page uses. */
export function sheetTypeName(code: string): string {
  return Object.hasOwn(TYPE_DISPLAY, code) ? TYPE_DISPLAY[code] : aircraftName(code);
}

const PIPELINE_LABEL: Record<FleetProgressTailRow["state"], string> = {
  in_mod: "being installed",
  verification_needed: "awaiting verification",
  scheduled: "queued for install",
};

export function pipelinePhrase(state: FleetProgressTailRow["state"], loc: string | null): string {
  return `${PIPELINE_LABEL[state]}${loc ? ` at ${stationPhrase(loc)}` : ""}`;
}

/**
 * The fleet sheet's hangar note as a phrase: "being fitted with Starlink at
 * MIA (Miami, FL), due back about Dec 17". The date is the sheet's own month
 * and day; with none, the phrase carries none. A note the sheet itself doubts
 * says so and claims no fit. An induction note claims no fit either: the jet
 * is due in ("due in a hangar at TPA (Tampa, FL) about Dec 4"), and past that
 * day we know only that the visit was due, not that it began. A fit we last
 * read of before yesterday says when: the jet may have left since.
 */
export function fittingPhrase(n: SheetModNote, today = utcToday()): string {
  const where = `at ${stationPhrase(n.station)}`;
  if (n.induction) {
    return n.started < today
      ? `listed for a hangar visit ${where} from about ${monthDay(n.started)}`
      : `due in a hangar ${where} about ${monthDay(n.started)}`;
  }
  const readOn = utcToday(n.read_at * 1000);
  const asOf =
    Date.parse(today) - Date.parse(readOn) > 86_400_000 ? ` as of ${monthDay(readOn)}` : "";
  const lead = n.unsure
    ? `in a hangar ${where}${asOf}, possibly for Starlink`
    : `being fitted with Starlink ${where}${asOf}`;
  if (!n.due_back) return lead;
  return `${lead}, ${n.due_back < today ? "was due" : "due"} back about ${monthDay(n.due_back)}`;
}

// anchorBase lets a type page point chips at the /fleet registry rows, the
// only page that carries the t-{tail} ids.
export function PipelineTailChip({
  row,
  anchorBase = "",
}: { row: FleetProgressTailRow; anchorBase?: string }) {
  const cls =
    row.state === "in_mod"
      ? "pipe-chip pipe-chip-mod"
      : row.state === "verification_needed"
        ? "pipe-chip pipe-chip-verif"
        : "pipe-chip pipe-chip-sched";
  return (
    <a
      href={`${anchorBase}#t-${row.tail}`}
      title={`${sheetTypeName(row.type_code)} · ${pipelinePhrase(row.state, row.mod_location)}`}
      className={cls}
    >
      {row.tail} {row.mod_location && <span className="opacity-60 ml-1">{row.mod_location}</span>}
    </a>
  );
}

// One bar per segment card: complete → verifying → in mod → queued, ordered by
// proximity to completion so the cyan mass anchors left; the bare track is
// "not started". Every nonzero state keeps a 3px floor — 4 verifying of 900 is
// the point of the bar, not a rounding error.
export function PipelineBar({
  complete,
  verifying,
  inMod,
  queued,
  total,
}: {
  complete: number;
  verifying: number;
  inMod: number;
  queued: number;
  total: number | null;
}) {
  if (!total || total <= 0) return null;
  const segs = [
    { n: complete, cls: "bar-complete", label: "complete" },
    { n: verifying, cls: "bar-verif", label: "awaiting verification" },
    { n: inMod, cls: "bar-inmod", label: "being installed" },
    { n: queued, cls: "bar-queued", label: "queued" },
  ].filter((s) => s.n > 0);
  return (
    <Meter
      size="lg"
      gap
      className="mt-2"
      label={
        segs.length > 0
          ? `${segs.map((s) => `${fmt(s.n)} ${s.label}`).join(", ")}, of ${fmt(total)}`
          : "no installs yet"
      }
      segments={segs.map((s) => ({
        key: s.label,
        share: s.n / total,
        className: s.cls,
        title: `${s.label}: ${fmt(s.n)}`,
        minPx: 3,
      }))}
    />
  );
}

const MOVEMENT_GLYPH: Record<FleetMovement["kind"], { ch: string; cls: string }> = {
  entered_mod: { ch: "○", cls: "dot-mod" },
  to_verification: { ch: "◎", cls: "dot-verif" },
  queued: { ch: "◌", cls: "text-muted" },
  confirmed: { ch: "◉", cls: "text-accent" },
  // The registry's half-filled mark for the same tier.
  listed: { ch: "◍", cls: "text-accent" },
};

function movementText(m: FleetMovement): string {
  switch (m.kind) {
    case "entered_mod":
      return pipelinePhrase("in_mod", m.mod_location);
    case "to_verification":
      return pipelinePhrase("verification_needed", null);
    case "queued":
      return pipelinePhrase("scheduled", m.mod_location);
    case "confirmed":
      return "Starlink verified";
    case "listed":
      return PROVIDER_LABEL.starlink_listed;
  }
}

/**
 * WRAP_AT_LARGE_TEXT for the rows of these panels, and the words in them. It
 * goes by the page's column and stops at 17rem, but from 640 px a row also
 * holds the aircraft's type, or shares the panel with a second column of rows:
 * with text at 175 or 200% on a tablet, a few letters' width was left for the
 * words. There the rows go by the panel (`@container/fold`), which is wider
 * than 30rem at every such width in the default size, so nothing moves there.
 */
const ROW_WRAP = `${WRAP_AT_LARGE_TEXT} sm:@max-[30rem]/fold:flex-wrap`;
const ROW_WORDS =
  "text-secondary min-w-0 flex-1 @max-[17rem]/main:basis-full sm:@max-[30rem]/fold:basis-full";

/**
 * A panel that /fleet folds behind its heading on a phone. Open in the HTML,
 * as a crawler and a page with no script read it; the fleet bundle closes
 * every `data-fold-narrow` fold under 768 px (src/client/entries/fleet.ts),
 * so the hangar below isn't pushed screens down by lists most visitors skip.
 * A wider screen starts it open. Its heading still folds it there, so the
 * count and the plus (a cross while open) show at every width: a list closed
 * by a click must say it holds rows and opens again.
 */
export function FoldNarrowPanel({
  title,
  count,
  id,
  children,
}: {
  title: string;
  /** What the folded panel holds, beside its title: "26 aircraft". */
  count: string;
  id?: string;
  children: ReactNode;
}) {
  return (
    <details
      id={id}
      open
      data-fold-narrow=""
      className={`${PANEL} mt-4 group/fold @container/fold`}
    >
      <summary
        className={`flex cursor-pointer list-none items-baseline justify-between gap-3 group-open/fold:mb-3 [&::-webkit-details-marker]:hidden ${WRAP_AT_LARGE_TEXT}`}
      >
        <span className={EYEBROW_TEXT}>{title}</span>{" "}
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-accent">
          <span className="tabular-nums">{count}</span>
          <svg
            className="h-3.5 w-3.5 transition-transform group-open/fold:rotate-45"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 6v6m0 0v6m0-6h6m-6 0H6"
            />
          </svg>
        </span>
      </summary>{" "}
      {children}
    </details>
  );
}

const plural = (n: number, one: string, many: string) => `${fmt(n)} ${n === 1 ? one : many}`;

export function MovementsPanel({
  movements,
  anchorBase = "",
  foldNarrow = false,
  quietSince,
}: {
  movements: FleetMovement[];
  anchorBase?: string;
  /** Folded behind its heading on a phone (/fleet's pipeline). */
  foldNarrow?: boolean;
  /** The last day the list or the count grew, once it has gone quiet
   * (getListQuietSince). */
  quietSince?: string | null;
}) {
  const body =
    movements.length === 0 ? (
      <p className="text-sm text-muted">
        {quietSince
          ? "No changes are on record here from the last 14 days."
          : "No aircraft moved through the pipeline in the last 14 days."}
      </p>
    ) : (
      // As in FittingPanel: with a large browser font on a phone, the mark,
      // tail and date side by side were wider than the panel, and the date ran
      // off the screen. The row then wraps its words under the tail.
      <ul className="space-y-1 max-w-xl">
        {movements.map((m) => {
          const glyph = MOVEMENT_GLYPH[m.kind];
          return (
            <Fragment key={`${m.tail}-${m.kind}-${m.date}`}>
              <li>
                <a
                  href={`${anchorBase}#t-${m.tail}`}
                  className={`flex items-baseline gap-2 px-2 py-1 rounded text-sm hover:bg-surface-elevated transition-colors group ${ROW_WRAP}`}
                >
                  <span aria-hidden="true" className={`w-4 text-center shrink-0 ${glyph.cls}`}>
                    {glyph.ch}
                  </span>{" "}
                  <span className="font-mono text-xs text-primary group-hover:text-accent transition-colors w-16 shrink-0">
                    {m.tail}
                  </span>{" "}
                  <span className="text-muted w-20 truncate hidden sm:inline shrink-0">
                    {sheetTypeName(m.type_code)}
                  </span>{" "}
                  <span
                    className={`${ROW_WORDS} sm:truncate sm:@max-[30rem]/fold:whitespace-normal`}
                  >
                    {movementText(m)}
                  </span>{" "}
                  <span className="text-muted shrink-0 tabular-nums">{monthDay(m.date)}</span>
                </a>
              </li>{" "}
            </Fragment>
          );
        })}
      </ul>
    );
  return foldNarrow ? (
    <FoldNarrowPanel title="Latest changes" count={plural(movements.length, "change", "changes")}>
      {body}
    </FoldNarrowPanel>
  ) : (
    <div className={`${PANEL} mt-4 @container/fold`}>
      <div className={EYEBROW}>Latest changes</div> {body}
    </div>
  );
}

/** The fleet sheet's hangar notes, one line per jet: what a square's hover
 * says, readable without one. */
export function FittingPanel({
  fitting,
  anchorBase = "",
}: { fitting: SheetModNote[]; anchorBase?: string }) {
  if (fitting.length === 0) return null;
  return (
    <FoldNarrowPanel
      title="In the hangar, per the fleet sheet's notes"
      count={plural(fitting.length, "aircraft", "aircraft")}
    >
      {/* With a large browser font on a phone, a row's mark, tail and longest
          word side by side were wider than the panel, and the column, sized
          by its rows, ran off the screen. Now the row wraps its words under
          the tail, and the column is never wider than the panel. */}
      <ul className="grid grid-cols-1 sm:grid-cols-2 sm:@max-[30rem]/fold:grid-cols-1 gap-x-6 gap-y-1">
        {fitting.map((n) => (
          <Fragment key={n.tail}>
            <li>
              <a
                href={`${anchorBase}#t-${n.tail}`}
                className={`flex items-baseline gap-2 px-2 py-1 rounded text-sm hover:bg-surface-elevated transition-colors group ${ROW_WRAP}`}
              >
                <span
                  aria-hidden="true"
                  className={`w-4 text-center shrink-0 ${n.unsure ? "text-muted" : "dot-mod"}`}
                >
                  {n.unsure ? "◌" : "○"}
                </span>{" "}
                <span className="font-mono text-xs text-primary group-hover:text-accent transition-colors w-16 shrink-0">
                  {n.tail}
                </span>{" "}
                <span className={ROW_WORDS}>{capitalize(fittingPhrase(n))}</span>
              </a>
            </li>{" "}
          </Fragment>
        ))}
      </ul>{" "}
      <p className="text-xs text-muted mt-2 text-pretty">
        Dates are the sheet's own estimates. None of these aircraft is in our count.
      </p>
    </FoldNarrowPanel>
  );
}

/**
 * United planes counted on a ferry out of a fit line in the last 14 days, one
 * line each with the ferry, the day we counted it and the day our checks of
 * united.com first read Starlink on it. A count taken back is not here.
 */
export function ShopExitPanel({
  exits,
  anchorBase = "",
  nowSec,
}: { exits: ShopExitRow[]; anchorBase?: string; nowSec?: number }) {
  const rows = exits.flatMap((r) => {
    const timeline = shopExitTimelineOf(r);
    return timeline ? [{ row: r, timeline }] : [];
  });
  if (rows.length === 0) return null;
  return (
    <FoldNarrowPanel
      title="Left the fit line, last 14 days"
      count={plural(rows.length, "aircraft", "aircraft")}
    >
      <ul className="space-y-1">
        {rows.map(({ row, timeline }) => (
          <Fragment key={row.tail}>
            <li className={`flex items-baseline gap-2 px-2 py-1 text-sm ${ROW_WRAP}`}>
              <a
                href={`${anchorBase}#t-${row.tail}`}
                className="font-mono text-xs text-primary hover:text-accent transition-colors w-16 shrink-0"
              >
                {row.tail}
              </a>{" "}
              <span className="text-muted w-20 truncate hidden sm:inline shrink-0">
                {row.aircraft ? aircraftName(row.aircraft) : ""}
              </span>{" "}
              <span className={ROW_WORDS}>
                <ShopExitTimelineLine timeline={timeline} nowSec={nowSec} />
              </span>
            </li>{" "}
          </Fragment>
        ))}
      </ul>{" "}
      <p className="text-xs text-muted mt-2 text-pretty">
        Each is in our count on the fleet sheet's word and its ferry out of the line, seen in our
        flight data. Dates are the fit line's local day. The last is the day our own check first
        read Starlink, which can be days after the airline's site first showed it.
      </p>
    </FoldNarrowPanel>
  );
}

/**
 * United planes our flight data saw leave a fit line that no list names yet
 * (getLikelyShopExits): likely Starlink, never counted. Its view is counted
 * when it comes on a screen (client/view-count.ts, part `likely`).
 */
export function LikelyExitPanel({
  exits,
  anchorBase = "",
  nowSec,
}: { exits: LikelyShopExitRow[]; anchorBase?: string; nowSec?: number }) {
  const rows = exits.flatMap((r) => {
    const likely = likelyShopExitOf(r);
    return likely ? [{ row: r, likely }] : [];
  });
  if (rows.length === 0) return null;
  return (
    <FoldNarrowPanel
      id={LIKELY_ID}
      title={LIKELY_TITLE}
      count={plural(rows.length, "aircraft", "aircraft")}
    >
      <ul className="space-y-1">
        {rows.map(({ row, likely }) => (
          <Fragment key={row.tail}>
            <li className={`flex items-baseline gap-2 px-2 py-1 text-sm ${ROW_WRAP}`}>
              <a
                href={`${anchorBase}#t-${row.tail}`}
                className="font-mono text-xs text-primary hover:text-accent transition-colors w-16 shrink-0"
              >
                {row.tail}
              </a>{" "}
              <span className="text-muted w-20 truncate hidden sm:inline shrink-0">
                {row.aircraft ? aircraftName(row.aircraft) : ""}
              </span>{" "}
              <span className={ROW_WORDS}>
                <LikelyShopExitLine likely={likely} nowSec={nowSec} />
              </span>
            </li>{" "}
          </Fragment>
        ))}
      </ul>{" "}
      <LikelyShopExitNote />
    </FoldNarrowPanel>
  );
}

const SEGMENT_LABELS: Record<string, string> = {
  mainline_nb: "Mainline narrowbody",
  mainline_wb: "Mainline widebody",
  express: "Regional",
};

function Swatch({ cls }: { cls: string }) {
  return <span aria-hidden="true" className={`inline-block w-2 h-2 rounded-[1px] mr-1.5 ${cls}`} />;
}

function officialSegmentLabel(airline: string, segment: string): string {
  if (segment === "partner") {
    return AIRLINES[airline]?.programmePartners?.partners[0]?.label ?? "Partner-operated";
  }
  return SEGMENT_LABELS[segment] ?? segment;
}

// An airline's own per-type tracker: connected and pending counts only — no
// install stations, no tail names — so it gets its own section, not the sheet's.
function OfficialTrackerSection({
  progress,
  tracker,
}: {
  progress: FleetProgressRow[];
  tracker: { label: string; url: string };
}) {
  const totals = progress.filter((r) => r.type_code === "Totals");
  const stamp = totals.find((r) => r.sheet_updated)?.sheet_updated;
  const updated = stamp ? shortDate(stamp) : null;
  const name = AIRLINES[totals[0].airline]?.shortName ?? totals[0].airline;
  return (
    <section className={SECTION_WIDE}>
      <h2 className={H2}>Install progress, per {name}</h2>{" "}
      <p className="mt-1 mb-4 text-sm text-secondary text-pretty">
        From{" "}
        <a href={tracker.url} className={LINK} rel="noopener">
          {name}'s Starlink tracker
        </a>
        {updated ? ` (${updated})` : ""}. {name} counts by type, not by tail, so totals can differ
        from ours.
      </p>{" "}
      <div className="grid md:grid-cols-3 gap-4">
        {totals.map((seg) => {
          const complete = seg.starlink_complete ?? 0;
          const types = progress.filter(
            (r) => r.type_code !== "Totals" && r.segment === seg.segment
          );
          return (
            <Fragment key={seg.segment}>
              <div className={PANEL}>
                <div className={EYEBROW}>{officialSegmentLabel(seg.airline, seg.segment)}</div>{" "}
                <StatValue
                  unit={`of ${seg.total !== null ? fmt(seg.total) : "?"} connected${seg.total ? ` · ${pct(complete, seg.total)}` : ""}`}
                >
                  {fmt(complete)}
                </StatValue>{" "}
                <PipelineBar
                  complete={complete}
                  verifying={0}
                  inMod={0}
                  queued={0}
                  total={seg.total}
                />{" "}
                <ul className="text-sm text-secondary mt-3 space-y-1">
                  {types.map((r) => (
                    <Fragment key={r.type_code}>
                      <li>
                        {sheetTypeName(r.type_code)}: {fmt(r.starlink_complete ?? 0)} of{" "}
                        {fmt(r.total ?? 0)}
                      </li>{" "}
                    </Fragment>
                  ))}
                </ul>
              </div>{" "}
            </Fragment>
          );
        })}
      </div>
    </section>
  );
}

// Forward-looking: aircraft being installed or queued. The historical
// counterpart is InstallPaceSection.
export function InstallPipelineSection({
  progress,
  tails,
  movements,
  fitting = [],
  shopExits = [],
  likelyExits = [],
  quietSince,
}: {
  progress: FleetProgressRow[];
  tails: FleetProgressTailRow[];
  movements: FleetMovement[];
  fitting?: SheetModNote[];
  /** Planes counted on their ferry out of a fit line (FleetPageData.shopExits). */
  shopExits?: ShopExitRow[];
  /** Planes seen leaving a fit line that no list names (FleetPageData.likelyExits). */
  likelyExits?: LikelyShopExitRow[];
  /** The last day the list or the count grew, once it has gone quiet
   * (getListQuietSince). */
  quietSince?: string | null;
}) {
  const totals = progress.filter((r) => r.type_code === "Totals");
  if (totals.length === 0) {
    // The hangar notes come from the fleet sheet and the exits from our own
    // flight data, not the progress workbook, so they stand without it.
    if (fitting.length === 0 && shopExits.length === 0 && likelyExits.length === 0) return null;
    return (
      <section className={SECTION_WIDE}>
        <h2 className={H2}>Install pipeline</h2> <ShopExitPanel exits={shopExits} />{" "}
        <LikelyExitPanel exits={likelyExits} /> <FittingPanel fitting={fitting} />
      </section>
    );
  }
  const tracker = AIRLINES[totals[0].airline]?.officialTracker;
  if (tracker) return <OfficialTrackerSection progress={progress} tracker={tracker} />;
  const inModTypes = progress.filter(
    (r) => r.type_code !== "Totals" && ((r.in_mod ?? 0) > 0 || (r.verification_needed ?? 0) > 0)
  );
  const bySegment = new Map<string, FleetProgressTailRow[]>();
  for (const t of tails) {
    if (!bySegment.has(t.segment)) bySegment.set(t.segment, []);
    bySegment.get(t.segment)?.push(t);
  }
  const scheduled = tails.filter((t) => t.state === "scheduled");
  const stations = stationKey([
    ...tails.map((t) => t.mod_location),
    ...fitting.map((n) => n.station),
  ]);

  return (
    <section className={SECTION_WIDE}>
      <h2 className={H2}>Install pipeline</h2>{" "}
      <p className="mt-1 mb-4 text-sm text-secondary text-pretty">
        Aircraft being installed now, per the community progress sheet. Each part of the sheet is
        updated on its own, so each segment's panel carries the date of its part. The sheet's counts
        can differ slightly from ours.
      </p>{" "}
      <div className="grid md:grid-cols-3 gap-4">
        {totals.map((seg) => {
          const segRows = bySegment.get(seg.segment) ?? [];
          const segTails = segRows.filter((t) => t.state !== "scheduled");
          const segQueued = segRows.length - segTails.length;
          const complete = seg.starlink_complete ?? 0;
          const dated = sheetRowDated(seg);
          return (
            <Fragment key={seg.segment}>
              <div className={PANEL} data-segment={seg.segment}>
                <div className={EYEBROW}>{SEGMENT_LABELS[seg.segment] ?? seg.segment}</div>{" "}
                <StatValue
                  unit={`of ${seg.total !== null ? fmt(seg.total) : "?"} complete${seg.total ? ` · ${pct(complete, seg.total)}` : ""}`}
                >
                  {fmt(complete)}
                </StatValue>{" "}
                <PipelineBar
                  complete={complete}
                  verifying={seg.verification_needed ?? 0}
                  inMod={seg.in_mod ?? 0}
                  queued={segQueued}
                  total={seg.total}
                />{" "}
                <ul className="text-sm text-secondary mt-3 space-y-1">
                  {seg.in_mod !== null && (
                    <li>
                      <Swatch cls="bar-inmod" />
                      {fmt(seg.in_mod)} being installed
                    </li>
                  )}{" "}
                  {seg.verification_needed !== null && (
                    <li>
                      <Swatch cls="bar-verif" />
                      {fmt(seg.verification_needed)} awaiting verification
                    </li>
                  )}{" "}
                  {segQueued > 0 && (
                    <li>
                      <Swatch cls="bar-queued" />
                      {fmt(segQueued)} queued
                    </li>
                  )}{" "}
                </ul>{" "}
                <p className="text-xs text-muted mt-2">{`Sheet ${dated.verb} ${dated.date}`}</p>{" "}
                {segTails.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-3">
                    {segTails.map((t) => (
                      <Fragment key={t.tail}>
                        <PipelineTailChip row={t} />{" "}
                      </Fragment>
                    ))}
                  </div>
                )}
              </div>{" "}
            </Fragment>
          );
        })}
      </div>{" "}
      {(inModTypes.length > 0 || scheduled.length > 0) && (
        <div className="grid md:grid-cols-2 gap-4 mt-4">
          {inModTypes.length > 0 && (
            <div className={PANEL}>
              <div className={EYEBROW}>By type</div>{" "}
              <ul className="grid grid-cols-2 gap-2 text-sm text-secondary">
                {inModTypes.map((r) => (
                  <Fragment key={`${r.segment}-${r.type_code}`}>
                    <li>
                      {sheetTypeName(r.type_code)}:{" "}
                      {[
                        (r.in_mod ?? 0) > 0 ? `${fmt(r.in_mod ?? 0)} being installed` : "",
                        (r.verification_needed ?? 0) > 0
                          ? `${fmt(r.verification_needed ?? 0)} awaiting verification`
                          : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}
                    </li>{" "}
                  </Fragment>
                ))}
              </ul>
            </div>
          )}{" "}
          {scheduled.length > 0 && (
            <div className={PANEL}>
              <div className={EYEBROW}>Queued for install</div>{" "}
              <div className="flex flex-wrap gap-1.5">
                {scheduled.map((t) => (
                  <Fragment key={t.tail}>
                    <PipelineTailChip row={t} />{" "}
                  </Fragment>
                ))}
              </div>
            </div>
          )}
        </div>
      )}{" "}
      <ShopExitPanel exits={shopExits} /> <LikelyExitPanel exits={likelyExits} />{" "}
      <FittingPanel fitting={fitting} />{" "}
      {tails.length > 0 && (
        <MovementsPanel movements={movements} foldNarrow quietSince={quietSince} />
      )}{" "}
      {stations && <p className="text-xs text-muted mt-3">Install stations: {stations}</p>}
    </section>
  );
}
