import { type SiteConfig, siteAirline } from "../airlines/registry";
import { fmt, longDate } from "./ui/format";

/** The homepage headline's own numbers and stamp, so a quote taken from any
 * page matches the sentence /methodology#cite calls canonical. */
export interface CiteStat {
  starlink: number;
  total: number;
  lastUpdated?: string;
  /** What `total` counts, when not just this airline's own aircraft. */
  noun?: string;
  /** Whose figure it is when not this site's ("Alaska's own count");
   * `lastUpdated` is then that figure's own date. */
  credit?: string;
  /** The figure's two parts, where it adds a by-type partner's aircraft to
   * the airline's own (programmePartsText). */
  parts?: string | null;
  /** A page stating a passed target's day: that day's stored count against
   * the airline's figure (citedStanding), cited in place of today's count. */
  standing?: string | null;
}

/** One visible "Cite this" line for pages the press quotes numbers from.
 * Airline sites with a methodology page only: that is where the link lands,
 * and the hub has no single-fleet number to cite. */
export function CiteThis({ site, cite }: { site: SiteConfig; cite?: CiteStat | null }) {
  if (!cite || site.scope === "ALL" || !site.features.methodologyPage || cite.total === 0) {
    return null;
  }
  const date = longDate(cite.lastUpdated);
  if (!date) return null;
  const cfg = siteAirline(site);
  return (
    <p
      id="cite-this"
      className="relative text-xs text-muted text-center font-mono max-w-3xl mx-auto mb-6 wrap-anywhere"
    >
      <a href="/methodology#cite" className="text-accent hover:underline">
        Cite this
      </a>
      {cite.standing ? (
        `: ${cite.standing}, ${site.canonicalHost}`
      ) : (
        <>
          : {fmt(cite.starlink)} of {fmt(cite.total)} {cite.noun ?? `${cfg.name} aircraft`} (
          {cite.credit ? `${cite.credit}, ` : ""}as of {date}){cite.parts ? `: ${cite.parts}` : ""},{" "}
          {site.canonicalHost}
        </>
      )}
    </p>
  );
}
