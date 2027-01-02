/**
 * Who verify-citations says it is, per host.
 *
 * A desktop browser's agent elsewhere, because the check is "would a reader
 * see this claim on this page". The sites of the airlines our own readers ask
 * (United, Qatar, Alaska with Hawaiian) get the tracker's name instead: the
 * owner chose that everything this repo sends them says what it is
 * (src/utils/tracker-agent.ts). A page there that refuses the name reads as a
 * citation we could not check, and that site is not asked again the same day.
 */

import { trackerUserAgent } from "../../src/utils/tracker-agent";

export const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const NAMED_CITATION_USER_AGENT = trackerUserAgent("citation-check");

const onDomain = (host: string, domain: string) => {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === domain || h.endsWith(`.${domain}`);
};

/** united.com and every subdomain, and United's newsroom (hosted under mediaroom.com). */
export function isUnitedHost(host: string): boolean {
  return onDomain(host, "united.com") || onDomain(host, "united.mediaroom.com");
}

/** The hosts that get the tracker's name: United's, Qatar's, and Alaska's with Hawaiian's. */
export function isNamedHost(host: string): boolean {
  return (
    isUnitedHost(host) ||
    onDomain(host, "qatarairways.com") ||
    onDomain(host, "alaskaair.com") ||
    onDomain(host, "hawaiianairlines.com")
  );
}

export function citationUserAgent(url: string): string {
  return isNamedHost(new URL(url).hostname) ? NAMED_CITATION_USER_AGENT : DESKTOP_USER_AGENT;
}
