import { AIRLINES, type SiteConfig, siteForAirline } from "../airlines/registry";

/**
 * /fleet/{tail} where this host has a page for the plane, else null and the
 * tail stays text. `airline` is the row's own airline when a list mixes
 * several: a tail page is the site airline's, never a partner's.
 */
export function tailHref(site: SiteConfig, tail: string, airline?: string): string | null {
  if (!site.features.tailPages) return null;
  if (airline !== undefined && airline !== site.scope) return null;
  return `/fleet/${tail}`;
}

/**
 * tailHref, and for an operating partner's plane, which has no page here (a
 * Hawaiian A330 on Alaska's AS800-999), its row on this host's /fleet, which
 * lists the partner's planes. A guessed /fleet/{tail} would be a 404.
 */
export function tailOrRowHref(site: SiteConfig, tail: string, airline: string): string | null {
  const own = tailHref(site, tail, airline);
  if (own || site.scope === "ALL" || !site.features.fleetPage) return own;
  const partner = AIRLINES[site.scope]?.operatingPartners?.some((p) => p === airline);
  return partner ? `/fleet#t-${tail}` : own;
}

/**
 * tailHref, and on the hub, which has no tail pages of its own, the plane's
 * page on its airline's live site: the hub's find box already sends a typed
 * tail there, so a row in its list should not open FlightAware instead.
 */
export function tailAnswerHref(site: SiteConfig, tail: string, airline?: string): string | null {
  const here = tailHref(site, tail, airline);
  if (here || site.scope !== "ALL" || !airline) return here;
  const own = siteForAirline(airline, true);
  return own?.features.tailPages ? `https://${own.canonicalHost}/fleet/${tail}` : null;
}
