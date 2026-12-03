import { TypeShareList } from "../../components/fleet/type-bars";
import { homeHeadline } from "../../components/home/headline";
import { RolloutPanel } from "../../components/home/rollout";
import { LINK, StatInline } from "../../components/layout";
import { fmt, pct } from "../../components/ui/format";
import { siteAirline } from "../registry";
import { fleetTargetSentence } from "./fleet-target";
import type { AirlineContent, ContentStats, HeroProps } from "./index";

/** Rounded pace for copy; null means say nothing rather than a stale guess. */
const installsPerMonth = (s: ContentStats): number | null =>
  s.installsPerMonth ? Math.round(s.installsPerMonth) : null;

const express = (s: ContentStats) => s.fleetStats?.express ?? { starlink: 0, total: 0 };
const mainline = (s: ContentStats) => s.fleetStats?.mainline ?? { starlink: 0, total: 0 };

// United's Nov. 12, 2026 release: Starlink on more than half of daily flights.
const UA_DAILY_FLIGHTS_RELEASE =
  "https://www.united.com/en/us/newsroom/announcements/cision-125497";

// United's June 22, 2026 release, the source of the widebody figures.
const UA_WIDEBODY_RELEASE =
  "https://www.prnewswire.com/news-releases/united-accelerates-starlink-wi-fi-rollout-with-first-widebody-transatlantic-flight-302806746.html";

// The address United's 2026-10-15 release links for its own tracker.
const UA_OWN_TRACKER = "https://starlinktracker.united.com/program/starlink";

// Inline, so its padding widens what a finger can hit and leaves the line's
// height alone.
const NOTE_LINK = `${LINK} py-1`;

const UAHero = ({ site, stats, fleetTypes }: HeroProps) => {
  const types = fleetTypes?.();
  return (
    <RolloutPanel
      stats={stats}
      noun="United aircraft in the rollout"
      countInTitle={homeHeadline(siteAirline(site), stats.starlinkCount, stats.totalCount) !== null}
      segments={[
        { label: "United Express", n: express(stats).starlink, total: express(stats).total },
        { label: "Mainline", n: mainline(stats).starlink, total: mainline(stats).total },
      ]}
    >
      {types && (
        <TypeShareList
          families={types.families}
          typeLinks={new Map(types.typeLinks.map((l) => [l.family, l]))}
        />
      )}
    </RolloutPanel>
  );
};

export const content: AirlineContent = {
  headerStats: (s) => [
    ...(installsPerMonth(s)
      ? [
          <span key="installs">
            <span className="text-accent font-semibold">~{fmt(installsPerMonth(s) ?? 0)}</span>{" "}
            installs a month{s.installsPaceWindow ? ` (${s.installsPaceWindow} average)` : ""}
          </span>,
        ]
      : []),
    ...(s.asOf ? [<span key="updated">Updated {s.asOf}</span>] : []),
  ],

  // The H1's count and share, dated, in the hero's own words for what it counts.
  opening: (s, site) => {
    const headline = homeHeadline(siteAirline(site), s.starlinkCount, s.totalCount);
    if (!headline || !s.asOf) return null;
    return `As of ${s.asOf}, ${fmt(s.starlinkCount)} of the ${fmt(s.totalCount)} United aircraft in the Starlink rollout (${headline.share}) have Starlink Wi-Fi.`;
  },

  // The two things a search reader asks after "how many": is it free, and
  // which planes. Above the flight form on a phone, where the FAQ's answer on
  // price is a dozen screens down. Only where both pages are served.
  openingNote: (_s, site) => {
    const programme = siteAirline(site).freeForMembersOf;
    if (!programme || !site.features.freePage || !site.features.fleetPage) return null;
    return (
      <>
        <a id="home-free-link" href="/is-starlink-free" className={NOTE_LINK}>
          Free for {programme} members
        </a>
        {/* The dot holds to the first link, so a wrapped line never starts with it. */}
        <span className="text-subtle" aria-hidden="true">
          {"\u00a0·"}
        </span>{" "}
        <a id="home-fleet-link" href="/fleet" className={`${NOTE_LINK} whitespace-nowrap`}>
          Whole fleet →
        </a>
      </>
    );
  },

  intro: () => (
    <>
      United Airlines is adding Starlink Wi-Fi to its mainline and most United Express aircraft,
      starting with regional jets. The ERJ-145s are not expected to get it, so the count leaves them
      out.
    </>
  ),

  inAirLine: true,
  homeRouteSearch: true,

  Hero: UAHero,

  answers: [
    {
      q: "Does United have Starlink?",
      a: (s) => (
        <p>
          Yes. <StatInline n={s.starlinkCount} /> of {fmt(s.totalCount)} United aircraft (
          {pct(s.starlinkCount, s.totalCount)}) have Starlink Wi-Fi
          {s.asOf ? <> as of {s.asOf}</> : null}. {fleetTargetSentence("UA", "United")} The count
          leaves them out.
        </p>
      ),
    },
    {
      q: "Which United planes have Starlink?",
      a: (s) => (
        <p>
          Mostly United Express regional jets: <StatInline n={express(s).starlink} /> of{" "}
          {fmt(express(s).total)} ({pct(express(s).starlink, express(s).total)}) have it, against{" "}
          <StatInline n={mainline(s).starlink} /> of {fmt(mainline(s).total)} mainline aircraft (
          {pct(mainline(s).starlink, mainline(s).total)}). The{" "}
          <a href="/fleet" className={LINK}>
            fleet page
          </a>{" "}
          lists every plane.
        </p>
      ),
    },
    {
      q: "Do all United flights have Starlink?",
      a: (s) => (
        <p>
          No, not yet. {pct(s.starlinkCount, s.totalCount)} of the fleet has it, so it depends on
          the plane assigned to your flight. United's own figure is higher:{" "}
          <a
            href={UA_DAILY_FLIGHTS_RELEASE}
            target="_blank"
            rel="noopener noreferrer"
            className={LINK}
          >
            more than half of daily flights
          </a>{" "}
          as of November 12, 2026, because its regional jets, most of which have Starlink, fly more
          trips a day. United Express flights (UA3000 to UA6999) are the likeliest to have it.
        </p>
      ),
    },
    {
      q: "How do I know if my United flight has Starlink?",
      a: () => (
        <p>
          Enter your flight number and date in the{" "}
          <a href="/check-flight" className={LINK}>
            flight check
          </a>
          . About two days before departure United assigns the aircraft and you get a firm yes or
          no. Further out you get the odds, based on the planes that flight has used recently. The{" "}
          <a href="/chrome" className={LINK}>
            Chrome extension
          </a>{" "}
          marks flights whose assigned aircraft has Starlink on Google Flights. United also has its
          own{" "}
          <a href={UA_OWN_TRACKER} className={LINK} target="_blank" rel="noopener noreferrer">
            Starlink tracker
          </a>
          , for flights "within three days of departure", in United's words.
        </p>
      ),
    },
  ],

  rowBadge: (p) => (p.fleet === "mainline" ? "Mainline" : "Express"),

  subfleetFilters: [
    { key: "mainline", label: "Mainline" },
    { key: "express", label: "Express" },
  ],

  faq: [
    {
      title: "Planning a trip",
      items: [
        {
          q: "How do I maximize my chances of getting Starlink?",
          a: () => (
            <p>
              Use the{" "}
              <a href="/route-planner" className={LINK}>
                route planner
              </a>
              . It ranks nonstop flights and one-stop connections by their chance of Starlink.
              Express jets are far likelier to have it than mainline, so a connection on two Express
              jets can beat a mainline nonstop. Denver to Chicago nonstop is mainline, for example,
              while Denver to Aspen to Chicago is Express on both legs.
            </p>
          ),
        },
        {
          q: "Does United have Starlink on international flights?",
          a: () => (
            <p>
              On some. Widebody installs began with UA14, Newark to London on a Boeing 777-200, on
              June 22, 2026. In{" "}
              <a
                href={UA_WIDEBODY_RELEASE}
                target="_blank"
                rel="noopener noreferrer"
                className={LINK}
              >
                that day's release
              </a>
              , United said nearly 60 widebodies would have Starlink during 2026 and the whole
              widebody fleet by summer 2027.{" "}
              <a href="/check-flight" className={LINK}>
                Check your flight
              </a>{" "}
              for its aircraft.
            </p>
          ),
        },
      ],
    },
    {
      title: "The rollout",
      items: [
        {
          q: "How fast is United's Starlink rollout?",
          a: (s) => (
            <p>
              {installsPerMonth(s) && <>About {installsPerMonth(s)} aircraft a month. </>}
              United's first Starlink install was in March 2025, and{" "}
              <StatInline n={s.starlinkCount} /> aircraft have it today. The{" "}
              <a href="/install-rate" className={LINK}>
                install pace page
              </a>{" "}
              tracks it against United's targets.
            </p>
          ),
        },
        {
          q: "When will all United flights have Starlink?",
          a: (s) => (
            <p>
              United's target is to finish the rollout by the end of 2027, with more than 880
              expected by the end of 2026. Reports say the ERJ-145s are not part of that plan. Today{" "}
              {pct(s.starlinkCount, s.totalCount)} of the {fmt(s.totalCount)} aircraft in the
              rollout have it. The{" "}
              <a href="/timeline" className={LINK}>
                rollout timeline
              </a>{" "}
              lists each milestone with its source.
            </p>
          ),
        },
      ],
    },
    {
      title: "About Starlink Wi-Fi",
      items: [
        {
          q: "Is United Starlink Wi-Fi free?",
          a: () => (
            <p>
              Yes. It's free for MileagePlus members, and MileagePlus is free to join. There are no
              tiers or data caps.
            </p>
          ),
        },
        {
          q: "What can I do with Starlink Wi-Fi?",
          a: () => (
            <p>
              Browse, work and stream video, including live sports. Voice and video calls aren't
              allowed on United flights.
            </p>
          ),
        },
      ],
    },
    {
      title: "Using this tracker",
      items: [
        {
          q: "How does this tracker work?",
          a: () => (
            <>
              <p>
                We combine fleet data from aviation data providers with flight schedules, then check
                aircraft against the Wi-Fi united.com lists for their flights. An aircraft we count
                before our checks have settled it is marked "not yet verified". The{" "}
                <a href="/methodology" className={LINK}>
                  methodology page
                </a>{" "}
                has the details.
              </p>{" "}
              <p className="mt-2">
                Thanks to the{" "}
                <a
                  href="https://sites.google.com/site/unitedfleetsite/"
                  target="_blank"
                  rel="noopener noreferrer"
                  className={LINK}
                >
                  unitedfleetsite
                </a>{" "}
                community, whose fleet data got this project started.
              </p>
            </>
          ),
        },
        {
          q: "Can I use this with Claude or other AI assistants?",
          a: () => (
            <p>
              Yes. The free{" "}
              <a href="/mcp" className={LINK}>
                MCP server
              </a>{" "}
              works with Claude Desktop, Cursor and any MCP client. Ask things like "does UA4680
              next week have Starlink?" or "find me the best way to fly SFO to JAX with Starlink".
            </p>
          ),
        },
      ],
    },
  ],
};
