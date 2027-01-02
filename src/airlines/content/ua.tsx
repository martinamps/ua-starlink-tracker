import type { ReactNode } from "react";
import { TypeShareList } from "../../components/fleet/type-bars";
import { homeHeadline } from "../../components/home/headline";
import { RolloutPanel } from "../../components/home/rollout";
import { LINK, StatInline } from "../../components/layout";
import { publishedSpeedsAnswer } from "../../components/published-speeds";
import { statedTargetsAnswer } from "../../components/target-words";
import { fmt, longDate, pct } from "../../components/ui/format";
import { siteAirline } from "../registry";
import { fleetTargetSentence } from "./fleet-target";
import type { AirlineContent, ContentStats, HeroProps } from "./index";
import { freeAndFleetNote } from "./opening-note";

/** Rounded pace for copy; null means say nothing rather than a stale guess. */
const installsPerMonth = (s: ContentStats): number | null =>
  s.installsPerMonth ? Math.round(s.installsPerMonth) : null;

/** United's stated targets, each in the tense its own date gives it. Read
 * from the dated targets the install pace page charts: "with more than 880
 * expected by the end of 2026" stood here as a fixed sentence, and would have
 * been in the present tense on 1 Jan 2027. With no targets handed over, the
 * page that dates them is named and no date is given a tense. */
const statedTargets = (s: ContentStats): string =>
  (s.targets && statedTargetsAnswer(s.targets, "United")) ??
  "United's stated targets are dated on the install pace page.";

/** What a count in an answer opens with: "Today", or the day its list ends. */
const dayOfCount = (s: ContentStats): string =>
  s.listQuietSince ? `As of ${longDate(s.listQuietSince)},` : "Today";
const express = (s: ContentStats) => s.fleetStats?.express ?? { starlink: 0, total: 0 };
const mainline = (s: ContentStats) => s.fleetStats?.mainline ?? { starlink: 0, total: 0 };

const OTHERS_FIGURES = "These are others' figures, not our measurements.";

// United's Nov. 12, 2026 release: Starlink on more than half of daily flights.
const UA_DAILY_FLIGHTS_RELEASE =
  "https://www.united.com/en/us/newsroom/announcements/cision-125497";

// United's Dec. 16, 2026 release (the CRJ450's), as PR Newswire carries it:
// "More than half of United planes currently have Starlink". United's own
// fleet table (Q3 2026 investor update: 1,575 at end of September, 1,607
// planned for year-end) is smaller than our roster, so the FAQ names both.
// It never says whose share is higher: "more than half" can't be ranked
// against ours once ours is past half too.
const UA_PLANES_RELEASE =
  "https://www.prnewswire.com/news-releases/uniteds-most-premium-regional-jet-takes-flight-this-month-302969689.html";

// United's June 22, 2026 release, the source of the widebody figures.
const UA_WIDEBODY_RELEASE =
  "https://www.prnewswire.com/news-releases/united-accelerates-starlink-wi-fi-rollout-with-first-widebody-transatlantic-flight-302806746.html";

// The address United's 2026-10-15 release links for its own tracker.
const UA_OWN_TRACKER = "https://starlinktracker.united.com/program/starlink";

// United's Starlink Wi-Fi page, which explains its booking-time availability
// labels ("Starlink available" and percent chance, based on scheduled aircraft
// type and departure date).
const UA_STARLINK_WIFI_PAGE = "https://www.united.com/en/us/fly/travel/inflight/starlink-wifi.html";

/** Which planes, from the two counts as they stand. "Mostly United Express"
 * stood here as a fixed lead and went false in November 2026, once mainline
 * passed Express in number while Express stayed the likelier by share. */
const whichPlanes = (s: ContentStats): ReactNode => {
  const e = express(s);
  const m = mainline(s);
  const share = (n: number, total: number) => (total > 0 ? n / total : 0);
  const expressLikelier = share(e.starlink, e.total) >= share(m.starlink, m.total);
  const mostlyExpress = expressLikelier && e.starlink >= m.starlink;
  const lead = mostlyExpress
    ? "Mostly United Express regional jets:"
    : `${expressLikelier ? "United Express regional jets" : "Mainline aircraft"} are the likeliest to have it:`;
  const more = m.starlink > e.starlink ? "mainline" : "United Express";
  return (
    <>
      {lead} <StatInline n={e.starlink} /> of {fmt(e.total)}
      {mostlyExpress ? "" : " Express jets"} ({pct(e.starlink, e.total)}) have it, against{" "}
      <StatInline n={m.starlink} /> of {fmt(m.total)} mainline aircraft ({pct(m.starlink, m.total)}
      ).
      {!mostlyExpress && (
        <>
          {" "}
          More of the Starlink planes are {more} jets
          {expressLikelier && more === "mainline" ? ", because the mainline fleet is larger" : ""}.
        </>
      )}{" "}
      The{" "}
      <a href="/fleet" className={LINK}>
        fleet page
      </a>{" "}
      lists every plane.
    </>
  );
};

const UAHero = ({ stats, fleetTypes }: HeroProps) => {
  const types = fleetTypes?.();
  return (
    <RolloutPanel
      stats={stats}
      noun="United aircraft in the rollout"
      segments={[
        { label: "United Express", n: express(stats).starlink, total: express(stats).total },
        { label: "Mainline", n: mainline(stats).starlink, total: mainline(stats).total },
      ]}
    >
      {types && (
        <TypeShareList
          families={types.families}
          typeLinks={new Map(types.typeLinks.map((l) => [l.family, l]))}
          airlineCounts={types.airlineCounts}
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

  // The H1's count with its total and share, dated, in the hero's own words for
  // what it counts.
  opening: (s, site) => {
    const headline = homeHeadline(siteAirline(site), s.starlinkCount, s.totalCount);
    if (!headline || !s.asOf) return null;
    return `As of ${s.asOf}, ${fmt(s.starlinkCount)} of the ${fmt(s.totalCount)} United aircraft in the Starlink rollout (${headline.share}) have Starlink Wi-Fi.`;
  },

  openingNote: (_s, site) => freeAndFleetNote(site),

  intro: () => (
    <>
      United Airlines is adding Starlink Wi-Fi to its mainline and most United Express aircraft,
      starting with regional jets. The ERJ-145s are not expected to get it, so the count leaves them
      out.
    </>
  ),

  inAirLine: true,
  homeRouteSearch: { origin: "SFO", destination: "EWR" },

  Hero: UAHero,

  answers: [
    {
      q: "Does United have Starlink?",
      a: (s) => (
        <p>
          Yes. <StatInline n={s.starlinkCount} /> of {fmt(s.totalCount)} United aircraft (
          {pct(s.starlinkCount, s.totalCount)}) have Starlink Wi-Fi
          {s.asOf ? <> as of {s.asOf}</> : null}
          {s.split ? `: ${s.split}` : ""}. {fleetTargetSentence("UA", "United")} The count leaves
          them out.
        </p>
      ),
    },
    {
      q: "Which United planes have Starlink?",
      a: (s) => <p>{whichPlanes(s)}</p>,
    },
    {
      q: "Do all United flights have Starlink?",
      a: (s) => (
        <>
          <p>
            No, not yet. {pct(s.starlinkCount, s.totalCount)} of the {fmt(s.totalCount)} planes we
            count have it, so it depends on the plane assigned to your flight. United Express
            flights (UA3000 to UA6379) are the likeliest to have it.
          </p>{" "}
          <p className="mt-2">
            United's figures and ours can differ, and both can be true: we don't count the same
            planes. In a{" "}
            <a href={UA_PLANES_RELEASE} target="_blank" rel="noopener noreferrer" className={LINK}>
              December 16, 2026 release
            </a>
            , United said more than half of its planes have Starlink, and on{" "}
            <a
              href={UA_DAILY_FLIGHTS_RELEASE}
              target="_blank"
              rel="noopener noreferrer"
              className={LINK}
            >
              November 12
            </a>{" "}
            more than half of its daily flights, since its regional jets, most of which have
            Starlink, fly more trips a day. Our count of planes with Starlink and United's can also
            differ on the same day: we count plane by plane, while United often gives a rounded
            figure: more than 640 in October 2026, for example. United's own fleet is about 1,600
            planes in its third-quarter 2026 investor update. Our total counts the planes that fly
            United's flights, so it holds some that United's count doesn't: mostly SkyWest's older
            CRJ-200s, which don't have Starlink. It leaves out the ERJ-145s, which are in United's
            fleet but aren't expected to get Starlink.
          </p>
        </>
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
          . About two days before departure United assigns the aircraft and the answer is about that
          plane. Further out you get the odds, based on the planes that flight has used recently.
          The{" "}
          <a href="/chrome" className={LINK}>
            Chrome extension
          </a>{" "}
          marks flights whose assigned aircraft has Starlink on Google Flights. United also shows
          Starlink availability when you book on united.com and in the United app, based on the
          scheduled aircraft type and departure date (per{" "}
          <a
            href={UA_STARLINK_WIFI_PAGE}
            className={LINK}
            target="_blank"
            rel="noopener noreferrer"
          >
            United's Starlink page
          </a>
          ), and has its own{" "}
          <a href={UA_OWN_TRACKER} className={LINK} target="_blank" rel="noopener noreferrer">
            Starlink tracker
          </a>{" "}
          for flights "within three days of departure", in United's words. Neither guarantees
          Starlink if the aircraft is swapped.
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
              . It lists nonstops first, then connections by share of flying time on Starlink, stops
              and trip length. Express jets are far likelier to have it than mainline, so a
              connection on two Express jets can beat a mainline nonstop. Denver to Chicago nonstop
              is mainline, for example, while Denver to Aspen to Chicago is Express on both legs.
            </p>
          ),
        },
        {
          q: "Does United have Starlink on international flights?",
          a: (s) => (
            <p>
              On some.
              {s.widebody && s.widebody.total > 0 && (
                <>
                  {" "}
                  {`${dayOfCount(s)} `}
                  <StatInline n={s.widebody.starlink} /> of {fmt(s.widebody.total)} United
                  widebodies have it.
                </>
              )}{" "}
              The first widebody customer flight with it was UA14, Newark to London on a Boeing
              777-200, on June 22, 2026. In{" "}
              <a
                href={UA_WIDEBODY_RELEASE}
                target="_blank"
                rel="noopener noreferrer"
                className={LINK}
              >
                that day's release
              </a>
              , United said nearly 60 widebodies would have Starlink during 2026 and the whole
              widebody fleet "by next summer", the summer of 2027.{" "}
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
              <StatInline n={s.starlinkCount} />
              {` aircraft ${s.listQuietSince ? `had it on ${longDate(s.listQuietSince)}` : "have it today"}. The`}{" "}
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
              {statedTargets(s)}
              {` Reports say the ERJ-145s are not part of that plan. ${dayOfCount(s)}`}{" "}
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
          a: () => <p>Yes. It's free for MileagePlus members, and MileagePlus is free to join.</p>,
        },
        {
          q: "How fast is Starlink Wi-Fi on United?",
          a: () => (
            <p>
              {publishedSpeedsAnswer("UA")} {OTHERS_FIGURES} Our{" "}
              <a href="/is-starlink-free#speed" className={LINK}>
                Wi-Fi page
              </a>{" "}
              has the details.
            </p>
          ),
          ld: () => `${publishedSpeedsAnswer("UA")} ${OTHERS_FIGURES}`,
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
                We combine fleet data from aviation data providers with flight schedules. For an
                aircraft's Wi-Fi we go by our checks of united.com and by a community fleet sheet.
                An aircraft we count before our checks have settled it is marked "Probably". The{" "}
                <a href="/methodology" className={LINK}>
                  methodology page
                </a>{" "}
                has the details.
              </p>{" "}
              <p className="mt-2">
                Thanks to the{" "}
                <a
                  href="https://unitedfleetsite.com/"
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
