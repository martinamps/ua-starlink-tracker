/**
 * One short line under a fleet page's count, for the two things a search
 * reader asks next: is it free, and does my flight have it. Each part links
 * what answers it, so a phone's first screen holds both without a new block.
 */
import { type SiteConfig, siteAirline, siteTenant } from "../../airlines/registry";
import { LINK } from "../layout";

/** Airlines whose fleet pages carry the line. It has been read on a 360 px
 * phone on United's pages only; an airline joins once its own have been. */
const NOTE_AIRLINES: ReadonlySet<string> = new Set(["UA"]);

/** Whether this site's fleet pages carry the line: a page gives it something
 * to jump to (a card's id) only where it does. */
export function hasFleetAnswerNote(site: SiteConfig): boolean {
  const tenant = siteTenant(site);
  return tenant !== "ALL" && NOTE_AIRLINES.has(tenant.code);
}

// On a phone the two links don't fit one row beside each other (a 360 px
// screen leaves a type page's card 284 px), so each takes its own 24 px row,
// 8 px from the other so a tap on the seam opens neither by mistake, and the
// dot between them goes. From `sm` up they share a row, each a box of
// its own: under large text the second moves to the next row whole, and the
// two never overlap.
const NOTE_LINK = `${LINK} py-0.5 sm:inline-block sm:whitespace-nowrap`;

export function FleetAnswerNote({
  site,
  idPrefix,
  free,
  formId = null,
  className = "",
}: {
  site: SiteConfig;
  /** "fleet" or "type", the start of the links' ids. Nothing counts a tap on
   * them yet; the ids are there for the tests and for a count to come. */
  idPrefix: string;
  /** Whether the count above has Starlink aircraft in it. "Free" under a
   * count of none would promise something no flight on the type can give.
   * The words name Starlink: under "3 of 98" a bare "free" would read as the
   * Wi-Fi on all 98. */
  free: boolean;
  /** The flight form's card further down this page, where there is one: the
   * link jumps to it rather than loading the flight check's own page. */
  formId?: string | null;
  /** Spacing, and how a phone's two rows line up (max-sm:items-start in a
   * left-set card, max-sm:items-center under a centered heading). */
  className?: string;
}) {
  if (!hasFleetAnswerNote(site)) return null;
  const programme = siteAirline(site).freeForMembersOf;
  const showFree = free && Boolean(programme) && site.features.freePage;
  const showCheck = site.features.checkFlightPage;
  if (!showFree && !showCheck) return null;
  // The space before it is the line's own, so a page that draws no line keeps
  // the markup it had.
  return (
    <>
      {" "}
      <p className={`text-sm text-secondary max-sm:flex max-sm:flex-col max-sm:gap-2 ${className}`}>
        {showFree && (
          <a id={`${idPrefix}-free-link`} href="/is-starlink-free" className={NOTE_LINK}>
            {`Starlink is free for ${programme} members`}
          </a>
        )}
        {showFree && showCheck && (
          <>
            <span className="text-subtle max-sm:hidden" aria-hidden="true">
              {"\u00a0·"}
            </span>{" "}
          </>
        )}
        {showCheck && (
          <a
            id={`${idPrefix}-check-link`}
            href={formId ? `#${formId}` : "/check-flight"}
            className={NOTE_LINK}
          >
            {`Check your flight ${formId ? "↓" : "→"}`}
          </a>
        )}
      </p>
    </>
  );
}
