import type { ReactNode } from "react";
import { LINK } from "../../components/layout";
import { type SiteConfig, siteAirline } from "../registry";

// Inline, so the line still wraps word by word. The padding widens what a
// finger can hit; NOTE_ROWS makes the room for it.
const NOTE_LINK = `${LINK} py-1`;

// An inline link's padding adds nothing to its row's height, so on 20 px rows
// two wrapped rows of these links shared a strip, and a tap there opened the
// lower link. These rows are tall enough to hold a whole link (text-sm glyphs
// up to 1.4 em tall, plus the padding), and the margin gives the extra back,
// so one row still takes 20 px of the page. Raised, because from `sm` up the
// block after the header would otherwise lie over the links' bottom edge.
const NOTE_ROWS = "relative z-10 -my-1 block leading-7";

// "Whole fleet" beside United's programme is 19 px too wide for a 320 px
// screen. Under 360 px it drops its first word and reads "Fleet", the menu's
// word and Alaska's, so the line stays one row there too.
const DROPS_FIRST_WORD = "max-[360px]:hidden";
const REST_CAPITALIZED = "max-[360px]:capitalize";

/**
 * The two things a search reader asks after "how many": is it free, and which
 * planes. Above the flight form on a phone, where the page's own answer on
 * price is drawn after the form or sits screens down. Only where the airline
 * names a programme and both pages are served.
 *
 * It has to stay one row at 360 px: a second row costs the form 28 px of the
 * first screen. A long programme name takes the shorter `fleetLabel`.
 */
export function freeAndFleetNote(
  site: SiteConfig,
  fleetLabel: "Whole fleet" | "Fleet" = "Whole fleet"
): ReactNode {
  const programme = siteAirline(site).freeForMembersOf;
  if (!programme || !site.features.freePage || !site.features.fleetPage) return null;
  const shortens = fleetLabel === "Whole fleet";
  return (
    <span className={NOTE_ROWS}>
      <a id="home-free-link" href="/is-starlink-free" className={NOTE_LINK}>
        Free for {programme} members
      </a>
      {/* The dot holds to the first link, so a wrapped line never starts with it. */}
      <span className="text-subtle" aria-hidden="true">
        {"\u00a0·"}
      </span>{" "}
      <a
        id="home-fleet-link"
        href="/fleet"
        className={`${NOTE_LINK} whitespace-nowrap${shortens ? ` ${REST_CAPITALIZED}` : ""}`}
      >
        {shortens ? (
          <>
            <span className={DROPS_FIRST_WORD}>Whole </span>fleet →
          </>
        ) : (
          `${fleetLabel} →`
        )}
      </a>
    </span>
  );
}
