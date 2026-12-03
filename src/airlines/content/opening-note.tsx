import type { ReactNode } from "react";
import { LINK } from "../../components/layout";
import { type SiteConfig, siteAirline } from "../registry";

// Inline, so its padding widens what a finger can hit and leaves the line's
// height alone.
const NOTE_LINK = `${LINK} py-1`;

/**
 * The two things a search reader asks after "how many": is it free, and which
 * planes. Above the flight form on a phone, where the page's own answer on
 * price is drawn after the form or sits screens down. Only where the airline
 * names a programme and both pages are served.
 *
 * It has to stay one row at 360 px: a second row costs the form 20 px of the
 * first screen. A long programme name takes a shorter `fleetLabel`.
 */
export function freeAndFleetNote(site: SiteConfig, fleetLabel = "Whole fleet"): ReactNode {
  const programme = siteAirline(site).freeForMembersOf;
  if (!programme || !site.features.freePage || !site.features.fleetPage) return null;
  return (
    <>
      <a id="home-free-link" href="/is-starlink-free" className={NOTE_LINK}>
        Free for {programme} members
      </a>
      {/* The dot holds to the first link, so a wrapped line never starts with it. */}
      <span className="text-subtle" aria-hidden="true">
        {"\u00a0·"}
      </span>{" "}
      <a id="home-fleet-link" href="/fleet" className={`${NOTE_LINK} whitespace-nowrap`}>
        {`${fleetLabel} →`}
      </a>
    </>
  );
}
