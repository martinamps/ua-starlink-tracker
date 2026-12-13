/**
 * Alaska's whole-fleet Starlink finish date in Alaska's own words, as its
 * announcement of August 20, 2025 prints them ("Alaska is set to bring fast,
 * responsive and reliable Wi-Fi to its fleet starting in 2026, with all
 * aircraft – regional, narrowbody and widebody – connected by 2027").
 *
 * The one place they are typed. The /install-rate target, the timeline and
 * airline-page fact, the hub summary, both FAQ answers (Alaska's and
 * Hawaiian's merger question) and the pace sentence read them from here, so
 * no page can name a second finish date for Alaska. "By 2027" says no more
 * than the year: `deadline` is our reading of it (the year's last day), for
 * arithmetic, and is never said as Alaska's.
 */
export const ALASKA_FLEET_TARGET = {
  statedOn: "2025-08-20",
  words: "all aircraft – regional, narrowbody and widebody – connected by 2027",
  deadline: "2027-12-31",
  url: "https://news.alaskaair.com/guest-experience/alaska-airlines-to-launch-new-era-of-inflight-connectivity/",
} as const;
