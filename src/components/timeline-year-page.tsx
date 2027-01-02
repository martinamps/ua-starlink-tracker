import type React from "react";
import type { SiteConfig } from "../airlines/registry";
import { siteAirline } from "../airlines/registry";
import type { TimelineMilestone, TimelineSource } from "../airlines/rollout-facts";
import type { RolloutTargetDef } from "../airlines/targets";
import {
  STAND,
  STANDS_ACROSS,
  YEAR_DATA_ID,
  type YearViewData,
  chartPlace,
  noteOn,
  planePath,
  standsPath,
  yearLine,
} from "../client/year-view";
import type { DeadlineStanding } from "../utils/install-rate";
import {
  type YearAccount,
  type YearFirst,
  type YearMonth,
  type YearType,
  dayAt,
  sum,
} from "../utils/year-account";
import { scriptSafeJson } from "./faq";
import type { Link } from "./layout";
import {
  ClientScriptTag,
  DataTable,
  LINK,
  PageHeader,
  PageShell,
  SECTION_WIDE,
  Section,
  StatInline,
  Td,
  Th,
  buttonClass,
} from "./layout";
import { tailHref } from "./tail-link";
import { stoodAtDeadline } from "./target-words";
import { fmt, longSourceDate, monthDay, shortDate } from "./ui/format";

export const yearPath = (year: number) => `/timeline/${year}`;

/** The link to a year page from its neighbours. */
export const yearLinkLabel = (year: number) => `${year}, plane by plane`;

const plural = (n: number, one: string) => `${fmt(n)} ${one}${n === 1 ? "" : "s"}`;
/** "one of them", "12 of them". */
const ofThem = (n: number) => `${n === 1 ? "one" : fmt(n)} of them`;
const listWords = (words: string[]) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

/** The last frame's day, "Dec 26, 2026": the count's own date, as the counter
 * gives it. The data's stamp stands still while one source is quiet, and the
 * count doesn't. */
export const yearDay = (a: YearAccount) => shortDate(dayAt(a.year, a.last));

/** "ended it with 812", "had 803 by Dec 26, 2026". */
const countNow = (a: YearAccount) =>
  a.basis === "live" ? `had ${fmt(a.count)} by ${yearDay(a)}` : `ended it with ${fmt(a.count)}`;

/** "803 of the 1,616 United planes in the rollout": the total leaves out types
 * that aren't in it, so it is never called the airline's fleet. */
const ofRollout = (n: number, fleet: number, airline: string) =>
  `${fmt(n)} of the ${fmt(fleet)} ${airline} planes in the rollout`;

/** The page's one sentence: its meta description and its share picture's. */
export function yearLead(a: YearAccount, airline: string): string {
  return `${airline} began ${a.year} with ${fmt(sum(a.start))} Starlink planes and ${countNow(a)}, by our count. Watch each one join, day by day and type by type.`;
}

export const yearTitle = (a: YearAccount, airline: string) =>
  `${airline}'s Starlink Year ${a.year}: ${fmt(sum(a.start))} to ${fmt(a.count)} Planes`;

const firstName = (f: YearFirst, a: YearAccount) => {
  const wide = f.body === "widebody" && a.firsts.find((x) => x.body === "widebody") === f;
  return wide ? `the first widebody on our list, a ${f.name}` : `the first ${f.name}`;
};

/** What the play-back says as it goes, and the days it stands on. */
export function yearNotes(a: YearAccount, airline: string): YearViewData["notes"] {
  const on = (at: number) => monthDay(dayAt(a.year, at));
  const said = new Map<number, string[]>();
  const holds = new Set([0, ...a.gaps.map((g) => g.from)]);
  const say = (at: number, text: string) => said.set(at, [...(said.get(at) ?? []), text]);

  say(
    0,
    `${on(0)}: the year begins with ${plural(a.start.regional, "regional jet")} and ${plural(a.start.mainline, "mainline jet")}.`
  );
  for (const at of new Set(a.firsts.map((f) => f.at))) {
    const names = a.firsts.filter((f) => f.at === at).map((f) => firstName(f, a));
    say(at, `${on(at)}: ${listWords(names)}.`);
  }
  for (const g of a.gaps) {
    say(
      g.from,
      `${on(g.from)} to ${on(g.to)}: with the community spreadsheet unread, these counts run low.`
    );
    // What came in late can be the very planes that made the crossing.
    const late = g.listed > 1 ? `${plural(g.listed, "plane")} join the list at once` : "";
    if (late && a.crossed !== g.to) say(g.to, `${on(g.to)}: ${late}.`);
    else if (late) say(g.to, `${on(g.to)}: ${late}, and mainline jets pass regional jets.`);
  }
  if (a.crossed !== null && !a.gaps.some((g) => g.to === a.crossed && g.listed > 1)) {
    say(a.crossed, `${on(a.crossed)}: mainline jets pass regional jets.`);
  }
  const end =
    a.fleet === null
      ? `${fmt(a.drawn)} ${airline} planes on the list.`
      : `${ofRollout(a.drawn, a.fleet, airline)}.`;
  said.set(a.last, [`${on(a.last)}: ${end}`]);
  return [...said]
    .sort(([x], [y]) => x - y)
    .map(([at, words]) => [at, words.join(" "), holds.has(at) ? 0 : 1]);
}

const BODIES = [
  { body: "regional", label: "Regional jets", column: "left" },
  { body: "widebody", label: "Mainline widebodies", column: "left" },
  { body: "narrowbody", label: "Mainline narrowbodies", column: "right" },
] as const;

/** Types with a lit plane, in the order they joined, the bigger first. */
const litTypes = (a: YearAccount, body: YearType["body"]) =>
  a.types
    .filter((t) => t.body === body && t.planes.length > 0)
    .sort(
      (x, y) => (x.planes[0]?.at ?? 0) - (y.planes[0]?.at ?? 0) || y.planes.length - x.planes.length
    );

/** Every block the page draws, the regional ones first. */
export const yearBlocks = (a: YearAccount) =>
  BODIES.map((g) => ({
    ...g,
    types: litTypes(a, g.body),
    none: a.types
      .filter((t) => t.body === g.body && t.planes.length === 0)
      .sort((x, y) => y.total - x.total),
  })).filter((g) => g.types.length + g.none.length > 0);

export function yearViewData(a: YearAccount, airline: string): YearViewData {
  return {
    year: a.year,
    last: a.last,
    days: a.days,
    types: yearBlocks(a)
      .flatMap((g) => g.types)
      .map((t) => ({
        name: t.name,
        body: t.body,
        start: t.atStart,
        tails: t.planes.map((p) => p.tail).join(" "),
        at: t.planes.slice(t.atStart).map((p) => p.at),
      })),
    notes: yearNotes(a, airline),
  };
}

const FILLS = [
  ["regional", "var(--year-regional)", 0.86],
  ["regional-start", "var(--year-regional-start)", 0.86],
  ["regional-none", "var(--year-none)", 0.86],
  ["mainline", "var(--year-mainline)", 1],
  ["mainline-start", "var(--year-mainline-start)", 1],
  ["mainline-none", "var(--year-none)", 1],
] as const;
const fillOf = (body: YearType["body"], state: "" | "-start" | "-none") =>
  `url(#year-${body === "regional" ? "regional" : "mainline"}${state})`;

/** One tile per kind of plane: a block is two or three rectangles of tiles,
 * not a shape per plane, so 1,600 planes weigh a few kilobytes. */
const PlaneTiles = () => (
  <svg width="0" height="0" className="absolute" aria-hidden="true">
    <defs>
      {FILLS.map(([name, color, scale]) => (
        <pattern
          key={name}
          id={`year-${name}`}
          width={STAND}
          height={STAND}
          patternUnits="userSpaceOnUse"
        >
          <path
            d={planePath}
            style={{ fill: color }}
            transform={`translate(${((1 - scale) * STAND) / 2} ${((1 - scale) * STAND) / 2}) scale(${scale})`}
          />
        </pattern>
      ))}
    </defs>
  </svg>
);

function Stands({
  body,
  start = 0,
  lit = 0,
  total,
  index,
}: {
  body: YearType["body"];
  start?: number;
  lit?: number;
  total: number;
  index?: number;
}) {
  const across = STANDS_ACROSS[body];
  return (
    <svg
      viewBox={`0 0 ${across * STAND} ${Math.ceil(total / across) * STAND}`}
      className="block w-full"
      aria-hidden="true"
      {...(index === undefined ? {} : { "data-type": index, "data-total": total })}
    >
      <path d={standsPath(0, start, across)} style={{ fill: fillOf(body, "-start") }} />
      <path d={standsPath(start, lit, across)} style={{ fill: fillOf(body, "") }} />
      <path d={standsPath(lit, total, across)} style={{ fill: fillOf(body, "-none") }} />
    </svg>
  );
}

function LegendPlanes({ state, children }: { state: "" | "-start" | "-none"; children: string }) {
  const bodies =
    state === "-none" ? (["narrowbody"] as const) : (["regional", "narrowbody"] as const);
  return (
    <li className="flex items-center gap-1.5">
      <svg
        viewBox={`0 0 ${bodies.length * STAND} ${STAND}`}
        className={state === "-none" ? "h-4 w-4" : "h-4 w-8"}
        aria-hidden="true"
      >
        {bodies.map((body, i) => (
          <rect
            key={body}
            x={i * STAND}
            width={STAND}
            height={STAND}
            style={{ fill: fillOf(body, state) }}
          />
        ))}
      </svg>
      {children}
    </li>
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function YearChart({ a, data }: { a: YearAccount; data: YearViewData }) {
  const max = Math.max(a.end.regional, a.end.mainline, 1) * 1.06;
  const lines = (["regional", "mainline"] as const).map((side) => ({
    side,
    d: yearLine(
      data.types.filter((t) => (t.body === "regional") === (side === "regional")),
      a.last,
      max
    ),
  }));
  const steps: number[] = [];
  const step = max > 300 ? 200 : 100;
  for (let n = step; n < max; n += step) steps.push(n);
  const drawing = (
    <svg
      viewBox={`0 0 ${a.days - 1} 100`}
      preserveAspectRatio="none"
      className="absolute inset-0 h-full w-full overflow-visible"
      aria-hidden="true"
    >
      {lines.map((l) => (
        <path key={l.side} d={l.d} className={`year-line year-${l.side}`} />
      ))}
    </svg>
  );
  return (
    <div className="year-track relative">
      <div
        className="js-year-chart year-chart relative"
        role="img"
        aria-label={`Regional jets with Starlink, ${fmt(a.start.regional)} to ${fmt(a.end.regional)}; mainline jets, ${fmt(a.start.mainline)} to ${fmt(a.end.mainline)}, over ${a.year}.`}
      >
        {steps.map((n) => (
          <span
            key={n}
            aria-hidden="true"
            className="year-step text-muted tabular-nums"
            style={{ top: chartPlace(max - n, max) }}
          >
            {fmt(n)}
          </span>
        ))}
        <div className="absolute inset-0 opacity-30">{drawing}</div>
        <div className="year-past absolute inset-0">{drawing}</div>
        <span className="js-year-head year-head" aria-hidden="true" />
      </div>
      <input
        type="range"
        className="js-year-scrub year-scrub year-control"
        style={{ "--reach": a.last / (a.days - 1) } as React.CSSProperties}
        min={0}
        max={a.last}
        step={1}
        defaultValue={a.last}
        aria-label={`Day of ${a.year}`}
      />
      <div className="year-months relative text-xs text-muted" aria-hidden="true">
        {MONTHS.map((m, i) => (
          <span
            key={m}
            style={{
              left: chartPlace(
                (Date.UTC(a.year, i, 1) - Date.UTC(a.year, 0, 1)) / 86_400_000,
                a.days - 1
              ),
            }}
          >
            {m.slice(0, 1)}
            <span className="hidden sm:inline">{m.slice(1)}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

function YearView({ a, airline }: { a: YearAccount; airline: string }) {
  const data = yearViewData(a, airline);
  const groups = yearBlocks(a);
  let index = 0;
  const drawn = groups.map((g) => ({ ...g, blocks: g.types.map((t) => ({ t, i: index++ })) }));
  return (
    <section
      id="play"
      aria-label={`${airline}'s Starlink planes through ${a.year}`}
      className={`js-year year-view ${SECTION_WIDE}`}
      style={{ "--at": a.last / (a.days - 1) } as React.CSSProperties}
    >
      <PlaneTiles />
      <div className="year-bar">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button
            type="button"
            className={`js-year-play year-control ${buttonClass("primary", "sm")} min-h-11 min-w-28 whitespace-nowrap`}
          >
            <span aria-hidden="true" className="js-year-glyph mr-2 inline-block w-4 text-center">
              ▶
            </span>
            <span className="js-year-label">Play</span>
            <span className="sr-only"> the year, plane by plane</span>
          </button>{" "}
          <p className="flex flex-wrap items-baseline gap-x-2 leading-none">
            <span className="js-year-count font-display text-4xl text-primary tabular-nums">
              {fmt(a.drawn)}
            </span>{" "}
            <span className="text-sm text-secondary">
              planes,{" "}
              <span className="js-year-date tabular-nums">{shortDate(dayAt(a.year, a.last))}</span>
            </span>
          </p>{" "}
          <ul className="flex flex-wrap gap-x-4 text-sm text-secondary sm:ml-auto">
            <li>
              <span className="year-key year-regional" aria-hidden="true" /> Regional{" "}
              <strong className="js-year-regional text-primary tabular-nums">
                {fmt(a.end.regional)}
              </strong>
            </li>{" "}
            <li>
              <span className="year-key year-mainline" aria-hidden="true" /> Mainline{" "}
              <strong className="js-year-mainline text-primary tabular-nums">
                {fmt(a.end.mainline)}
              </strong>
            </li>
          </ul>
        </div>{" "}
        <YearChart a={a} data={data} />{" "}
        <p className="js-year-note year-note text-sm text-primary">{noteOn(data.notes, a.last)}</p>
        <span className="js-year-status sr-only" aria-live="polite" />
      </div>{" "}
      <ul className="mb-4 flex flex-wrap gap-x-5 gap-y-1 text-xs text-secondary">
        <LegendPlanes state="-start">{`On the list on ${monthDay(dayAt(a.year, 0))}`}</LegendPlanes>{" "}
        <LegendPlanes state="">{`Joined in ${a.year}`}</LegendPlanes>{" "}
        <LegendPlanes state="-none">No Starlink yet</LegendPlanes>
      </ul>{" "}
      <div className="js-year-ramp year-ramp grid gap-x-10 md:grid-cols-2">
        {(["left", "right"] as const).map((column) => (
          <div key={column}>
            {drawn
              .filter((g) => g.column === column)
              .map((g) => (
                <div key={g.body} className="mb-6">
                  <h2 className="font-display text-lg text-primary">{g.label}</h2>
                  {g.blocks.map(({ t, i }) => (
                    <div key={t.family} className="mt-2">
                      <p className="mb-1 flex justify-between gap-3 text-xs text-secondary">
                        <span className="text-primary">{t.name}</span>{" "}
                        <span className="tabular-nums">
                          <span className="js-year-lit">{fmt(t.planes.length)}</span> of{" "}
                          {fmt(t.total)}
                        </span>
                      </p>
                      <Stands
                        body={t.body}
                        start={t.atStart}
                        lit={t.planes.length}
                        total={t.total}
                        index={i}
                      />
                    </div>
                  ))}
                  {g.none.length > 0 && (
                    <div className="mt-2">
                      <p className="mb-1 flex justify-between gap-3 text-xs text-secondary">
                        <span>None yet: {listWords(g.none.map((t) => t.name))}</span>{" "}
                        <span className="shrink-0 tabular-nums">
                          0 of {fmt(g.none.reduce((n, t) => n + t.total, 0))}
                        </span>
                      </p>
                      <Stands body={g.body} total={g.none.reduce((n, t) => n + t.total, 0)} />
                    </div>
                  )}
                </div>
              ))}
          </div>
        ))}
      </div>{" "}
      <div className="js-year-sky year-sky" aria-hidden="true" />
      <p className="js-year-tip year-tip text-xs text-primary" hidden />
      <script
        type="application/json"
        id={YEAR_DATA_ID}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: escaped by scriptSafeJson
        dangerouslySetInnerHTML={{ __html: scriptSafeJson(data) }}
      />
    </section>
  );
}

const SourceLink = ({ source }: { source: TimelineSource }) => (
  <a
    href={source.url}
    target="_blank"
    rel="noopener noreferrer"
    className="text-xs text-muted underline decoration-dotted underline-offset-2 hover:text-accent"
  >
    {source.label}
  </a>
);

/** The airline's stated count for the year's end, and where ours stood on it
 * once the year is over (install-rate.ts standingOn). */
export interface YearTarget {
  target: RolloutTargetDef;
  targetCount: number;
  atEnd: DeadlineStanding | null;
}

interface YearPageProps {
  site: SiteConfig;
  account: YearAccount;
  target: YearTarget | null;
  /** The airline's own day for its first widebody flight. */
  widebody: TimelineMilestone | null;
  /** Finished months with a page of their own. */
  accountMonths: string[];
  pageLinks?: Link[];
  currentPath?: string;
}

const monthName = (month: string) => longSourceDate(month).split(" ")[0] as string;
const monthLabel = (m: YearMonth) => monthName(m.month);

export default function TimelineYearPage({
  site,
  account: a,
  target,
  widebody,
  accountMonths,
  pageLinks,
  currentPath,
}: YearPageProps) {
  const cfg = siteAirline(site);
  const airline = cfg.shortName;
  const live = a.basis === "live";
  const excluded =
    cfg.programExclusions?.reason === "not_in_programme" ? cfg.programExclusions : null;
  const on = (at: number) => monthDay(dayAt(a.year, at));
  const relisted = a.relisted.reduce((n, m) => n + m.planes, 0);
  const Tail = ({ tail }: { tail: string }) => {
    const href = tailHref(site, tail, cfg.code);
    return href ? (
      <a href={href} className={LINK}>
        {tail}
      </a>
    ) : (
      <>{tail}</>
    );
  };
  const wide = a.firsts.find((f) => f.body === "widebody");
  const startMainline = a.types.flatMap((t) =>
    t.body === "regional" ? [] : t.planes.slice(0, t.atStart).map((p) => ({ ...p, name: t.name }))
  );
  const crossGap = a.gaps.find(
    (g) => a.crossed !== null && a.crossed > g.from && a.crossed <= g.to
  );
  const stood =
    target?.atEnd &&
    stoodAtDeadline(
      {
        target: target.target,
        targetCount: target.targetCount,
        derived: false,
        over: true,
        atDeadline: target.atEnd,
      },
      airline
    );
  const side = (regional: boolean) => {
    const types = a.types.filter((t) => (t.body === "regional") === regional);
    const lit = types.reduce((n, t) => n + t.planes.length, 0);
    return `${fmt(lit)} of its ${fmt(types.reduce((n, t) => n + t.total, 0))}`;
  };
  const sides = `That is ${side(true)} regional jets and ${side(false)} mainline jets.`;
  const toGo = target ? target.targetCount - a.count : 0;

  const facts: Array<{ when: string; what: string; more: React.ReactNode }> = [
    {
      when: on(0),
      what: `${fmt(sum(a.start))} planes, ${ofThem(a.start.mainline)} mainline`,
      more: (
        <>
          {fmt(a.start.regional)} were regional jets.
          {startMainline.length === 1 && startMainline[0] && (
            <>
              {" "}
              The mainline jet was a {startMainline[0].name}, <Tail tail={startMainline[0].tail} />.
            </>
          )}
        </>
      ),
    },
  ];
  if (widebody) {
    facts.push({
      when: monthDay(widebody.date),
      what: widebody.title,
      more: (
        <>
          {widebody.fact}
          {wide && (
            <>
              {" "}
              The first on our list was <Tail tail={wide.tail} />, a {wide.name}, on {on(wide.at)}.
            </>
          )}{" "}
          <SourceLink source={widebody.source} />
        </>
      ),
    });
  }
  if (a.busiest) {
    const b = a.busiest;
    // A catch-up day credits its month with planes the one before it fitted.
    const late = a.gaps.find((g) => g.listed > 0 && dayAt(a.year, g.to).startsWith(b.month));
    facts.push({
      when: monthLabel(b),
      what: `The busiest month${live ? " so far" : ""}: ${fmt(sum(b.added))} planes`,
      more: `${fmt(b.added.mainline)} mainline and ${fmt(b.added.regional)} regional.${
        b === a.months[0] ? "" : ` January brought ${fmt(sum((a.months[0] as YearMonth).added))}.`
      }${late ? ` ${fmt(late.listed)} of the ${fmt(sum(b.added))} were listed on ${on(late.to)} alone, the first day we could read the community spreadsheet since ${on(late.from)}, so some may belong to the month before.` : ""}`,
    });
  }
  if (a.crossed !== null) {
    facts.push({
      when: on(a.crossed),
      what: "Mainline passed regional",
      more: crossGap
        ? `${plural(crossGap.listed, "plane")} joined our list that day, some of them weeks late, so the real day may have come a little earlier.`
        : "From this day on, more mainline jets than regional jets were on the list.",
    });
  }
  facts.push({
    when: on(a.last),
    what: a.fleet === null ? `${fmt(a.count)} planes` : ofRollout(a.count, a.fleet, airline),
    more: target ? (
      <>
        {a.count === a.drawn && a.fleet !== null && `${sides} `}
        {stood
          ? `${stood.charAt(0).toUpperCase()}${stood.slice(1)}. `
          : `${airline} said on ${monthDay(target.target.statedOn)} that it expects ${target.target.countWords} by the end of the year${toGo > 0 ? `. That is at least ${fmt(toGo)} more than our count, which can run behind` : ""}. `}
        {stood && target.target.ownResult && (
          <>
            <SourceLink
              source={{
                label: target.target.ownResult.source.title,
                url: target.target.ownResult.source.url,
                published: target.target.ownResult.statedOn,
              }}
            />{" "}
            · Its target:{" "}
          </>
        )}
        <SourceLink
          source={{
            label: target.target.source.title,
            url: target.target.source.url,
            published: target.target.statedOn,
          }}
        />
      </>
    ) : null,
  });

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader
        eyebrow={<a href="/timeline">Rollout timeline</a>}
        title={`${airline}'s Starlink year: ${a.year}`}
        dek={
          <>
            It began with Starlink on <StatInline n={sum(a.start)} /> planes,{" "}
            {ofThem(a.start.mainline)} mainline.{" "}
            {live ? `By ${yearDay(a)} it was on` : "It ended with"} <StatInline n={a.count} />
            {a.count === a.drawn && `, ${fmt(a.end.mainline)} of them mainline`}, by our count.
          </>
        }
      />
      <YearView a={a} airline={airline} />

      <Section title={`${a.year} in ${facts.length === 5 ? "five" : fmt(facts.length)} facts`}>
        <dl className="divide-y divide-[var(--color-border)]">
          {facts.map((f) => (
            <div
              key={f.what}
              className="grid gap-x-6 gap-y-1 py-4 first:pt-0 last:pb-0 sm:grid-cols-[8rem_1fr]"
            >
              <dt className="text-sm text-muted">{f.when}</dt>
              <dd>
                <p className="font-display text-base text-primary">{f.what}</p>
                <p className="mt-0.5 text-sm text-secondary text-pretty">{f.more}</p>
              </dd>
            </div>
          ))}
        </dl>
        {a.firsts.length > 0 && (
          <div className="mt-4 border-t border-subtle pt-4">
            <h3 className="text-sm text-muted">
              Types that joined in {a.year}, and the first of each
            </h3>
            <ul className="mt-2 grid gap-x-8 gap-y-1 text-sm sm:grid-cols-2">
              {a.firsts.map((f) => (
                <li key={f.tail} className="flex flex-wrap justify-between gap-x-3">
                  <span className="text-primary">{f.name}</span>{" "}
                  <span className="text-secondary tabular-nums">
                    <Tail tail={f.tail} />, {on(f.at)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      <Section title="Month by month" dek="Planes that joined our list in each month.">
        <DataTable>
          <thead>
            <tr>
              <Th>Month</Th>
              <Th numeric>Regional</Th>
              <Th numeric>Mainline</Th>
              <Th numeric>Running total</Th>
            </tr>
          </thead>
          <tbody>
            {a.months.map((m) => (
              <tr key={m.month}>
                <Td className="text-primary">
                  {accountMonths.includes(m.month) ? (
                    <a href={`/timeline/${m.month}`} className={LINK}>
                      {monthLabel(m)}
                    </a>
                  ) : (
                    monthLabel(m)
                  )}
                  {!m.over && <span className="text-muted"> so far</span>}
                </Td>
                <Td numeric label="Regional" className="text-secondary">
                  {fmt(m.added.regional)}
                </Td>
                <Td numeric label="Mainline" className="text-secondary">
                  {fmt(m.added.mainline)}
                </Td>
                <Td numeric label="Running total" className="text-primary">
                  {fmt(sum(m.atEnd))}
                </Td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      </Section>

      <Section title="How to read it">
        <ul className="list-disc space-y-2 pl-5 text-sm text-secondary leading-relaxed text-pretty">
          <li>
            Each plane appears on the day we listed it with Starlink, which can be weeks before or
            after the day its antenna went on.
          </li>
          <li>
            {on(0)} is a copy of our list saved that day. The days after it are drawn from the
            listing dates, so some of them differ by a few planes from the count this site showed
            then.
          </li>
          <li>
            We confirmed most of these planes on {cfg.verifySite}. A few count because the community
            spreadsheet lists them.
          </li>
          {a.gaps.map((g) => (
            <li key={g.from}>
              From {on(g.from)} to {on(g.to)} we could not read the community spreadsheet.
              {g.listed > 0 &&
                ` The ${plural(g.listed, "plane")} listed on ${on(g.to)} include some fitted in the weeks before.`}
            </li>
          ))}
          <li>
            Planes with no Starlink are those in the rollout as it{" "}
            {a.basis === "closed" ? `stood on ${on(a.last)}` : "is today"}, not as it was in
            January.
            {a.basis === "closed" &&
              " Other pages count today's rollout, which changes as planes join or leave the fleet and as we correct our list of it."}
          </li>
          {excluded && (
            <li>
              The {listWords(excluded.families.map((f) => `${f}s`))} are not expected to get
              Starlink, so the count leaves them out.
            </li>
          )}
          {a.left > 0 && (
            <li>
              {plural(a.left, "plane")} on the list on {on(0)}{" "}
              {a.left === 1 ? "is no longer on it and is" : "are no longer on it and are"} not
              drawn.
            </li>
          )}
          {relisted > 0 && (
            <li>
              {plural(relisted, "plane")} on the list on {on(0)}{" "}
              {relisted === 1 ? "has a listing date" : "have listing dates"} from that day or later,
              and {relisted === 1 ? "is" : "are"} drawn from the start here. The{" "}
              <a href="/install-rate" className={LINK}>
                install pace
              </a>{" "}
              page and the file below count {relisted === 1 ? "it" : "them"} in{" "}
              {listWords(a.relisted.map((m) => `${monthName(m.month)} (${fmt(m.planes)})`))}.
            </li>
          )}
          {a.undated > 0 && (
            <li>
              {plural(a.undated, "plane")} with no listing date{" "}
              {a.undated === 1 ? "lights" : "light"} last.
            </li>
          )}
          {a.basis === "readback" && (
            <li>
              {a.count === a.drawn
                ? `We kept no copy of the list from ${on(a.last)}, so it is read back from today's by listing date.`
                : `Our count stood at ${fmt(a.count)} on ${on(a.last)}. The planes are drawn from today's list, read back by listing date, which comes to ${fmt(a.drawn)}.`}
            </li>
          )}
          {live && (
            <li>
              The page follows our count until {on(a.days - 1)}, then stays as it is that night.
            </li>
          )}
        </ul>
        <p className="mt-4 border-t border-subtle pt-4 text-sm text-secondary leading-relaxed text-pretty">
          Sources: the fleet spreadsheet that {airline} enthusiasts keep, our own checks on
          united.com, and Flightradar24 for the fleet.{" "}
          <a href="/methodology" className={LINK}>
            How we count
          </a>
          , and{" "}
          <a href="/data/starlink-tails.csv" className={LINK}>
            every plane with its date
          </a>{" "}
          as a file.
        </p>
      </Section>
      <ClientScriptTag name="year" />
    </PageShell>
  );
}
