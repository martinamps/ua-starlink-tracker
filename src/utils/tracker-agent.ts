/**
 * The name our readers of the airlines' own sites give: what the tracker is,
 * where its method is explained and where its code is. The owner chose that
 * those readers say who they are, knowing a site may refuse a named robot. A
 * refusal is honoured (src/database/reader-hold.ts), never got round with
 * another name.
 */

const ABOUT =
  "+https://unitedstarlinktracker.com/methodology; https://github.com/martinamps/ua-starlink-tracker";

/** What every one of those names begins with, as a robots.txt group may address it. */
export const TRACKER_AGENT_FAMILY = "ua-starlink-tracker";

/** One reader's user agent: "united-check" → "ua-starlink-tracker-united-check (+…)". */
export function trackerUserAgent(reader: string): string {
  return `${TRACKER_AGENT_FAMILY}-${reader} (${ABOUT})`;
}

/** alaskaair.com's flight status and Alaska's newsroom. */
export const ALASKA_READER_USER_AGENT = trackerUserAgent("alaska-check");
/** Qatar Airways' flight status. */
export const QATAR_READER_USER_AGENT = trackerUserAgent("qatar-check");
