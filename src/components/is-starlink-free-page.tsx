import type React from "react";
import type { FreeTermsSource } from "../airlines/free-terms";
import { type SiteConfig, siteAirline } from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { type SpeedFigure, speedMethodHref } from "../server/speed-check";
import { FlightSearchForm } from "./flight-search-form";
import { SourceLine } from "./free-terms-page";
import type { Link } from "./layout";
import { PageHeader, PageShell, Section, StatInline } from "./layout";
import { PublishedSpeedsNote } from "./published-speeds";
import { SpeedFigureLine } from "./speed-figure";
import { longDate } from "./ui/format";

/** The airline-specific access story. Kept per-airline (like methodology's
 * SOURCES) because "free" has different fine print per carrier — the handler
 * 404s airlines without an entry rather than guessing. */
interface FreeAccess {
  /** One-sentence direct answer, honest fine print included. */
  answer: string;
  /** The free programme the answer depends on, for titles. */
  program: string;
  /** How you connect on board. */
  access: string;
  /** What the airline doesn't allow on board, from its own published rules. */
  limits?: string;
  /** The airline's own statements the answer and the access steps restate.
   * Where set, every sentence of the copy is one of them, and the page shows
   * each receipt under the section it backs. */
  sources?: readonly FreeTermsSource[];
  /** The airline's own words on what the service does, in place of the
   * page's general line. */
  gets?: Cited;
  /** A second airline whose flights this site answers: its own section. */
  partner?: { title: string; keywords: string; paragraphs: readonly Cited[] };
}

interface Cited {
  text: string;
  sources: readonly FreeTermsSource[];
}

/** Alaska's newsroom announcement of the Atmos Rewards terms, which covers
 * Alaska and Hawaiian alike and answers the access questions in its own FAQ. */
const ALASKA_ATMOS_RELEASE: FreeTermsSource = {
  label:
    "Alaska Airlines newsroom: Atmos Rewards members now unlock free inflight Wi-Fi on Alaska Airlines and Hawaiian Airlines",
  url: "https://news.alaskaair.com/guest-experience/atmos-rewards-members-unlock-free-inflight-wi-fi-on-alaska-hawaiian-airlines-thanks-to-t-mobile/",
  by: "airline",
  stamp: "as of",
  date: "2026-06-25",
};

/** Alaska's tracker page: its prose carries no date of its own (only the
 * chart does), so it is stamped with the day we read it. */
const ALASKA_TRACKER_PAGE: FreeTermsSource = {
  label: "Alaska Airlines newsroom: Starlink installation tracker",
  url: "https://news.alaskaair.com/alaska-airlines-wifi-connectivity/",
  by: "airline",
  stamp: "checked",
  date: "2026-11-30",
};

const HAWAIIAN_AIRBUS_RELEASE: FreeTermsSource = {
  label:
    "Hawaiian Airlines release: Hawaiian Airlines now offering fast and free Starlink Wi-Fi across entire Airbus fleet",
  url: "https://news.alaskaair.com/releases/hawaiian-airlines-now-offering-fast-and-free-starlink-wi-fi-across-entire-airbus-fleet/",
  by: "airline",
  stamp: "as of",
  date: "2024-09-24",
};

const ACCESS: Record<string, FreeAccess> = {
  UA: {
    answer:
      "Yes. United Starlink Wi-Fi is free for MileagePlus members, and joining MileagePlus is free.",
    program: "MileagePlus",
    // The ad step is not in United's own instructions, so it is said as what
    // a named review saw on its date, never as a standing fact of ours.
    access: `On board, connect to the Wi-Fi network and sign in with your MileagePlus number, or join on the spot. You don't need to buy anything or have status. Air Canada Aeroplan members get it free too, Prince of Travel reported on ${formatFactDate("2026-04-08")}: add your Aeroplan number to the United booking before you board, then sign in with your date of birth and confirmation code. A TechRadar review dated ${formatFactDate("2026-03-25")} reports two short ads before the connection starts.`,
    limits: "Voice and video calls aren't allowed on United flights.",
  },
  // Every sentence restates Alaska's or Hawaiian's own words, opened and read
  // on the dates the sources carry. No press figure, no outside list.
  AS: {
    answer:
      "Yes. Alaska's Starlink Wi-Fi is free for Atmos Rewards members, thanks to T-Mobile, and joining Atmos Rewards is free.",
    program: "Atmos Rewards",
    access:
      "On a Starlink plane, an onboard portal lets you sign in to Atmos Rewards, or join, in a few taps, and existing members connect automatically. Alaska said in June 2026 that this portal would be standard on all its Starlink flights by mid-July 2026. Travelers under 18 get the free Wi-Fi by entering their reservation details. Alaska's tracker page says members who are also T-Mobile customers will soon get an ad-free sign-on.",
    sources: [ALASKA_ATMOS_RELEASE, ALASKA_TRACKER_PAGE],
    gets: {
      text: "Alaska says Starlink works from gate to gate, for streaming live sports and shows, gaming and messaging, at speeds up to 500 Mbps.",
      sources: [ALASKA_ATMOS_RELEASE],
    },
    partner: {
      title: "Is it free on Hawaiian too?",
      keywords: "is hawaiian starlink free, hawaiian airlines free wifi",
      paragraphs: [
        {
          text: "Yes, on the same terms. Alaska's June 2026 announcement covers Starlink-equipped Alaska and Hawaiian aircraft alike: the Wi-Fi is free for Atmos Rewards members, and Alaska said that from mid-July 2026 you would need to be a member to get online.",
          sources: [ALASKA_ATMOS_RELEASE],
        },
        {
          text: "Hawaiian's aircraft flying to and from North America, and on its international routes, have Starlink. Its neighbor island flights on Boeing 717s have no Wi-Fi on board.",
          sources: [ALASKA_ATMOS_RELEASE],
        },
        {
          text: "Hawaiian said in September 2024 that it did not plan to put Starlink on its Boeing 717s, which fly the short hops between the islands.",
          sources: [HAWAIIAN_AIRBUS_RELEASE],
        },
      ],
    },
  },
};

export function freeAccess(code: string): FreeAccess | null {
  return ACCESS[code] ?? null;
}

/** The same sentence llms.txt hands agents, so the human-facing page and the
 * agent-facing contract can't disagree on the sign-in fine print. */
export function freeAccessAnswer(code: string): string | null {
  return ACCESS[code]?.answer ?? null;
}

interface IsStarlinkFreePageProps {
  site: SiteConfig;
  starlinkCount: number;
  totalCount: number;
  /** The last day the list or the count grew, once it has gone quiet
   * (getListQuietSince). */
  quietSince?: string | null;
  /** Earliest date a past flight's aircraft can be looked up from our stored
   * rows; absent where the host doesn't answer past flights or holds none. */
  flownSince?: string | null;
  /** The site's own sentence on which planes have it, in place of the
   * general count, where the airline's copy is all its own words. */
  planes?: React.ReactNode;
  /** Passengers' onboard speed checks across the airline, once past their gate. */
  speed?: SpeedFigure | null;
  pageLinks?: Link[];
  currentPath?: string;
}

export default function IsStarlinkFreePage({
  site,
  starlinkCount,
  totalCount,
  quietSince = null,
  flownSince,
  planes,
  speed = null,
  pageLinks,
  currentPath,
}: IsStarlinkFreePageProps) {
  const cfg = siteAirline(site);
  const copy = ACCESS[cfg.code];
  const short = cfg.shortName;

  // No FAQPage JSON-LD here on purpose. Its questions had no visible Q&A on the
  // page (Google requires markup to match rendered content), and its lead
  // question duplicated the homepage FAQ's verbatim — two competing FAQPage
  // entities for one question. The page's own answer copy is the answer; the
  // WebPage JSON-LD renderSubPage emits already describes it.
  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader title={`Is ${short} Starlink Wi-Fi free?`} dek={copy.answer} />

      <Section title="How to connect">
        <p className="text-sm leading-relaxed text-secondary">{copy.access}</p>
        {copy.sources && <SourceLine sources={copy.sources} />}
      </Section>

      {/* Our own passengers' checks are the figure, with their count and
          dates, once they give one (speed-check.ts). Until then others' published
          figures stand in, each credited, dated and linked as theirs. */}
      <Section title="What you get" id="speed">
        {copy.gets ? (
          <>
            <p className="text-sm leading-relaxed text-secondary">{copy.gets.text}</p>
            <SourceLine sources={copy.gets.sources} />
          </>
        ) : (
          <p className="text-sm leading-relaxed text-secondary">
            Fast enough to stream, with coverage over oceans.{copy.limits && ` ${copy.limits}`}
          </p>
        )}
        {speed ? (
          <SpeedFigureLine
            figure={speed}
            subject={`${short} Starlink planes`}
            methodHref={speedMethodHref(site)}
            className="mt-3"
          />
        ) : (
          <PublishedSpeedsNote code={cfg.code} className="mt-3" />
        )}
      </Section>

      {copy.partner && (
        <Section title={copy.partner.title}>
          <div className="space-y-4">
            {copy.partner.paragraphs.map((p) => (
              <div key={p.text}>
                <p className="text-sm leading-relaxed text-secondary">{p.text}</p>
                <SourceLine sources={p.sources} />
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section title="Only some planes have it">
        <div className="space-y-3 text-sm leading-relaxed text-secondary">
          {planes ?? (
            <p>
              <StatInline n={starlinkCount} /> of <StatInline n={totalCount} /> {cfg.name}
              {` aircraft ${quietSince ? `had Starlink on ${longDate(quietSince)}` : "have Starlink today"}. Most of the rest have an older system, usually slower and often paid, and a few have no Wi-Fi.`}
              {site.features.fleetPage && (
                <>
                  {" "}
                  The{" "}
                  <a href="/fleet" className="text-accent hover:underline">
                    fleet page
                  </a>{" "}
                  shows every aircraft.
                </>
              )}
            </p>
          )}
          {site.features.checkFlightPage && (
            <>
              <p>Check your flight:</p>
              <FlightSearchForm site={site} id="free-flight-search" prefillDate />
            </>
          )}
          {site.features.timelinePage && (
            <p>
              Rollout progress is on the{" "}
              <a href="/timeline" className="text-accent hover:underline">
                timeline
              </a>
              .
            </p>
          )}
          {site.features.liveTvPage && (
            <p>
              Live TV on the seatback screen needs more than Starlink.{" "}
              <a href="/live-tv" className="text-accent hover:underline">
                See which planes have it
              </a>
              .
            </p>
          )}
        </div>
      </Section>

      {/* The one thing we can add to "it didn't work": which plane it was.
          No troubleshooting of ours; the steps above are the page's own. */}
      {site.features.flownAnswer && site.features.checkFlightPage && flownSince && (
        <Section title="Starlink wasn't working on your flight?" id="not-working">
          <div className="space-y-3 text-sm leading-relaxed text-secondary">
            <p>
              Look up the flight you took. We show the aircraft we last saw assigned to it, whether
              that aircraft was a Starlink plane that day, and whether it was changed from the one
              first assigned. Not every {short} plane has Starlink, and aircraft are swapped,
              sometimes hours before departure.
            </p>
            <FlightSearchForm
              site={site}
              id="flown-flight-search"
              requireDate
              submitLabel="Look up"
              withScript={false}
            />
            <p className="text-muted">
              {`Enter the ${short} number on your booking${site.scope === "UA" ? `, also for a ${short} Express flight` : ""}. Our aircraft records go back to ${longDate(flownSince)}. We follow aircraft, not the connection, so we can't tell you whether the service was down on a plane that has it.`}
            </p>
          </div>
        </Section>
      )}
    </PageShell>
  );
}
