import type React from "react";
import { SITES, type SiteConfig } from "../airlines/registry";
import { RECENT_MAX } from "../client/recent-checks";
import { isPassengerVerifyAudience } from "../server/passenger-detect";
import { ONBOARD_PORTAL_HOST } from "../server/passenger-report-fields";
import { watchFeedEnabled } from "../utils/ics";
import { CHROME_PAGE_URL, privacyLines } from "./chrome-page";
import type { Link } from "./layout";
import { LINK, PageHeader, PageShell, REPO_URL, Section } from "./layout";
import { fmt, longDate } from "./ui/format";

/** The day this page's words last changed. */
export const PRIVACY_PAGE_UPDATED = "2026-12-30";

/**
 * How long Datadog keeps what we send it, as read from its account on
 * 2026-12-24: the log index's setting, and the oldest request trace held. The
 * counts' period is the one its documentation gives for every metric.
 * None is set in this repository, so a change there has to be made here.
 */
export const DATADOG_LOG_DAYS = 15;
export const DATADOG_TRACE_DAYS = 30;
export const DATADOG_COUNT_MONTHS = 15;

export function privacyMetaDescription(): string {
  return "What this site collects when you read a page or check a flight, who gets it, how long it is kept, and what we don't do.";
}

interface Point {
  lead: string;
  body: React.ReactNode;
}

function Points({ points }: { points: readonly Point[] }) {
  return (
    <ul className="space-y-3 text-sm leading-relaxed text-secondary">
      {points.map((p) => (
        <li key={p.lead}>
          <span className="font-semibold text-primary">{p.lead}</span> {p.body}
        </li>
      ))}
    </ul>
  );
}

/**
 * /privacy, on every host. Each sentence is a claim about what the code does,
 * so a change to what is sent, stored or erased has to change its sentence
 * too; tests/privacy-page.test.ts holds the ones a test can reach. A section
 * is drawn only on a site that runs what it describes.
 */
export default function PrivacyPage({
  site,
  pageLinks,
  currentPath,
  notices = false,
}: {
  site: SiteConfig;
  pageLinks?: Link[];
  currentPath?: string;
  /** Flight-change notices are switched on for this site. */
  notices?: boolean;
}) {
  const onboard = isPassengerVerifyAudience(true, site.scope);
  const bookings = site.features.checkFlightPage || site.scope === "ALL";
  const extension = (
    <>
      <h3 className="text-sm font-semibold text-primary">The Chrome extension</h3>{" "}
      <ul className="mt-2 list-disc space-y-2 pl-5 text-sm leading-relaxed text-secondary">
        {privacyLines().map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>{" "}
      <p className="mt-2 text-sm leading-relaxed text-secondary">
        More on{" "}
        <a href={site.key === SITES.united.key ? "/chrome" : CHROME_PAGE_URL} className={LINK}>
          the extension's page
        </a>
        .
      </p>
    </>
  );

  const reading: Point[] = [
    {
      lead: "Visit counts.",
      body: "We count visits with Plausible, a statistics program that runs on our own server. Your browser tells it the page's address and the site that linked you here. Like any site you open, it also gets your internet address and your browser's name and version, and it counts visits by country and kind of device. The page's address can hold what you searched for: we take out most text that isn't a flight, a plane or a place, but some can get through. Some taps are counted too, with the page they were on.",
    },
    {
      lead: "Monitoring.",
      body: "Our server sends Datadog, a monitoring service, counts of its requests by kind, such as the type of page, the site that linked here, whether a person or a robot asked, and whether the visitor is in an airline's home country. Steps on a page are counted too, such as an answer shown, a form used or the page scrolled. Our server also sends the requests one by one: the time, the kind of visitor and the page asked for, which can name the flight, plane, date or airports you look up. We take out most other text in its address, but some can get through. A request from a Starlink connection is marked as one, and its flight or plane number is left out.",
    },
    {
      lead: "Your internet address.",
      body: "Our server uses it to limit how often one connection can ask or answer, to take one network's requests in turn so that others aren't held up, and to see whether you are on Starlink. It holds the address in memory only.",
    },
  ];

  const checking: Point[] = [
    {
      lead: "One flight.",
      body: `Our server gets the flight number, the date and any airports${site.scope === "ALL" ? " or aircraft type" : ""} you give. We may save what we find about that flight, but not who asked. If we need to look the flight up, our server asks Flightradar24, which learns the flight and nothing about you.`,
    },
    ...(site.features.routePlannerPage || site.scope === "ALL"
      ? [
          {
            lead: "A route.",
            body: "When you search between two airports, our server gets both and any date you give. We don't save who asked.",
          },
        ]
      : []),
    ...(bookings
      ? [
          {
            lead: "A whole booking.",
            body: (
              <>
                The text you paste into the{" "}
                <a href="/check-trip" className={LINK}>
                  booking checker
                </a>{" "}
                is read on your device and never sent. Only the flight numbers, dates and airports
                found in it are looked up, one flight at a time. Your browser keeps those flights
                with that tab, so they show again on Back, or if you reopen the tab after closing
                it. Plausible counts the check and how many flights it found, not which.
              </>
            ),
          },
        ]
      : []),
    ...(watchFeedEnabled(site)
      ? [
          {
            lead: "Your calendar.",
            body: "The calendar link holds the flight number and date, and the airports if the page is for one leg. We store nothing about who uses it. Your calendar app comes back to it for updates. If you choose Google Calendar, Google gets the link.",
          },
        ]
      : []),
    ...(notices
      ? [
          {
            lead: "Flight notices.",
            body: "If you ask for a notice when a flight changes, we store the address and keys your browser gives us for sending it, with the flight, its date, the departure airport and what we last told you, and delete all of it after departure. The notice reaches you through your browser maker's own service.",
          },
        ]
      : []),
    ...(site.features.flownReports
      ? [
          {
            lead: "“Did it have Starlink?”",
            body: "If you answer this after a flight, we keep the flight, its date and airports, the plane we named, what we had said, your answer and the hour. We store nothing about you, and these answers have no end date.",
          },
        ]
      : []),
  ];

  const starlink: Point[] = [
    {
      lead: "An automatic check.",
      body: `If your internet address is one Starlink has published, in the air or at home, each page makes your browser try to reach United's onboard Wi-Fi portal, ${ONBOARD_PORTAL_HOST}, and tell us whether it answered. United can then see your internet address, like any site your browser contacts. We store that result, the time and that you were on Starlink. To skip repeats, we also store a scrambled code for your network, not its address, and erase it within a day. No flight number is sent.`,
    },
    {
      lead: "The flight you tell us.",
      body: "If you send your flight in the box on the page, we store it with the time, that you were on Starlink, whether our schedule had the flight in the air, and the same kind of code. We erase the flight number within two days. The results themselves have no end date.",
    },
    {
      lead: "The speed check.",
      body: "It runs only when you tap. We keep the speeds, the hour, the airline, the plane, its type, what we had said of its Wi-Fi, that you were on Starlink, and whether you used a phone, a tablet or a computer, for up to a year. Datadog gets the speeds too, with the airline. A flight number you sent or typed in the box goes along, to find your plane. If we can't name the plane at once, we hold the flight number and the minute for at most two days, then erase them.",
    },
  ];

  const receivers: Point[] = [
    {
      lead: "Cloudflare",
      body: "carries every request between you and our server, so it sees your internet address and what you ask for.",
    },
    {
      lead: "Datadog",
      body: `gets the monitoring above. It keeps our logs for ${DATADOG_LOG_DAYS} days, the requests for ${DATADOG_TRACE_DAYS} days and the counts for ${DATADOG_COUNT_MONTHS} months. A log line can name a flight, its date and airports, a plane or an airline that somebody asked about, and the kind of visitor, but not who asked.`,
    },
  ];

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        title="Privacy"
        dek="You need no account here. We set no cookies and show no ads. This is what reaches us when you use the site, who else gets it, and how long it is kept."
      />

      <Section title="When you read a page">
        <Points points={reading} />
      </Section>

      <Section title="When you check a flight">
        <Points points={checking} />
      </Section>

      {onboard && (
        <Section title="When you're on Starlink">
          <Points points={starlink} />{" "}
          <p className="mt-4 text-sm leading-relaxed text-secondary">
            The{" "}
            <a href="/methodology#onboard-check" className={LINK}>
              methodology page
            </a>{" "}
            says more about these checks.
          </p>
        </Section>
      )}

      <Section title="The extension and AI assistants">
        {site.key === SITES.united.key ? (
          extension
        ) : (
          // The extension asks United's site and its page is there: a
          // deliberate mention of another of our sites, marked as the footer's.
          <div data-cross-site-links>{extension}</div>
        )}{" "}
        <h3 className="mt-5 text-sm font-semibold text-primary">
          AI assistants, through our MCP server
        </h3>{" "}
        <p className="mt-2 text-sm leading-relaxed text-secondary">
          When an assistant asks us something, we get its question, such as a flight number, a date
          or a route, but not the rest of your conversation. We also get the name of the program and
          the internet address it asks from. Plausible counts the request with that name and address
          and the tool that was used, but not the question. If it sends an airline name we don't
          know, or a tool name that isn't ours, our log keeps a short, cleaned copy of that name.
        </p>{" "}
        <p className="mt-3 text-sm leading-relaxed text-secondary">
          To look up a flight that the extension or an assistant asks about, our server may ask
          Flightradar24 too, which learns the flight and nothing about you.
        </p>
      </Section>

      <Section title="Who else is involved">
        <Points points={receivers} />{" "}
        <p className="mt-4 text-sm leading-relaxed text-secondary">
          Our code sets no end date for Plausible's counts, for the copy of the log on our own
          server, or for what Cloudflare keeps.
        </p>
      </Section>

      <Section title="What stays in your browser">
        <p className="text-sm leading-relaxed text-secondary">
          Some pages keep a note in your browser, such as the last {fmt(RECENT_MAX)} flights you
          checked{site.features.flownReports && ", the answers you gave after a flight"}
          {onboard && ", what the onboard check found, the flight you named on board"}
          {notices && ", the flights you asked for notices on"} or when you last came. The notes
          stay there, but a page may use one to ask our server about the same flight again. Clearing
          this site's data in your browser removes them.
        </p>{" "}
        {bookings && (
          <p className="mt-3 text-sm leading-relaxed text-secondary">
            The booking checker's flights are kept with their tab instead, so clearing this site's
            data may leave them there.
          </p>
        )}
      </Section>

      <Section title="What we don't do">
        <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed text-secondary">
          <li>We don't ask for your name, email or phone number.</li>
          <li>
            We load no ads and no trackers from other companies. Our pages tell your browser to run
            scripts only from this site and from our Plausible.
          </li>
          <li>We don't write your internet address to our database or send it to Datadog.</li>
        </ul>
      </Section>

      <Section title="Questions">
        <p className="text-sm leading-relaxed text-secondary">
          The code behind this page is public. Ask by opening an issue on{" "}
          <a href={REPO_URL} target="_blank" rel="noopener noreferrer" className={LINK}>
            GitHub
          </a>
          . Everyone can read an issue, so leave out anything private.
        </p>{" "}
        <p className="mt-3 text-xs text-muted">
          These words last changed on {longDate(PRIVACY_PAGE_UPDATED)}.
        </p>
      </Section>
    </PageShell>
  );
}
