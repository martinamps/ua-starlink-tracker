/**
 * Who verify-citations says it is, per host.
 *
 * A desktop browser's agent elsewhere, because the check is "would a reader
 * see this claim on this page". United's own hosts get the tracker's name
 * instead: the owner chose that everything this repo sends to United says
 * what it is (the same choice as the United check's own name, in
 * src/scripts/united-starlink-checker.ts). A United page that refuses the
 * name reads as a dead citation, which is the honest result.
 */

export const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const NAMED_CITATION_USER_AGENT =
  "ua-starlink-tracker-citation-check (+https://unitedstarlinktracker.com/methodology; https://github.com/martinamps/ua-starlink-tracker)";

/** united.com and every subdomain, and United's newsroom (hosted under mediaroom.com). */
export function isUnitedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return h === "united.com" || h.endsWith(".united.com") || h === "united.mediaroom.com";
}

export function citationUserAgent(url: string): string {
  return isUnitedHost(new URL(url).hostname) ? NAMED_CITATION_USER_AGENT : DESKTOP_USER_AGENT;
}
