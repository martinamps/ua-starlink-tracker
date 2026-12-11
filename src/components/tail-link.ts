import { type SiteConfig, siteForAirline } from "../airlines/registry";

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
