import { normalizeAircraftType } from "../airlines/aircraft-families";
import { NO_LATER_WORD, passedGoalSuffix } from "../airlines/fact-goal";
import { type SiteConfig, siteAirline } from "../airlines/registry";
import { factStamp, factsBySlug, formatFactDate } from "../airlines/rollout-facts";
import type { Aircraft } from "../types";
import { type SeatbackLiveTv, seatbackLiveTv } from "../utils/aircraft-specs";
import { deadlinePassed } from "../utils/deadline";
import { Faq } from "./faq";
import { FlightSearchForm } from "./flight-search-form";
import type { Link } from "./layout";
import { DataTable, PageHeader, PageShell, Section, StatInline, Td, Th } from "./layout";
import { fmt, pct } from "./ui/format";
import { TONE_TEXT, type Tone } from "./ui/tone";

interface LiveTvTypeRow {
  label: string;
  starlink: number;
  tier: Exclude<SeatbackLiveTv, "no">;
}

interface LiveTvPageProps {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
  mainlineStarlink: number;
  mainlineTotal: number;
  byType: LiveTvTypeRow[];
}

const DISH_RELEASE =
  "https://www.globenewswire.com/news-release/2026/09/17/3364268/0/en/dish-teams-up-with-united-airlines-to-provide-live-football-at-35-000-feet.html";
const UNITED_RELEASE =
  "https://www.prnewswire.com/news-releases/united-teams-up-with-dish-to-broadcast-professional-and-college-football-games-live-on-starlink-enabled-seatback-screens-302882330.html";
const UNITED_TBS_RELEASE =
  "https://www.prnewswire.com/news-releases/united-and-dish-add-playoff-baseball-to-the-live-streaming-lineup-on-airplanes-with-starlink-equipped-seatback-screens-302903749.html";
const DARK_SCREENS_REPORT =
  "https://liveandletsfly.com/united-airlines-seatback-screens-dark-starlink/";

/** The live-TV fleet target, as cited on /airlines/united — never a figure
 * typed into this page, which drifted from the rollout facts once already. */
export const LIVE_TV_TARGET_FACT =
  factsBySlug("united")?.facts.find(
    (f) => f.source.url === UNITED_RELEASE && !f.superseded && /\blive\b/i.test(f.fact)
  ) ?? null;

/** The day United said it: a plan printed with no date beside it reads as
 * said today. */
const LIVE_TV_TARGET_STAMP = LIVE_TV_TARGET_FACT ? factStamp(LIVE_TV_TARGET_FACT) : null;

/** DISH and United named the end of live football as "Super Bowl LXI in
 * February 2027", and neither release gives its day. The NFL's own event page
 * (nfl.com/news/super-bowl-lxi-event-info-overview, read December 8, 2026)
 * gives it: Sunday, February 14, 2027, at SoFi Stadium in Inglewood. Kickoff
 * is that evening, Pacific time, so the game ends early on February 15 by
 * UTC, the clock goals read; the day after the game's own is the last one. */
export const LIVE_TV_SEASON_BY = "2027-02-15";

/** What DISH and United said of live TV, dated and in the past tense, so it
 * never calls February 2027 ahead once the game is over; from February 16,
 * 2027 it says we hold nothing later. */
export function liveTvSaid(nowMs: number = Date.now()): string {
  const said =
    "DISH and United said on September 17, 2026 that DISH would stream live TV, including football, to seatback screens on Starlink aircraft on domestic flights through Super Bowl LXI in February 2027.";
  return deadlinePassed(LIVE_TV_SEASON_BY, nowMs) ? `${said} ${NO_LATER_WORD}` : said;
}

const TIER_LABEL: Record<LiveTvTypeRow["tier"], string> = {
  likely: "Likely",
  possible: "Possible",
};
const TIER_TONE: Record<LiveTvTypeRow["tier"], Tone> = {
  likely: "success",
  possible: "warn",
};

const FAMILY_LABEL: Record<string, string> = {
  A319: "Airbus A319",
  A320: "Airbus A320",
  A321: "Airbus A321neo / A321XLR",
  "B737-700": "Boeing 737-700",
  "B737-800": "Boeing 737-800",
  "B737-900": "Boeing 737-900 / 900ER",
  "B737-MAX8": "Boeing 737 MAX 8",
  "B737-MAX9": "Boeing 737 MAX 9",
  "B737-MAX10": "Boeing 737 MAX 10",
  B757: "Boeing 757",
  B767: "Boeing 767",
  B777: "Boeing 777",
  B787: "Boeing 787",
};

/** Mainline Starlink tails grouped by type family — the page's "likely
 * eligible" table. Express tails are left out: they have no seatbacks. */
export function liveTvTypeRows(planes: Aircraft[]): LiveTvTypeRow[] {
  const rows = new Map<string, LiveTvTypeRow>();
  for (const p of planes) {
    if (p.fleet !== "mainline") continue;
    const tier = seatbackLiveTv(p.fleet, p.Aircraft);
    if (tier === "no") continue;
    const family = normalizeAircraftType(p.Aircraft);
    const label = FAMILY_LABEL[family] ?? "Other mainline";
    const row = rows.get(label) ?? { label, starlink: 0, tier };
    row.starlink++;
    rows.set(label, row);
  }
  return [...rows.values()].sort(
    (a, b) => b.starlink - a.starlink || a.label.localeCompare(b.label)
  );
}

/** Visible Q&A and the FAQPage JSON-LD are built from this one list, so the
 * markup can never describe answers the page does not show. */
export function liveTvFaq(nowMs: number = Date.now()): Array<{ q: string; a: string }> {
  const said =
    "DISH and United said on September 17, 2026 that DISH would stream live TV to seatback screens on Starlink aircraft on domestic flights through Super Bowl LXI in February 2027. United said on October 9, 2026 that the service runs on about 900 flights a day, with ABC, CBS, NBC, FOX, FS1, ESPN, ESPN2, NFL Network, TNF on Prime Video and, newly added, TBS.";
  return [
    {
      q: "Can I watch live football on my United flight?",
      // Past Super Bowl LXI the plain "Yes" would claim a season nobody has
      // told us of, so the answer is what was said, and that its date has passed.
      a: deadlinePassed(LIVE_TV_SEASON_BY, nowMs)
        ? `${said} ${NO_LATER_WORD}`
        : `Yes, if the aircraft is a United mainline jet with Starlink and a seatback screen. ${said}`,
    },
    {
      q: "Does United Express have live TV?",
      a: "No. United Express regional jets (E175, CRJ-550) have Starlink Wi-Fi but no seatback screens. You can still stream on your own device.",
    },
    {
      q: "How do I know if my flight has live TV?",
      a: "Check your flight number and date. For a mainline jet with Starlink, the answer says likely or possible, by aircraft type. United announced it for domestic flights, and a small number of 737-900s with Starlink have screens that no longer work, Live and Let's Fly reported on November 5, 2026. Aircraft are assigned about two days before departure.",
    },
    {
      q: "Is the Starlink Wi-Fi free?",
      a: "Yes. United says Starlink is free for MileagePlus members in every class of service, and MileagePlus is free to join.",
    },
  ];
}

export default function LiveTvPage({
  site,
  pageLinks,
  currentPath,
  mainlineStarlink,
  mainlineTotal,
  byType,
}: LiveTvPageProps) {
  const cfg = siteAirline(site);
  const faq = liveTvFaq();
  const share = mainlineTotal > 0 ? pct(mainlineStarlink, mainlineTotal) : null;
  const likely = byType.filter((r) => r.tier === "likely").reduce((n, r) => n + r.starlink, 0);
  const possible = byType.filter((r) => r.tier === "possible").reduce((n, r) => n + r.starlink, 0);

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title={`Which ${cfg.shortName} planes have live TV?`}
        dek={`You need a ${cfg.shortName} mainline jet with Starlink and a seatback screen, on a domestic flight. United Express jets have Starlink but no seatback screens, so stream on your own device.`}
      />

      <Section title="What's on">
        <div className="space-y-3 text-sm leading-relaxed text-secondary">
          <p>{liveTvSaid()}</p>
          <p className="text-muted">
            Sources:{" "}
            <a
              href={DISH_RELEASE}
              className="text-accent hover:underline"
              rel="noopener noreferrer"
              target="_blank"
            >
              DISH and United release, GlobeNewswire, Sep 17, 2026
            </a>{" "}
            ·{" "}
            <a
              href={UNITED_RELEASE}
              className="text-accent hover:underline"
              rel="noopener noreferrer"
              target="_blank"
            >
              United release, PR Newswire
            </a>{" "}
            ·{" "}
            <a
              href={UNITED_TBS_RELEASE}
              className="text-accent hover:underline"
              rel="noopener noreferrer"
              target="_blank"
            >
              United release, PR Newswire, Oct 9, 2026
            </a>
          </p>
        </div>
      </Section>

      <Section
        title="Starlink mainline aircraft by type"
        dek="We track Starlink per aircraft, not seatback screens, so these are likely or possible, never certain."
      >
        <p className="text-sm leading-relaxed text-secondary">
          <StatInline n={mainlineStarlink} /> {cfg.shortName} mainline aircraft have Starlink
          {share !== null && (
            <>
              {" "}
              (<StatInline>{share}</StatInline> of {fmt(mainlineTotal)})
            </>
          )}
          . <StatInline n={likely} /> are types with seatback screens. <StatInline n={possible} />{" "}
          are types where some cabins have no working screen.{" "}
          <a
            href={DARK_SCREENS_REPORT}
            className="text-accent hover:underline"
            rel="noopener noreferrer"
            target="_blank"
          >
            Live and Let's Fly
          </a>{" "}
          reported on November 5, 2026 that installing Starlink had left a small number of Boeing
          737-900s with dark seatback screens.
        </p>
        {byType.length > 0 && (
          <DataTable className="mt-4">
            <thead>
              <tr>
                <Th>Aircraft type</Th>
                <Th numeric>With Starlink</Th>
                <Th numeric>Live TV</Th>
              </tr>
            </thead>
            <tbody>
              {byType.map((row) => (
                <tr key={row.label}>
                  <Td className="text-secondary">{row.label}</Td>
                  <Td numeric label="With Starlink" className="pr-3 text-secondary">
                    {fmt(row.starlink)}
                  </Td>
                  <Td numeric label="Live TV" className={TONE_TEXT[TIER_TONE[row.tier]]}>
                    {TIER_LABEL[row.tier]}
                  </Td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        )}
        {(LIVE_TV_TARGET_FACT || site.features.fleetPage) && (
          <p className="mt-4 text-sm leading-relaxed text-muted">
            {LIVE_TV_TARGET_FACT && LIVE_TV_TARGET_STAMP && (
              <>
                United's own figures, {LIVE_TV_TARGET_STAMP.label}{" "}
                {formatFactDate(LIVE_TV_TARGET_STAMP.date)}: {LIVE_TV_TARGET_FACT.fact}{" "}
                <a
                  href={LIVE_TV_TARGET_FACT.source.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-accent hover:underline"
                >
                  Source
                </a>
                .{passedGoalSuffix(LIVE_TV_TARGET_FACT)}
              </>
            )}
            {site.features.fleetPage && (
              <>
                {" "}
                Every aircraft is on the{" "}
                <a href="/fleet" className="text-accent hover:underline">
                  fleet page
                </a>
                .
              </>
            )}
          </p>
        )}
      </Section>

      {site.features.checkFlightPage && (
        <Section title="Check your flight">
          <FlightSearchForm site={site} id="live-tv-flight-search" prefillDate />
        </Section>
      )}

      <Faq items={faq} />
      {site.features.freePage && (
        <p className="relative mx-auto -mt-4 mb-8 w-full max-w-3xl text-sm text-secondary">
          More on the Wi-Fi itself:{" "}
          <a href="/is-starlink-free" className="text-accent hover:underline">
            is {cfg.shortName} Starlink free?
          </a>
        </p>
      )}
    </PageShell>
  );
}
