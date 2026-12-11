/**
 * Links from one of our sites to another (the hub to United or Alaska, an
 * airline site to the hub) send our origin and nothing more. Every page keeps
 * `Referrer-Policy: no-referrer`, so without this a person who follows such a
 * link arrives as a cross-site visit that names nobody: Plausible books it as
 * direct, and `visit_source` reads it as `other`. With it, the sister site
 * sees `https://airlinestarlinktracker.com/` and no path, query or anything
 * else about the page the person was on. Links to anyone else's site are left
 * alone and still send nothing.
 *
 * Import-free so the browser bundle can use it without the registry.
 */

/** Every host one of our sites answers on, as `SITES[*].hosts` in registry.ts
 * lists them; tests/sister-links.test.ts holds the two equal. */
export const OWN_SITE_HOSTS: readonly string[] = [
  "unitedstarlinktracker.com",
  "www.unitedstarlinktracker.com",
  "airlinestarlinktracker.com",
  "www.airlinestarlinktracker.com",
  "hawaiianstarlinktracker.com",
  "www.hawaiianstarlinktracker.com",
  "alaskastarlinktracker.com",
  "www.alaskastarlinktracker.com",
  "qatarstarlinktracker.com",
  "www.qatarstarlinktracker.com",
];

const OWN_HOST_SET: ReadonlySet<string> = new Set(OWN_SITE_HOSTS);

/** The origin alone, on every link it is set on, and nothing at all should a
 * link ever lead from https to http. */
export const SISTER_LINK_POLICY = "strict-origin";

const siteOf = (host: string) =>
  host
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^www\./, "");

/**
 * True when `href` is an absolute http(s) address on one of our sites other
 * than the one at `here` (a host; www and the apex are one site). A relative
 * href, another company's site and an unparseable href are all false.
 */
export function isSisterLink(href: string, here: string): boolean {
  if (!/^https?:\/\//i.test(href)) return false;
  let host: string;
  try {
    host = new URL(href).hostname.toLowerCase();
  } catch {
    return false;
  }
  return OWN_HOST_SET.has(host) && siteOf(host) !== siteOf(here);
}

const pageHost = () => (typeof location === "undefined" ? "" : location.host);

/** For a link written as a string in the browser: the attribute, with its
 * leading space, or nothing. `here` is the page's own host; with none (the
 * same code run on the server), nothing, and markSisterLinks marks the page. */
export function sisterLinkAttr(href: string, here: string = pageHost()): string {
  return here && isSisterLink(href, here) ? ` referrerpolicy="${SISTER_LINK_POLICY}"` : "";
}

/**
 * Server markup: every `<a>` whose href is a sister link, and that sets no
 * referrer policy of its own, gains SISTER_LINK_POLICY as its last attribute,
 * so the attributes before it keep their order. React writes each
 * attribute value double-quoted with `>` escaped, so a tag ends at its first
 * `>`; an href inside JSON or a script string is escaped and never matches.
 */
export function markSisterLinks(markup: string, here: string): string {
  return markup.replace(/<a\s[^>]*>/g, (tag) => {
    if (/\sreferrerpolicy=/i.test(tag)) return tag;
    const href = tag.match(/\shref="([^"]*)"/)?.[1];
    if (!href || !isSisterLink(href.replace(/&amp;/g, "&"), here)) return tag;
    return `${tag.slice(0, -1)} referrerpolicy="${SISTER_LINK_POLICY}">`;
  });
}
