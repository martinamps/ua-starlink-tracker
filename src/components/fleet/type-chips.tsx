/**
 * The fleet list's first answer to "which planes?": the aircraft types as
 * chips with their Starlink share, right under the count, so a phone's first
 * screen leads somewhere a reader can tap. Where the site has type pages,
 * each type with one links there and prints that page's own figure; the rest
 * stay in "Starlink by aircraft type" below. Where it has none, every type
 * jumps to its block of squares in "Every aircraft" with its row's figure.
 * Aircraft counted by type, not plane by plane, get counts, never a share:
 * the header gives none for a sum a type rule picked. On the hub that is any
 * type with a by-type airline's aircraft in it.
 */
import {
  NOT_IN_ROLLOUT_CHIP,
  type TypeChipFigure,
  effectiveCount,
} from "../../airlines/aircraft-pages";
import type { AirlineChartGaps } from "../../database/roster";
import type { BodyClass, FleetFamily } from "../../types";
import { chipClass } from "../layout";
import { fmt, pct } from "../ui/format";
import { Meter } from "../ui/meter";
import { familyAnchor } from "./hangar";
import { type FleetTypeLink, familyLabel } from "./type-bars";

export const FLEET_TYPES_ID = "fleet-types";

export interface FleetTypeChip {
  family: string;
  label: string;
  /** /fleet/{slug}, or the type's block in "Every aircraft" on this page. */
  href: string;
  /** "39%", "24 of 24" where counted by type, or the type page's own words
   * where it gives no share. */
  figure: string;
  /** The chip's bar, 0..1; null (no share) and 0 draw none. */
  share: number | null;
}

// Widebodies first: the 777 and 787 pages are the most opened, and the
// longer the flight, the more its Wi-Fi matters. Regional types, the least
// opened, come last. Within a group the type with the most aircraft leads:
// it is the one a reader is most likely booked on.
const BODY_ORDER: Record<BodyClass, number> = { widebody: 0, narrowbody: 1, regional: 2 };

export function fleetTypeChips(
  families: FleetFamily[],
  typeLinks: Map<string, FleetTypeLink>,
  {
    pageFigures = new Map(),
    chartGaps = null,
    byType = false,
    byTypeAirlines = new Set(),
  }: {
    /** Each type page's figure, by family (answerChipFigure). */
    pageFigures?: ReadonlyMap<string, TypeChipFigure>;
    /** Types the airline's own chart counts more of than are named here. */
    chartGaps?: AirlineChartGaps | null;
    /** The site's airline is counted by aircraft type, not plane by plane. */
    byType?: boolean;
    /** On the hub, the airlines counted by aircraft type. */
    byTypeAirlines?: ReadonlySet<string>;
  } = {}
): FleetTypeChip[] {
  // Only page types where there are pages: a row of 19 chips on United
  // pushed the flight check below an iPhone SE's first screen, for three
  // types of 11 aircraft between them that the bars below still list.
  const pagesOnly = typeLinks.size > 0;
  const counts = (f: FleetFamily) =>
    byType || f.tails.some((t) => t.airline !== undefined && byTypeAirlines.has(t.airline));
  return (
    families
      .filter((f) => f.family !== "unknown" && f.total > 0)
      // A page type whose page has no answer to vouch for gets no chip: the
      // page itself would be a 404.
      .filter((f) =>
        pagesOnly ? typeLinks.has(f.family) && pageFigures.has(f.family) : !f.outsideProgramme
      )
      .sort(
        (a, b) =>
          BODY_ORDER[a.body] - BODY_ORDER[b.body] ||
          b.total - a.total ||
          familyLabel(a.family, typeLinks).localeCompare(familyLabel(b.family, typeLinks))
      )
      .map((f): FleetTypeChip => {
        const label = familyLabel(f.family, typeLinks);
        const link = typeLinks.get(f.family);
        const shown = (link && pageFigures.get(f.family)) || rowFigure(f, chartGaps, counts(f));
        const href = link ? `/fleet/${link.slug}` : `#${familyAnchor(f.family)}`;
        return { family: f.family, label, href, ...shown };
      })
  );
}

/** A type with no page: its by-type row's figure, raised to the airline's
 * own count where that is higher, as a type page would raise it. */
function rowFigure(f: FleetFamily, gaps: AirlineChartGaps | null, byType: boolean): TypeChipFigure {
  if (f.outsideProgramme) return { figure: NOT_IN_ROLLOUT_CHIP, share: null };
  const charted = gaps?.types.find((t) => t.family === f.family);
  const n = charted ? effectiveCount(f.starlink, charted.connected, f.total) : f.starlink;
  const figure = byType ? `${fmt(n)} of ${fmt(f.total)}` : pct(n, f.total);
  return { figure, share: n / f.total };
}

export function FleetTypeChips({
  chips,
  className = "",
}: {
  chips: FleetTypeChip[];
  className?: string;
}) {
  if (chips.length === 0) return null;
  return (
    <>
      {" "}
      <ul
        id={FLEET_TYPES_ID}
        aria-label="Aircraft types"
        className={`flex flex-wrap justify-center gap-1.5 ${className}`}
      >
        {chips.map((c) => (
          // A flex item, so the chip sits on no line box: rows stand a gap
          // apart, not a line's height.
          <li key={c.family} className="flex">
            <a href={c.href} className={`${chipClass("sm")} relative overflow-hidden`}>
              {c.label}
              <span className="sr-only">:</span>{" "}
              <span className={c.share ? "text-accent" : "text-muted"}>{c.figure}</span>
              {c.share ? (
                // Along the chip's foot, in its own padding: the share as a
                // bar, so the row reads as a chart at a glance. The track is
                // the chip's own color, so only the fill shows.
                <Meter share={c.share} size="xs" className="absolute inset-x-0 bottom-0" />
              ) : null}
            </a>{" "}
          </li>
        ))}
      </ul>
    </>
  );
}
