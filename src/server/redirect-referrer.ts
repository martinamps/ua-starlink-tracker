/**
 * Which base headers a response leaves with, for the one place that fills them
 * (finalizeResponse in app.ts).
 *
 * Our pages send `Referrer-Policy: no-referrer`. On a redirect that header is
 * not about any page of ours: the browser applies it to the request it makes
 * next. Filled on every 301 and 302, it stripped the Referer a search engine,
 * forum or assistant had sent to a www address, an old spelling or the hub's
 * hand-off to an airline's site, so the arrival on the final page read as a
 * cross-site visit from nowhere: `visit_source:other` here, Direct in
 * Plausible.
 *
 * A redirect whose Location is one of our own hosts (the registry's, this
 * request's own origin included) therefore carries no policy at all. The
 * browser keeps the referrer policy it started the navigation with, so what
 * reaches the final page is what the visitor's browser already sent us on the
 * first hop, never more. A redirect anywhere else, and every response that is
 * not a redirect, keeps no-referrer.
 */

import { SITES } from "../airlines/registry";
import { BASE_RESPONSE_HEADERS } from "../utils/constants";

const OWN_HOSTS: ReadonlySet<string> = new Set(
  Object.values(SITES).flatMap((site) => site.hosts.map((host) => host.toLowerCase()))
);

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

const REFERRER_POLICY = "Referrer-Policy";

/** The base headers less the referrer policy, for a redirect that stays with us. */
const OWN_REDIRECT_HEADERS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(BASE_RESPONSE_HEADERS).filter(([name]) => name !== REFERRER_POLICY)
);

/** Whether `res` redirects to this request's own origin or to an https host in the registry. */
export function redirectsToOwnHost(res: Response, requestUrl: URL): boolean {
  if (!REDIRECT_STATUSES.has(res.status)) return false;
  const location = res.headers.get("location");
  if (!location) return false;
  let target: URL;
  try {
    target = new URL(location, requestUrl);
  } catch {
    return false;
  }
  if (target.origin === requestUrl.origin) return true;
  return target.protocol === "https:" && target.port === "" && OWN_HOSTS.has(target.hostname);
}

/** The base headers finalizeResponse fills where the handler set none. A
 * request that could not be read as a URL gets the full set. */
export function baseHeadersFor(
  res: Response,
  requestUrl: URL | null
): Readonly<Record<string, string>> {
  return requestUrl && redirectsToOwnHost(res, requestUrl)
    ? OWN_REDIRECT_HEADERS
    : BASE_RESPONSE_HEADERS;
}
