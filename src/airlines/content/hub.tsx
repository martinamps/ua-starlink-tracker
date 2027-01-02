import { Fragment } from "react";
import {
  AirlineProgressList,
  RecentInstallsFeed,
  type Stage,
  completeScope,
  factsCompleteScope,
  factsStage,
} from "../../components/atoms";
import { FlightSearchForm } from "../../components/flight-search-form";
import {
  Chip,
  ClientScriptTag,
  Eyebrow,
  HUB_CHECK_ANCHOR,
  LINK,
  Panel,
  SECTION_WIDE,
  SectionTitle,
  StatInline,
  buttonClass,
  chipClass,
} from "../../components/layout";
import { HUB_COMPARE_ANCHOR, type Link } from "../../components/layout";
import { TrackerLinks } from "../../components/tracker-links";
import { fmt, longSourceDate } from "../../components/ui/format";
import type { AirlineChartCount } from "../../database/roster";
import type { PerAirlineStat } from "../../types";
import { chartLedEntry } from "../chart-fact";
import {
  byPublishedCount,
  countingMethodSentences,
  figureDatesNote,
  listedLead,
  ownCountAsOf,
  ownCountSourced,
  publishedCount,
  typeSumFigure,
  withPartnersSentence,
} from "../published-count";
import { AIRLINES, SITES, airlineHomeUrl, hubLookupAirlines, publicAirlines } from "../registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  latestSourceDate,
  rolloutTally,
} from "../rollout-facts";
import type { AirlineContent, HeroProps, HubHomeLinks } from "./index";

// The hub answers cross-airline questions; United-specific intent belongs to
// the United tracker, so every United mention here links there.
const UNITED_URL = airlineHomeUrl("UA");
const UNITED_HOST = new URL(UNITED_URL).host;
const AIRSPACE_STUDY =
  "https://pulse.internetsociety.org/en/blog/2026/11/measuring-starlink-aviation-around-the-world/";
const SEOUL_LONDON_REPORT =
  "https://www.headforpoints.com/2026/11/22/starlink-in-flight-wifi-is-amazing-until-you-fly-over-china-or-india/";

/**
 * Airlines we don't track whose own published count is above `count`, most
 * first. The ranking answer went from Alaska to Hawaiian's 42 and named none
 * of them, while /airlines gave Emirates 84. A count only a third party gives
 * is left to that list, which has room to credit it.
 */
function statedCountsAbove(count: number) {
  return AIRLINE_FACTS.flatMap((entry) => {
    const lead = entry.trackedCode ? null : listedLead(entry);
    return lead && !lead.reportedBy && lead.count > count ? [{ entry, lead }] : [];
  }).sort((a, b) => b.lead.count - a.lead.count);
}

/** Airlines at one stage, by the stage the /airlines list shows (factsStage),
 * so this answer never files an airline under a stage its own row doesn't. */
function namesAt(stage: Stage): string[] {
  return AIRLINE_FACTS.filter((e: AirlineFactsEntry) => factsStage(e).stage === stage).map((e) => {
    const scope =
      stage === "Complete"
        ? (completeScope(e.trackedCode) ?? factsCompleteScope(e.statusLabel))
        : stage === "Mostly done"
          ? e.statusLabel.slice(stage.length).match(/^ \((.+)\)$/)?.[1]
          : stage === "Announced"
            ? e.trialAside
            : undefined;
    return scope ? `${e.shortName} (${scope})` : e.shortName;
  });
}

/** "Planes done: JSX and Hawaiian's Airbus fleet. Mostly done: …": one line
 * over every airline's stage, so it moves with them. "Planes", since without
 * it "mostly done" read as either planes or flights. An airline that
 * finished only a dated set of aircraft, with more due ("first eight 787s"), or
 * that has Starlink only on a partner's, fits no part of it and is left to the
 * list below. */
export function stageLine(entries: readonly AirlineFactsEntry[] = AIRLINE_FACTS): string {
  const at = (stage: Stage) => entries.filter((e) => factsStage(e).stage === stage);
  const short = (e: AirlineFactsEntry) => e.shortName;
  const done = at("Complete");
  const whole = done.filter(
    (e) => !completeScope(e.trackedCode) && !factsCompleteScope(e.statusLabel)
  );
  const scoped = done.flatMap((e) => {
    const scope = completeScope(e.trackedCode);
    return scope ? [`${e.shortName}'s ${scope}`] : [];
  });
  const lead = (names: string[], keep: number, more: string) =>
    names.length > keep + 1
      ? `${names.slice(0, keep).join(", ")} and ${names.length - keep} ${more}`
      : list(names);
  const finished = [...whole.map(short), ...scoped];
  const mostly = at("Mostly done").map(short);
  const installing = at("Installing").map(short);
  const other = at("Not Starlink").map(short);
  return [
    finished.length > 0 && `Planes done: ${list(finished)}.`,
    mostly.length > 0 && `Mostly done: ${list(mostly)}.`,
    installing.length > 0 && `Installing: ${lead(installing, 3, "more")}.`,
    other.length > 0 && `${lead(other, 1, "others")} chose other Wi-Fi.`,
  ]
    .filter(Boolean)
    .join(" ");
}

function list(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "; Alaska's own chart counts 171 of 379 as of Dec 1, 2026, Hawaiian's
 * included": beside a count of the aircraft an airline operates, the figure
 * it gives itself, where its chart leads the tails we name. */
const ownChartAside = (r: { code: string; airlineCount?: PerAirlineStat["airlineCount"] }) => {
  const cfg = AIRLINES[r.code];
  const c = r.airlineCount;
  if (!cfg || !c) return "";
  const partners = cfg.programmePartners?.partners.map((p) => p.label) ?? [];
  return `; ${cfg.shortName}'s own chart counts ${fmt(c.connected)} of ${fmt(c.total)} ${ownCountAsOf(c)}${partners.length > 0 ? `, ${partners.join(" and ")} included` : ""}`;
};

/** ", by its own chart as of Dec 1, 2026; on our list, 105; with Hawaiian
 * A321neo & A330, Alaska's chart counts 171 of 379": after a count of the
 * aircraft an airline operates that its own chart leads. */
const chartLedAside = (r: PerAirlineStat, own: AirlineChartCount) => {
  const cfg = AIRLINES[r.code];
  const more = cfg && withPartnersSentence(cfg, own, r.airlineCount);
  return `, by its own chart ${ownCountAsOf(own)}; on our list, ${fmt(r.starlink)}${more ? `; ${more.replace(/^With/, "with").replace(/\.$/, "")}` : ""}`;
};

// Matches the progress row's label: the airline's own site counts partner fleets too.
const operatedBy = (code: string) => {
  const cfg = AIRLINES[code];
  return cfg?.programmePartners ? ` ${cfg.shortName}-operated` : "";
};

/** The newest source date of any airline, each entry read as the hub's pages
 * print it: a stored chart newer than every typed fact dates /timeline's
 * opening sentence, so it dates this one. Outside a request, the typed date. */
const newestFact = () =>
  AIRLINE_FACTS.map((e) => latestSourceDate(chartLedEntry(e)))
    .sort()
    .at(-1) ?? "";

const FLYING_COUNT = rolloutTally(AIRLINE_FACTS).flying;

function LinkChips({ links }: { links: Link[] }) {
  return (
    <div className="flex flex-wrap gap-2">
      {links.map((l) => (
        <Chip key={l.href} href={l.href} size="sm">
          {l.label}
        </Chip>
      ))}
    </div>
  );
}

/** The home grid's groups, in page order. The first holds exactly the
 * airlines FLYING_COUNT counts, so the list and the subtitle agree; each
 * airline sits under the stage its own page and /airlines row show. */
export const GRID_GROUPS: { heading: string; stages: Stage[] }[] = [
  {
    heading: "Flying or installing Starlink",
    stages: ["Complete", "Mostly done", "Installing", "Partner-operated"],
  },
  { heading: "Trial aircraft only", stages: ["Trial"] },
  { heading: "Announced, not flying yet", stages: ["Announced"] },
  { heading: "Chose other Wi-Fi", stages: ["Not Starlink"] },
  { heading: "No Starlink deal announced", stages: ["No deal announced"] },
];

/** Crawlable inlinks to the hub's own URL families: most of its sitemap URLs
 * were discovered but never crawled while the homepage linked only /airlines.
 * It sits under the rollout cards because it answers the page's question. */
function HubAirlineGrid({ links }: { links?: HubHomeLinks }) {
  if (!links || links.airlines.length === 0) return null;
  const groups = GRID_GROUPS.map((g) => ({
    heading: g.heading,
    links: links.airlines.filter((l) => g.stages.includes(l.stage)),
  })).filter((g) => g.links.length > 0);
  return (
    <Panel as="nav" aria-label="Airlines">
      {groups.map((g, i) => (
        <Fragment key={g.heading}>
          <Eyebrow as="h2" className={i > 0 ? "mt-4 mb-3" : undefined}>
            {g.heading}
          </Eyebrow>
          <LinkChips links={g.links} />
        </Fragment>
      ))}
    </Panel>
  );
}

function HubCompareGrid({ links }: { links?: HubHomeLinks }) {
  if (!links || links.compares.length === 0) return null;
  return (
    <Panel as="nav" aria-label="Compare airlines">
      <Eyebrow as="h2">Compare</Eyebrow>
      <LinkChips links={links.compares} />
    </Panel>
  );
}

// Preset chips: pick city pairs that exercise the comparison — mainland routes
// with UA-vs-AS overlap, plus one Hawai'i route where HA is the answer.
const PRESET_ROUTES: { o: string; d: string }[] = [
  { o: "SEA", d: "SFO" },
  { o: "DEN", d: "SAN" },
  { o: "SFO", d: "HNL" },
];

function RouteComparePanel() {
  return (
    <Panel>
      <Eyebrow className="mb-1">Starlink odds by airline</Eyebrow>
      <div className="text-xs font-mono text-muted leading-relaxed mb-3">
        Share of each airline's nonstops on a route to expect Starlink on, averaged from each
        flight's odds.
      </div>{" "}
      <form id={HUB_COMPARE_ANCHOR} className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          name="origin"
          aria-label="From airport code"
          placeholder="From (SFO)"
          maxLength={3}
          className="flex-1 min-w-0 font-mono text-base sm:text-sm px-3 py-2 bg-surface-elevated border border-neutral rounded text-primary placeholder-muted focus:outline-none focus:border-accent uppercase"
          required
        />
        <input
          type="text"
          name="destination"
          aria-label="To airport code"
          placeholder="To (HNL)"
          maxLength={3}
          className="flex-1 min-w-0 font-mono text-base sm:text-sm px-3 py-2 bg-surface-elevated border border-neutral rounded text-primary placeholder-muted focus:outline-none focus:border-accent uppercase"
          required
        />
        <button type="submit" className={buttonClass()}>
          Compare
        </button>
      </form>{" "}
      <div className="flex flex-wrap items-center gap-2 mt-2">
        {PRESET_ROUTES.map((r) => (
          <Fragment key={`${r.o}-${r.d}`}>
            <button
              type="button"
              data-preset-origin={r.o}
              data-preset-dest={r.d}
              className={chipClass("sm")}
            >
              {r.o} → {r.d}
            </button>{" "}
          </Fragment>
        ))}
      </div>{" "}
      <div id="hub-compare-result" aria-live="polite" className="mt-3 hidden" />{" "}
      <div
        id="hub-compare-footer"
        className="mt-3 text-xs font-mono text-muted leading-relaxed hidden"
      >
        An airline gets odds only where we have lately seen its planes on this route.{" "}
        {/* Static href must be a real page: /route-planner 404s on the hub, and
            crawlers see this SSR value — client JS only rewrites it to the
            per-route URL after a comparison runs. */}
        <a
          id="hub-compare-rp"
          href={`https://${SITES.united.canonicalHost}/route-planner`}
          className={LINK}
        >
          Route planner →
        </a>
      </div>
    </Panel>
  );
}

const HubHero = ({
  site,
  perAirlineStats = [],
  recentInstalls = [],
  hubLinks,
  typedFlightNumber,
  typedDate,
  flownAirports,
}: HeroProps) => {
  const datesNote = figureDatesNote(
    perAirlineStats.flatMap((stat) => {
      const cfg = AIRLINES[stat.code];
      return cfg ? [{ cfg, stat }] : [];
    })
  );
  return (
    <div className={`${SECTION_WIDE} space-y-6`}>
      {/* First: most visitors come to ask about one flight, and on a phone the
          rollout list below it is two screens tall. The menu links here. */}
      <Panel
        pad="sm"
        as="section"
        id={HUB_CHECK_ANCHOR}
        className="mx-auto w-full max-w-xl scroll-mt-4"
      >
        <Eyebrow as="h2" className="mb-2 text-center">
          Does your flight have Starlink?
        </Eyebrow>
        <FlightSearchForm
          site={site}
          id="hub-check-flight"
          mode="check-any"
          flightNumber={typedFlightNumber}
          date={typedDate}
          flownAirports={flownAirports}
          prefillDate
          hideLabels
          showNumberCue
          withScript={false}
          answerAddress
        />
        <p className="mt-2 text-center text-xs">
          <a href="/check-trip" className={LINK} id="hub-trip-link">
            Several flights? Paste your whole booking →
          </a>
        </p>
      </Panel>
      <section>
        <SectionTitle>Where each tracked rollout stands</SectionTitle>
        <Panel className="mt-4">
          <AirlineProgressList stats={perAirlineStats} />
        </Panel>
        {datesNote && <p className="mt-2 text-xs text-muted">{datesNote}</p>}
        <p className="mt-2 text-sm">
          <a href="/airlines" className={LINK}>
            All {AIRLINE_FACTS.length} airlines, including the ones that said no →
          </a>
        </p>
      </section>{" "}
      <HubAirlineGrid links={hubLinks} /> <TrackerLinks /> <RouteComparePanel />
      <RecentInstallsFeed items={recentInstalls} airlines={perAirlineStats} />
      <HubCompareGrid links={hubLinks} />
      <ClientScriptTag name="hub" />
    </div>
  );
};

export const content: AirlineContent = {
  headerStats: [
    <span key="flying">
      <span className="text-accent font-semibold">{FLYING_COUNT}</span> airlines flying or
      installing Starlink
    </span>,
  ],

  // The header strip's own count, out of the airlines the page lists. Both
  // come from the dated facts, so the newest of those dates it, not the fleet
  // data's stamp.
  opening: () => {
    const newest = newestFact();
    return newest
      ? `As of ${longSourceDate(newest)}, the date of our newest airline source, ${FLYING_COUNT} of the ${AIRLINE_FACTS.length} airlines we follow fly Starlink Wi-Fi or are installing it.`
      : null;
  },

  // The airlines most people ask about, by stage: without it the first screen
  // said nothing of Delta or Air France.
  intro: () => stageLine(),

  Hero: HubHero,

  answers: [
    {
      q: "Which airlines have Starlink Wi-Fi?",
      a: () => (
        <p>
          {FLYING_COUNT} airlines fly Starlink or are installing it. Finished:{" "}
          {list(namesAt("Complete"))}.{" "}
          {namesAt("Mostly done").length > 0 && `Mostly done: ${list(namesAt("Mostly done"))}. `}
          Installing: {list(namesAt("Installing"))}.{" "}
          {namesAt("Partner-operated").length > 0 &&
            `Only on flights a partner airline operates for it: ${list(namesAt("Partner-operated"))}. `}
          Announced, and we hold no report of an aircraft flying with it:{" "}
          {list(namesAt("Announced"))}. The{" "}
          <a href="/airlines" className={LINK}>
            full list
          </a>{" "}
          dates and sources every status.
        </p>
      ),
    },
    {
      q: "Which airline has the most Starlink planes?",
      a: ({ perAirline = [] }) => {
        const rows = byPublishedCount(
          perAirline.flatMap((r) => {
            const cfg = AIRLINES[r.code];
            return cfg
              ? [{ ...r, published: publishedCount(cfg, r.starlink, r.operatedCount) }]
              : [];
          })
        );
        // Only a count ranks: plane by plane, the airline's own dated figure, or
        // our sum of the whole-type counts its source gives.
        const figure = (r: (typeof rows)[number]) =>
          r.published.basis === "tracked"
            ? `${fmt(r.published.count)}${operatedBy(r.code)}${r.published.own ? chartLedAside(r, r.published.own) : ownChartAside(r)}`
            : r.published.basis === "airline"
              ? `${fmt(r.published.count)}, its own figure ${ownCountSourced(r.published)}`
              : r.published.basis === "type-sum"
                ? typeSumFigure(r.published)
                : null;
        const [top, ...rest] = rows.filter((r) => r.published.basis !== "type");
        if (!top) return <p>See the full list for each airline's count.</p>;
        const names = (basis: "airline" | "type-sum" | "type") =>
          rows.filter((r) => r.published.basis === basis).map((r) => r.name);
        const ownFigure = names("airline");
        const summed = names("type-sum");
        const unranked = names("type");
        const others = statedCountsAbove(
          Math.min(...[top, ...rest].flatMap(({ published: p }) => ("count" in p ? [p.count] : [])))
        ).map(
          ({ entry, lead }) => `${entry.shortName} has ${fmt(lead.count)} (${ownCountAsOf(lead)})`
        );
        return (
          <p>
            {top.name}, with <StatInline>{figure(top)}</StatInline>
            {top.code === "UA" ? (
              <>
                {" "}
                (see the{" "}
                <a href={UNITED_URL} className={LINK}>
                  United Starlink Tracker
                </a>
                )
              </>
            ) : null}
            .{" "}
            {rest.length > 0 && (
              <>
                Next among the airlines we track:{" "}
                {list(rest.map((r) => `${r.name} (${figure(r)})`))}.{" "}
              </>
            )}
            {ownFigure.length > 0 && (
              <>
                {list(ownFigure)} {ownFigure.length === 1 ? "is" : "are"} counted by aircraft type
                here, so {ownFigure.length === 1 ? "that figure is" : "those figures are"} the
                airline's own.{" "}
              </>
            )}
            {summed.length > 0 && (
              <>
                {list(summed)} {summed.length === 1 ? "is" : "are"} counted by aircraft type here,
                so {summed.length === 1 ? "that figure adds" : "those figures add"} up the per-type
                counts a source gives.{" "}
              </>
            )}
            {unranked.length > 0 && (
              <>
                {list(unranked)} {unranked.length === 1 ? "is" : "are"} counted by aircraft type and{" "}
                {unranked.length === 1 ? "has" : "have"} no figure to rank.{" "}
              </>
            )}
            {others.length > 0 && (
              <>
                We don't track every airline. By their own counts, {list(others)}. The{" "}
                <a href="/airlines" className={LINK}>
                  full list
                </a>{" "}
                has the rest.
              </>
            )}
          </p>
        );
      },
    },
    {
      q: "Is Starlink Wi-Fi free on every airline?",
      a: () => (
        <p>
          It varies. United's is free for MileagePlus members and Alaska's for Atmos Rewards
          members. Qatar's is free for the whole journey with a Privilege Club login, though
          gate-to-gate access can be unavailable at some airports. Emirates asks for no login and no
          payment.{" "}
          <a href="/is-starlink-free" className={LINK}>
            Each airline's terms
          </a>{" "}
          are on one page, with the source and date for each.
        </p>
      ),
    },
    {
      q: "How do I check if my flight has Starlink?",
      a: () => (
        <p>
          Enter the flight number and date in the flight check at the top of this page; it covers{" "}
          {list(hubLookupAirlines().map((a) => a.shortName))}. For United flights,{" "}
          <a href={UNITED_URL} className={LINK}>
            {UNITED_HOST}
          </a>{" "}
          has the full answer, including route odds.
        </p>
      ),
    },
  ],

  rowBadge: (_p, airline) => airline,

  subfleetFilters: publicAirlines().map((a) => ({ key: a.code, label: a.name })),

  faq: [
    {
      title: "Airlines",
      items: [
        {
          q: "Does Delta have Starlink?",
          a: () => (
            <p>
              No. Delta chose Amazon Leo (formerly Project Kuiper), a Starlink competitor, with
              installs planned to begin in 2028.{" "}
              <a href="/airlines/delta" className={LINK}>
                Delta's page
              </a>{" "}
              has the details.
            </p>
          ),
        },
        {
          q: "Where can I track United's Starlink rollout?",
          a: () => (
            <p>
              On the{" "}
              <a href={UNITED_URL} className={LINK}>
                United Starlink Tracker
              </a>
              , which has the live count, every plane with Starlink and a flight check.
            </p>
          ),
        },
        {
          // The study tested whether an aircraft's router answers, not whether
          // passengers were online. China and Russia get no flat claim: why is
          // in utils/no-starlink-airspace.ts.
          q: "Where doesn't Starlink work in flight?",
          a: () => (
            <p>
              Over India and Pakistan, on the evidence we hold.{" "}
              <a href={AIRSPACE_STUDY} className={LINK} target="_blank" rel="noopener noreferrer">
                A study published in November 2026
              </a>{" "}
              saw aircraft's Starlink routers stop answering as they entered either country's
              airspace, and said Starlink was still awaiting approval in both. Over mainland China,
              reports differ. The study still reached routers there, at cruising altitude, on
              aircraft of airlines such as Qatar Airways and Emirates. But{" "}
              <a
                href={SEOUL_LONDON_REPORT}
                className={LINK}
                target="_blank"
                rel="noopener noreferrer"
              >
                a writer on a Korean Air flight
              </a>{" "}
              from Seoul to London lost the connection for about five hours, until Kazakhstan, and
              put it down to China. By a press report,{" "}
              <a href="/airlines/iag" className={LINK}>
                British Airways
              </a>{" "}
              says its Starlink doesn't currently work over countries including China, Russia, India
              and North Korea. So a plane with Starlink can be offline for part of a flight, and
              there may be other places.
            </p>
          ),
        },
      ],
    },
    {
      title: "About this tracker",
      items: [
        {
          q: "How is this data collected?",
          a: () => (
            <p>
              Fleet rosters and flight schedules come from public aviation data.{" "}
              {countingMethodSentences(publicAirlines(), "tracked")} A United aircraft's Wi-Fi comes
              from our checks of united.com or from a community fleet sheet. Alaska's site shows
              which aircraft flies, not its Wi-Fi, so the mainline jets we list there come from
              community reports. Airlines that have finished whole types are tracked by aircraft
              type (Hawaiian, Qatar). Other airlines get a status page with dated sources.
            </p>
          ),
        },
        {
          q: "How accurate is this?",
          a: () => (
            <p>
              For United we go by our checks of united.com and by a community fleet sheet.
              Type-based answers (Hawaiian, Qatar) are as good as the airline's own type list.
              Aircraft swaps close to departure are the main source of error on any airline.
            </p>
          ),
        },
      ],
    },
  ],
};
