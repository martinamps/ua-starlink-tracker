import { type SiteConfig, siteAirline } from "../airlines/registry";
import { formatFactDate } from "../airlines/rollout-facts";
import { FlightSearchForm } from "./flight-search-form";
import type { Link } from "./layout";
import { PageHeader, PageShell, Section, StatInline } from "./layout";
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
}

const ACCESS: Record<string, FreeAccess> = {
  UA: {
    answer:
      "Yes. United Starlink Wi-Fi is free for MileagePlus members, and joining MileagePlus is free.",
    program: "MileagePlus",
    // The ad step is not in United's own instructions, so it is said as what
    // a named review saw on its date, never as a standing fact of ours.
    access: `On board, connect to the Wi-Fi network and sign in with your MileagePlus number, or join on the spot. You don't need to buy anything or have status. A TechRadar review dated ${formatFactDate("2026-03-25")} reports two short ads before the connection starts.`,
    limits: "Voice and video calls aren't allowed on United flights.",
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
  /** Earliest date a past flight's aircraft can be looked up from our stored
   * rows; absent where the host doesn't answer past flights or holds none. */
  flownSince?: string | null;
  pageLinks?: Link[];
  currentPath?: string;
}

export default function IsStarlinkFreePage({
  site,
  starlinkCount,
  totalCount,
  flownSince,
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
      </Section>

      {/* Speed claims stay qualitative: nothing here is cited to a measured
          figure, and published speed tests vary too much by flight to quote. */}
      <Section title="What you get">
        <p className="text-sm leading-relaxed text-secondary">
          Fast enough to stream, with coverage over oceans.{copy.limits && ` ${copy.limits}`}
        </p>
      </Section>

      <Section title="Only some planes have it">
        <div className="space-y-3 text-sm leading-relaxed text-secondary">
          <p>
            <StatInline n={starlinkCount} /> of <StatInline n={totalCount} /> {cfg.name} aircraft
            have Starlink today. Most of the rest have an older system, usually slower and often
            paid, and a few have no Wi-Fi.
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
              {`Enter the ${short} number on your booking, also for a ${short} Express flight. Our aircraft records go back to ${longDate(flownSince)}. We follow aircraft, not the connection, so we can't tell you whether the service was down on a plane that has it.`}
            </p>
          </div>
        </Section>
      )}
    </PageShell>
  );
}
