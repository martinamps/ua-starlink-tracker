import { TypeShareList } from "../../components/fleet/type-bars";
import { homeHeadline } from "../../components/home/headline";
import { RolloutPanel } from "../../components/home/rollout";
import { LINK, StatInline } from "../../components/layout";
import { fmt, longSourceDate, pct } from "../../components/ui/format";
import { chartTypeName } from "../chart-fact";
import {
  BY_TYPE_METHOD,
  leadCount,
  listed,
  ownCountAsOf,
  partnerIsByType,
  statsParts,
} from "../published-count";
import { AIRLINES } from "../registry";
import { fleetTargetSentence } from "./fleet-target";
import type { AirlineContent, ContentStats, HeroProps } from "./index";
import { freeAndFleetNote } from "./opening-note";

const regional = (s: ContentStats) => s.fleetStats?.express ?? { starlink: 0, total: 0 };
const mainline = (s: ContentStats) => s.fleetStats?.mainline ?? { starlink: 0, total: 0 };

// The headline spans the same fleets as Alaska's own tracker: Alaska's
// aircraft plus Hawaiian's A321neo and A330s (registry programmePartners).
// Where Alaska's stored chart counts more than the tails named here, the
// panel prints both, each with whose it is.
/** The chart's mainline figure beside ours, while it runs ahead. The hero
 * panel names the types; this answer already gives our own mainline count. */
const chartMainline = (s: ContentStats) =>
  s.chartGaps?.mainline
    ? `Alaska's own chart counts ${fmt(s.chartGaps.mainline.connected)} mainline jets ${ownCountAsOf(s.chartGaps)} and doesn't say which. `
    : "";

/** Few enough of a group that "most don't" holds whichever total is right:
 * our fleet list and Alaska's chart differ by a dozen jets. */
const few = (n: number, total: number) => n * 5 < total * 2;

const complete = (g: { starlink: number; total: number }) => g.total > 0 && g.starlink === g.total;

/**
 * How far the mainline jets are, by the larger of the tails named here and
 * Alaska's chart: the chart names no aircraft, so it passes half long before
 * the named count does. Over our own fleet list, which is the larger total
 * (it keeps any type the chart leaves out), with a band around half so
 * neither "most" is said on a margin the two totals disagree over.
 *
 * "unknown" is said where no share can be: no mainline jet is on the fleet
 * list, or the named tails alone read "few" while a stored chart is refused
 * (three missed refreshes, or a misread). The named count is a floor, and the
 * chart that last topped it may have counted most.
 */
function mainlineProgress(s: ContentStats): {
  state: "unknown" | "few" | "half" | "most" | "all";
  /** Set where the chart's count moves the answer past what the named tails
   * alone say: only then is the sentence Alaska's count and not ours. */
  chart: { connected: number; asOf: string } | null;
} {
  const main = mainline(s);
  if (main.total === 0) return { state: "unknown", chart: null };
  if (complete(main)) return { state: "all", chart: null };
  const band = (n: number) =>
    few(n, main.total) ? "few" : n * 5 > main.total * 3 ? "most" : "half";
  const gaps = s.chartGaps;
  const charted = gaps?.mainline?.connected ?? 0;
  const named = band(main.starlink);
  const state = band(Math.max(main.starlink, charted));
  if (state === "few" && s.chartRefused) return { state: "unknown", chart: null };
  const chart = gaps && state !== named ? { connected: charted, asOf: gaps.asOf } : null;
  return { state, chart };
}

/** No line of Alaska's chart for these types lists an aircraft as pending. */
const noneCharted = (s: ContentStats, families: readonly string[]) =>
  (s.chartTypes?.types ?? []).every((t) => !families.includes(t.family) || t.connected === t.total);

const partnerFamilies = (label: string) =>
  AIRLINES.AS.programmePartners?.partners.find((p) => p.label === label)?.families ?? [];

/** "All", or how many: Alaska's chart can hold a new E175 as pending that our
 * list doesn't have yet. */
function regionalLead(s: ContentStats): string {
  const ours = regional(s);
  if (!complete(ours)) return `${pct(ours.starlink, ours.total)} of`;
  if (noneCharted(s, ["E175"])) return "All";
  const chart = s.chartTypes?.types.find((t) => t.family === "E175");
  return chart ? `${fmt(chart.connected)} of ${fmt(chart.total)}` : "All";
}

/** The fleets that are finished, in the words a traveller knows them by: whole
 * on our list, with nothing pending on Alaska's chart where there is one. */
function finishedFleets(s: ContentStats): string[] {
  return [
    ...(complete(regional(s)) && noneCharted(s, ["E175"]) ? ["every regional E175"] : []),
    ...(s.partners ?? [])
      .filter((p) => complete(p) && noneCharted(s, partnerFamilies(p.label)))
      .map((p) => `every ${p.label.replace(" & ", " and ")}`),
  ];
}

/** Whether there is a count and a date for the page to open with. Gated on
 * the H1's own headline, chart included: an H1 giving Alaska's figure always
 * has a line under it, even where our ratio has none. */
const canOpen = (s: ContentStats) =>
  Boolean(s.asOf && homeHeadline(AIRLINES.AS, s.starlinkCount, s.totalCount, s.airlineCount));

/**
 * The opening by aircraft type, which is what a traveller can act on: under
 * the two counts alone, readers took a 737-900 for nearly even odds.
 *
 * "Every" holds only for a type that is whole on Alaska's chart and on our
 * fleet list: a chart is up to a month behind a new aircraft, and our list can
 * lack one the chart has as pending. If any regional or Hawaiian type falls
 * short, or most of the chart's 737s are no longer without it, this is null
 * and the counts open the page, so no type goes missing without a word.
 */
function openingByType(s: ContentStats): string | null {
  if (!canOpen(s) || !s.chartTypes) return null;
  const { asOf, types } = s.chartTypes;
  const regionals = types.filter((t) => t.segment === "express");
  const partners = types
    .filter((t) => t.segment === "partner")
    .sort((a, b) => b.total - a.total || a.family.localeCompare(b.family));
  const whole = [...regionals, ...partners].every(
    (t) =>
      complete({ starlink: t.connected, total: t.total }) &&
      complete({ starlink: t.ours.equipped, total: t.ours.total })
  );
  if (regionals.length === 0 || !whole) return null;
  const jets = types.filter((t) => t.family.startsWith("B737"));
  // A tail we name counts too, where the chart is behind it.
  const fitted = jets.reduce((n, t) => n + Math.max(t.connected, t.ours.equipped), 0);
  const total = jets.reduce((n, t) => n + t.total, 0);
  if (!few(fitted, total)) return null;
  const named = (ts: typeof types) => listed(ts.map((t) => chartTypeName(t.family)));
  // "Every" twice: "every regional E175, Hawaiian A330 and A321neo" left
  // readers unsure whose the A321neo was.
  const planes = [
    `every regional ${named(regionals)}`,
    ...(partners.length > 0 ? [`every Hawaiian ${named(partners)}`] : []),
  ].join(" and ");
  return `As of ${longSourceDate(asOf)}, ${planes} has Starlink, by Alaska's count. Most 737s don't yet.`;
}

/**
 * The H1's count said in full and dated: where Alaska's chart counts more than
 * we name, the H1 gives it and this opens with it, then gives our count as
 * what it is; else our count, and what part of it is known only by aircraft
 * type.
 */
function countSentences(s: ContentStats): string {
  const noun = s.noun ?? "Alaska aircraft";
  // What the type rules settle: Alaska's own E175s (alaskaTypeToWifi) and
  // the partner's by-type jets. The rest are named tail by tail.
  const byType = [
    ...(regional(s).starlink > 0 ? [`${fmt(regional(s).starlink)} Alaska regional E175s`] : []),
    ...(s.partners ?? [])
      .filter((p) => p.starlink > 0 && partnerIsByType(AIRLINES.AS, p.label))
      .map((p) => `${fmt(p.starlink)} ${p.label}`),
  ];
  const share = statsParts(AIRLINES.AS, s) ? "" : ` (${pct(s.starlinkCount, s.totalCount)})`;
  const parts = byType.length
    ? `, including ${byType.join(" and ")} counted by aircraft type, not checked plane by plane`
    : "";
  const lead = leadCount(s).own;
  if (lead) {
    const theirs = `As of ${longSourceDate(lead.asOf)}, Alaska's own count is ${fmt(lead.connected)} of ${fmt(lead.total)} ${noun} with Starlink Wi-Fi.`;
    return homeHeadline(AIRLINES.AS, s.starlinkCount, s.totalCount)
      ? `${theirs} As of ${s.asOf}, we count ${fmt(s.starlinkCount)} of the ${fmt(s.totalCount)} on our fleet list${share}${parts}.`
      : theirs;
  }
  return `As of ${s.asOf}, we count ${fmt(s.starlinkCount)} of the ${fmt(s.totalCount)} ${noun} on our fleet list${share} with Starlink Wi-Fi${parts}.`;
}

const ASHero = ({ stats, fleetTypes }: HeroProps) => {
  const types = fleetTypes?.();
  return (
    <RolloutPanel
      stats={stats}
      airline={AIRLINES.AS}
      noun={stats.noun ?? "Alaska aircraft"}
      segments={[
        { label: "Regional E175s", n: regional(stats).starlink, total: regional(stats).total },
        { label: "Mainline", n: mainline(stats).starlink, total: mainline(stats).total },
        ...(stats.partners ?? []).map((p) => ({
          label: p.label,
          n: p.starlink,
          total: p.total,
          byType: partnerIsByType(AIRLINES.AS, p.label),
        })),
      ]}
    >
      {types && (
        // Without a chart to say so, "not yet" would claim more than we know:
        // Alaska counts aircraft that no source names by tail.
        <TypeShareList
          families={types.families}
          typeLinks={new Map(types.typeLinks.map((l) => [l.family, l]))}
          notYetLabel="None named by tail yet"
          linkNotYet
          airlineCounts={types.airlineCounts}
          chart={
            stats.chartTypes && {
              owner: AIRLINES.AS.shortName,
              connected: new Map(stats.chartTypes.types.map((t) => [t.family, t.connected])),
            }
          }
        />
      )}
    </RolloutPanel>
  );
};

/** "All 93 regional E175s" once a group is finished, "12 of 254 mainline jets" before. */
const share = (n: number, total: number, what: string, lead = false) => (
  <>
    {n === total && total > 0 ? (
      <>
        {lead ? "All" : "all"} <StatInline n={n} />
      </>
    ) : (
      <>
        <StatInline n={n} /> of {fmt(total)}
      </>
    )}{" "}
    {what}
  </>
);

const whichPlanes = (s: ContentStats) => (
  <p>
    {share(
      regional(s).starlink,
      regional(s).total,
      noneCharted(s, ["E175"]) ? "regional E175s" : "regional E175s on our list",
      true
    )}
    {s.partners?.length ? ", " : " and "}
    {share(mainline(s).starlink, mainline(s).total, "mainline jets")}
    {(s.partners ?? []).map((p) => (
      <span key={p.label}>
        {" "}
        and {share(p.starlink, p.total, `${p.label.replace(" & ", " and ")} jets`)}, which also fly
        Alaska flight numbers
      </span>
    ))}
    {statsParts(AIRLINES.AS, s)
      ? `. The Alaska figures count the tails we can name; the Hawaiian jets are ${BY_TYPE_METHOD}.`
      : ", counting the tails we can name."}{" "}
    Mainline installs started with the 737 MAX 8. {chartMainline(s)}The{" "}
    <a href="/fleet" className={LINK}>
      fleet page
    </a>{" "}
    shows Alaska's own count for each type.
  </p>
);

export const content: AirlineContent = {
  headerStats: [],

  // Which planes have it, where both lists bear that out; else the counts.
  opening: (s) => (canOpen(s) ? (openingByType(s) ?? countSentences(s)) : null),

  openingCounts: (s) => (openingByType(s) ? countSentences(s) : null),

  // "Atmos Rewards" with "Whole fleet" wraps at 360 px, where the answer
  // sentence already runs eight rows; the menu's own word keeps it one row.
  openingNote: (_s, site) => freeAndFleetNote(site, "Fleet"),

  // Is it there, and which planes, in two sentences. Who it is free for is
  // the note's, one line up at every width: said here too, a phone would read
  // it on both sides of the form and a laptop on two lines running. No count:
  // the panel below gives ours beside Alaska's. Where the opening already says
  // which planes, only the first of the two.
  intro: (s) => {
    const replacing = "Alaska Airlines is replacing its paid Intelsat Wi-Fi with Starlink.";
    if (openingByType(s)) return replacing;
    const done = finishedFleets(s);
    const { state, chart } = mainlineProgress(s);
    const byChart = chart ? ", by Alaska's own count" : "";
    const rest = {
      all: "",
      unknown: "mainline jets are still being fitted",
      few: "most mainline jets don't yet",
      half: `about half the mainline jets do too${byChart}`,
      most: `so do most mainline jets${byChart}`,
    }[state];
    return (
      <>
        {replacing}{" "}
        {done.length > 0 ? (
          <>
            {done.join(" and ").replace(/^e/, "E")} has it{rest ? `; ${rest}` : ""}.
          </>
        ) : (
          <>It started with the regional E175s.</>
        )}
      </>
    );
  },

  flightFormNote: (
    <>Flying Hawaiian? Its flights carry AS numbers now, so this check answers them too.</>
  ),

  homeRouteSearch: { origin: "SEA", destination: "SAN" },

  Hero: ASHero,

  planesAnswer: whichPlanes,

  answers: [
    {
      q: "Does Alaska Airlines have Starlink?",
      // The panel above gives the count; the structured answer keeps it.
      a: () => <p>Yes. {fleetTargetSentence("AS", "Alaska")}</p>,
      ld: (s) => {
        const noun = s.noun ?? "Alaska aircraft";
        // Over a by-type partner's aircraft too: the parts, and no share.
        const parts = statsParts(AIRLINES.AS, s);
        const named = `${fmt(s.starlinkCount)} of ${fmt(s.totalCount)} ${noun}${parts ? "" : ` (${pct(s.starlinkCount, s.totalCount)})`}`;
        const thatIs = parts ? ` That is ${parts.text}.` : "";
        const dated = s.asOf ? ` as of ${s.asOf}` : "";
        const chart = s.airlineCount;
        const own = chart ? `${fmt(chart.connected)} of ${fmt(chart.total)} ${noun}` : "";
        const counts = !chart
          ? `${named} have Starlink Wi-Fi${dated}.${thatIs}`
          : parts
            ? `By Alaska's own count ${ownCountAsOf(chart)}, ${own} have Starlink Wi-Fi. This site counts ${fmt(s.starlinkCount)} of them${dated}, out of ${fmt(s.totalCount)} on its fleet list: ${parts.text}.`
            : `By Alaska's own count ${ownCountAsOf(chart)}, ${own} have Starlink Wi-Fi. This site can name ${fmt(s.starlinkCount)} of them by tail${dated}, out of ${fmt(s.totalCount)} on its fleet list.`;
        return `Yes. ${counts} ${fleetTargetSentence("AS", "Alaska")}`;
      },
    },
    {
      q: "Which Alaska planes have Starlink?",
      a: whichPlanes,
    },
    {
      q: "Is Alaska's Starlink Wi-Fi free?",
      a: () => <p>Yes, for Atmos Rewards members, and joining is free. T-Mobile sponsors it.</p>,
    },
    {
      q: "Do all Alaska flights have Starlink?",
      a: (s) => {
        const { state, chart } = mainlineProgress(s);
        const main = mainline(s);
        const named = `${fmt(main.starlink)} of ${fmt(main.total)}`;
        const howMany = state === "most" ? "most of them" : "about half of them";
        const soCheck =
          state === "most"
            ? "so check your flight: some 737 flights still don't"
            : "so check your flight: a 737 may or may not have it yet";
        return (
          <p>
            No. {regionalLead(s)}{" "}
            {state === "few" ? (
              <>
                regional E175s have it, but we can name only {fmt(main.starlink)} of{" "}
                {fmt(main.total)} mainline aircraft with it, so most 737 flights don't yet.
              </>
            ) : state === "unknown" ? (
              main.total === 0 ? (
                "regional E175s have it, but mainline jets are still being fitted, so check your flight."
              ) : (
                `regional E175s have it, and we can name ${named} mainline aircraft with it. Alaska's chart on file is too old or unreadable to say how many more have it, so check your flight: a 737 may or may not have it yet.`
              )
            ) : state === "all" ? (
              `regional E175s have it, and so do all ${fmt(main.total)} mainline aircraft on our list. Hawaiian's Boeing 717s, which fly the short interisland hops, have no Wi-Fi.`
            ) : chart ? (
              `regional E175s have it, and Alaska's own chart counts ${fmt(chart.connected)} mainline jets with it ${ownCountAsOf(chart)}, ${howMany}. It doesn't say which, and we can name only ${named} by tail, ${soCheck}.`
            ) : (
              `regional E175s have it, and we can name ${named} mainline aircraft with it, ${howMany}, ${soCheck}.`
            )}
          </p>
        );
      },
    },
    {
      q: "How do I know if my Alaska flight has Starlink?",
      a: () => (
        <p>
          Enter your flight number and date in the{" "}
          <a href="/check-flight" className={LINK}>
            flight check
          </a>
          . Once we see the aircraft on your flight, usually a day or two out, the answer is for
          that plane: yes for a regional E175, and likely yes for a mainline plane on our Starlink
          list. That plane is only planned while the flight is 12 hours or more away, because Alaska
          often swaps it. Alaska doesn't say which of its other planes have it, so for those you get
          its count for the type.
        </p>
      ),
    },
    {
      q: "What about Hawaiian Airlines flights?",
      a: () => (
        <p>
          Hawaiian's A330s and A321neos all have Starlink, so every Hawaiian flight on one of them
          has it. Its Boeing 717s, which fly the short interisland hops, have no Wi-Fi. Hawaiian
          flights now carry AS numbers: enter the AS number on your booking in the{" "}
          <a href="/check-flight" className={LINK}>
            flight check
          </a>{" "}
          here. See{" "}
          <a href="/fleet" className={LINK}>
            Hawaiian's aircraft
          </a>
          .
        </p>
      ),
    },
  ],

  // Horizon and SkyWest both operate AS regional E175s — badge the row's real
  // operator, never a hardcoded one.
  rowBadge: (p) =>
    p.fleet === "horizon" ? p.OperatedBy?.replace(/ Air(lines)?$/, "") || "Regional" : null,

  // Hawaiian-operated tails live in HA's roster, so their chips would always be empty.
  subfleetFilters: AIRLINES.AS.subfleets
    .filter((sf) => sf.key !== "hawaiian_metal" && sf.key !== "hawaiian_interisland")
    // The chip appends its own "(count)", so the label drops the registry's type note.
    .map((sf) => ({ key: sf.key, label: sf.label.replace(/\s*\(.*\)$/, "") })),

  faq: [
    {
      title: "Flying Alaska",
      items: [
        {
          q: "Do Horizon Air and SkyWest regional flights have Starlink?",
          a: (s) => {
            const { starlink, total } = regional(s);
            return (
              <p>
                Yes.{" "}
                {starlink === total && total > 0 ? (
                  <>
                    All {fmt(total)} of Alaska's E175s, flown by Horizon Air and SkyWest, have
                    Starlink.
                  </>
                ) : (
                  <>
                    {fmt(starlink)} of Alaska's {fmt(total)} E175s, flown by Horizon Air and
                    SkyWest, have Starlink.
                  </>
                )}{" "}
                They were Alaska's first to get it.
              </p>
            );
          },
        },
      ],
    },
    {
      title: "About this data",
      items: [
        {
          q: "Why can this count differ from Alaska's own percentage?",
          a: (s) => (
            <p>
              Alaska counts by aircraft type and names no aircraft; we count the tails we can name.
              So Alaska's figure runs ahead of ours whenever it connects an aircraft that we haven't
              named yet. Both count the same fleets, Hawaiian's A321neos and A330s included, and
              both count those by aircraft type.{" "}
              {s.chartTypes?.types.every((t) => t.family !== "B737-700") &&
                "Alaska's list leaves out the 737-700s, which stay on our fleet list as not having Starlink. "}
              Our list can also differ from Alaska's by an aircraft or two in a type, and we round
              shares down. The{" "}
              <a href="/fleet" className={LINK}>
                fleet page
              </a>{" "}
              shows both counts for each type, and the{" "}
              <a href="/timeline" className={LINK}>
                rollout timeline
              </a>{" "}
              lists each dated reading of Alaska's chart.
            </p>
          ),
        },
        {
          q: "How is this data collected?",
          a: () => (
            <p>
              The fleet roster comes from public aviation data. Starlink status comes from Alaska's
              own rollout tracker, by aircraft type, and from community reports of single aircraft.
              The{" "}
              <a href="/methodology" className={LINK}>
                methodology page
              </a>{" "}
              has the details.
            </p>
          ),
        },
      ],
    },
  ],
};
