/**
 * Alaska's whole-fleet Starlink finish date in Alaska's own words, as its
 * first-quarter results of April 20, 2026 print them ("First airline to
 * install Starlink high-speed Wi-Fi on full Regional fleet, with the first
 * equipped Mainline aircraft now in service and fleetwide completion expected
 * by the end of 2027").
 *
 * The one place they are typed. The /install-rate target, the timeline and
 * airline-page fact, the hub summary, both FAQ answers (Alaska's and
 * Hawaiian's merger question) and the pace sentence read them from here, so
 * no page can name a second finish date for Alaska. They replace the
 * announcement of August 20, 2025, "connected by 2027", which named only the
 * year; the June 25, 2026 release says "in 2027", which this agrees with.
 */
export const ALASKA_FLEET_TARGET = {
  statedOn: "2026-04-20",
  words: "fleetwide completion expected by the end of 2027",
  deadline: "2027-12-31",
  title: "Alaska Air Group Q1 2026 results (PR Newswire)",
  url: "https://www.prnewswire.com/news-releases/alaska-air-group-reports-first-quarter-2026-results-302747859.html",
} as const;
