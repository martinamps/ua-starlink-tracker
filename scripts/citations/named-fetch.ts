/**
 * How verify-citations reads a site that it names itself to (agent.ts): its
 * robots.txt first, and once the site refuses, nothing more that day.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchRobotsTxt } from "../../src/database/reader-hold";
import { SiteRefusedError, robotsAllow } from "../../src/utils/site-refusal";
import { citationUserAgent } from "./agent";

/**
 * `fetchPage` makes the request and throws SiteRefusedError on a refusal. The
 * day's refusal is kept in `dir`, whatever --no-cache says, so a second run
 * the same day doesn't ask that site again.
 */
export function namedFetcher<T>(
  dir: string,
  fetchPage: (url: string) => Promise<T>
): (url: string) => Promise<T> {
  const robotsByOrigin = new Map<string, string | null>();
  return async (url) => {
    const { hostname, origin, pathname, search } = new URL(url);
    const agent = citationUserAgent(url);
    const day = new Date().toISOString().slice(0, 10);
    const refused = join(dir, `refused-${hostname}-${day}.txt`);
    if (existsSync(refused)) {
      throw new SiteRefusedError(
        "forbidden",
        `not asked again today: ${readFileSync(refused, "utf8")}`
      );
    }
    try {
      let robots = robotsByOrigin.get(origin);
      if (robots === undefined) {
        robots = await fetchRobotsTxt(origin, agent);
        robotsByOrigin.set(origin, robots);
      }
      if (robots !== null && !robotsAllow(robots, agent, `${pathname}${search}`)) {
        throw new SiteRefusedError("robots", `robots.txt bars ${pathname}`);
      }
      return await fetchPage(url);
    } catch (err) {
      // robots.txt bars one page; any other refusal is the whole site's.
      if (err instanceof SiteRefusedError && err.reason !== "robots") {
        mkdirSync(dir, { recursive: true });
        writeFileSync(refused, err.message);
      }
      throw err;
    }
  };
}
