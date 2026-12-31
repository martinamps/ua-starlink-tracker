import { Fragment } from "react";
import { aircraftName } from "../../airlines/aircraft-families";
import { formatFactDate } from "../../airlines/rollout-facts";
import type { BodyClass, FleetCarrier, FleetFamily, FleetTail, WifiProvider } from "../../types";
import { Eyebrow, LINK, Section, WRAP_AT_LARGE_TEXT } from "../layout";
import { capitalize, fmt, pct } from "../ui/format";
import { Meter } from "../ui/meter";
import {
  PROVIDER_LABEL,
  PROVIDER_ORDER,
  type ProviderCounts,
  ProviderLegend,
  UNSETTLED_LABEL,
  WIFI_CLASS,
  emptyProviderCounts,
  unsettledCount,
} from "./providers";

/** A family with its own /fleet/{slug} page. */
export interface FleetTypeLink {
  family: string;
  slug: string;
  short: string;
}

/** A type page's own short name wins ("A321neo"), so /fleet and /fleet/{slug} agree. */
export function familyLabel(family: string, typeLinks?: Map<string, FleetTypeLink>): string {
  if (family === "unknown") return "Type not listed";
  return typeLinks?.get(family)?.short ?? aircraftName(family);
}

/**
 * A type's count where its own /fleet/{slug} page leads with the airline's
 * figure rather than the tails named here (app.ts typeAirlineCounts), so the
 * row that links to the page gives the page's number.
 */
export interface AirlineTypeCount {
  count: number;
  /** What the page says it is out of: the airline's own count of the type. */
  total: number;
  /** The airline, as the page attributes the figure: "Alaska". */
  owner: string;
  /** The figure's own date, YYYY-MM-DD. */
  asOf: string;
  /** The airline counts more than the tails listed here, so the page gives
   * no share and neither may the row. */
  rosterShort: boolean;
}

/** A type row's figure: the type page's own where it quotes the airline. */
export function typeRowFigure(
  fam: Pick<FleetFamily, "family" | "starlink" | "total">,
  airlineCounts?: ReadonlyMap<string, AirlineTypeCount>
): { n: number; total: number; per: AirlineTypeCount | null } {
  const own = airlineCounts?.get(fam.family) ?? null;
  return own
    ? { n: Math.min(own.count, own.total), total: own.total, per: own }
    : { n: fam.starlink, total: fam.total, per: null };
}

/** "Alaska's own count, Dec 1, 2026": what a row's figure is, where it is the airline's. */
export function airlineCountWords(per: AirlineTypeCount): string {
  return `${per.owner}'s own count, ${formatFactDate(per.asOf)}`;
}

export function providerCounts(tails: FleetTail[]): ProviderCounts {
  const counts = emptyProviderCounts();
  for (const t of tails) counts[t.provider]++;
  return counts;
}

/**
 * One row of the share-bar family: label, a full-width track filled to the
 * share, and "n/total · pct". With `counts` the fill is stacked by Wi-Fi
 * provider (Starlink first, so its length still reads as the share); without,
 * it is a single Starlink fill. "None" and "not checked" stay bare track.
 */
export function ShareBarRow({
  label,
  href,
  n,
  total,
  counts,
  unsettled = 0,
  labels = PROVIDER_LABEL,
  status,
  per,
}: {
  label: string;
  href?: string;
  n: number;
  total: number;
  counts?: ProviderCounts;
  /** Of `counts.unknown`, the planes our checks have read but no reading
   * settles: in that count, never called "Not checked yet". */
  unsettled?: number;
  /** The page's own words for each provider, so a row names a plane as its
   * square does: "No per-aircraft data" where no check of ours reads one. */
  labels?: Record<WifiProvider, string>;
  /** Replaces the "n/total · pct" figure (types outside the programme). */
  status?: string;
  /** `n` is the airline's own count, not tails named here: the row says
   * whose, and fills in the color of Starlink not known plane by plane. */
  per?: AirlineTypeCount | null;
}) {
  if (per?.rosterShort && !status) {
    status = `${fmt(per.count)} connected, per ${per.owner}`;
  }
  const segments = per
    ? [{ p: "starlink_listed" as const, n }]
    : counts
      ? PROVIDER_ORDER.filter((p) => p !== "none" && p !== "unknown" && counts[p] > 0).map((p) => ({
          p,
          n: counts[p],
        }))
      : [{ p: "starlink" as const, n }];
  const detail = per
    ? airlineCountWords(per)
    : counts
      ? PROVIDER_ORDER.filter((p) => counts[p] > 0)
          .flatMap((p) => {
            if (p !== "unknown" || unsettled <= 0) return [`${fmt(counts[p])} ${labels[p]}`];
            const read = Math.min(unsettled, counts.unknown);
            return [
              ...(counts.unknown > read ? [`${fmt(counts.unknown - read)} ${labels.unknown}`] : []),
              `${fmt(read)} ${capitalize(UNSETTLED_LABEL)}`,
            ];
          })
          .join(", ")
      : "";
  // The spaces between the grid's cells, and after the row, draw nothing but
  // keep the label, the figure and the next row's label apart in the page's
  // plain text ("CRJ55099/104 · 95%E175").
  // The li is a size container, so the grid inside can move the bar to a line
  // of its own when a large browser font leaves the row too narrow for its rem
  // columns: .share-bar-row in src/styles/tailwind.css.
  return (
    <>
      <li className="share-bar-row">
        <div className="share-bar-grid grid grid-cols-[minmax(0,5.5rem)_1fr_7rem] sm:grid-cols-[minmax(0,7rem)_1fr_7rem] items-center gap-3 py-1.5 text-sm">
          {href ? (
            <a
              href={href}
              className="truncate text-secondary underline decoration-subtle underline-offset-4 hover:text-accent transition-colors"
            >
              {label}
            </a>
          ) : (
            <span className="truncate text-secondary">{label}</span>
          )}{" "}
          <Meter
            label={
              status
                ? `${label}: ${status} (${fmt(total)})`
                : `${label}: ${fmt(n)} of ${fmt(total)} with Starlink (${pct(n, total)})${detail ? `. ${detail}` : ""}`
            }
            segments={
              !status && total > 0
                ? segments.map((s) => ({
                    key: s.p,
                    share: s.n / total,
                    className: WIFI_CLASS[s.p],
                  }))
                : []
            }
          />{" "}
          {status ? (
            // Words, not a figure: longer than the 7rem column, so it wraps inside it.
            <span className="text-right font-mono text-xs leading-tight text-muted break-words">
              {status}
            </span>
          ) : (
            <span className="text-right font-mono text-xs text-muted tabular-nums whitespace-nowrap">
              {fmt(n)}/{fmt(total)} ·{" "}
              <span className={n > 0 ? "text-accent" : ""}>{pct(n, total)}</span>
              {per && (
                <>
                  {" "}
                  <span className="block text-[0.7rem] leading-tight">per {per.owner}</span>
                </>
              )}
            </span>
          )}
        </div>
      </li>{" "}
    </>
  );
}

const BODY_GROUPS: Array<{ key: BodyClass; label: string }> = [
  { key: "regional", label: "Regional" },
  { key: "narrowbody", label: "Narrowbody" },
  { key: "widebody", label: "Widebody" },
];

/** "The 737 MAX 9 row gives Alaska's own count (Dec 1, 2026), as its page
 * does": said once under the rows whose figure is the airline's, since the
 * squares further down light only the tails named here. The pages are left out
 * of it where one of the types has none. */
export function airlineRowsNote(
  rows: Array<{ label: string; per: AirlineTypeCount; noPage?: boolean }>
): string | null {
  if (rows.length === 0) return null;
  const names = rows.map((r) => r.label);
  const list =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  const owners = [...new Set(rows.map((r) => r.per.owner))];
  const days = [...new Set(rows.map((r) => formatFactDate(r.per.asOf)))];
  const one = rows.length === 1;
  const pages = rows.some((r) => r.noPage)
    ? ""
    : `, as ${one ? "its type page does" : "their type pages do"}`;
  return `The ${list} ${one ? "row gives" : "rows give"} ${owners.join(" and ")}'s own ${one ? "count" : "counts"} (${days.join(", ")})${pages}. ${owners.join(" and ")} ${owners.length === 1 ? "doesn't" : "don't"} say which aircraft, so the squares further down light only those we name by tail.`;
}

export function TypeBarsSection({
  families,
  typeLinks,
  labels = PROVIDER_LABEL,
  airlineCounts,
}: {
  families: FleetFamily[];
  typeLinks: Map<string, FleetTypeLink>;
  /** The squares' words on this host, so a row and its squares agree. */
  labels?: Record<WifiProvider, string>;
  /** Types whose page, where they have one, leads with the airline's own figure. */
  airlineCounts?: ReadonlyMap<string, AirlineTypeCount>;
}) {
  const known = families.filter((f) => f.family !== "unknown");
  const unlisted = families.find((f) => f.family === "unknown");
  const shown = (f: FleetFamily) => typeRowFigure(f, airlineCounts);
  const byShare = (a: FleetFamily, b: FleetFamily) =>
    shown(b).n / shown(b).total - shown(a).n / shown(a).total || b.total - a.total;
  const perRows = known.flatMap((f) => {
    const { per } = shown(f);
    return per && !f.outsideProgramme
      ? [{ label: familyLabel(f.family, typeLinks), per, noPage: !typeLinks.has(f.family) }]
      : [];
  });
  const note = airlineRowsNote(perRows);
  const unknownLabel = labels.unknown.toLowerCase();
  const emptyTrack = known.some((f) => unsettledCount(f.tails) > 0)
    ? `${unknownLabel}, or ${UNSETTLED_LABEL}`
    : unknownLabel;
  const groups = BODY_GROUPS.map((g) => ({
    ...g,
    families: known.filter((f) => f.body === g.key).sort(byShare),
  })).filter((g) => g.families.length > 0);
  if (groups.length === 0) return null;
  return (
    <Section
      wide
      title="Starlink by aircraft type"
      dek="Other colors show the Wi-Fi the rest have today."
    >
      <ProviderLegend
        className="mb-4"
        providers={["starlink", "viasat", "panasonic", "thales"]}
        after={
          <>
            {perRows.length > 0 && (
              <li className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className={`${WIFI_CLASS.starlink_listed} inline-block w-2.5 h-2.5 rounded-[1px] shrink-0`}
                />
                Starlink, {perRows[0].per.owner}'s own count
              </li>
            )}{" "}
            <li className="text-muted">Empty track: no Wi-Fi or {emptyTrack}</li>
          </>
        }
      />
      {/* One column below lg, so a group is as wide as the panel: an implicit
          column took its widest heading's width, and at large text that ran
          past the panel, and past a 320px phone in the fallback font. */}
      <div className="grid grid-cols-1 gap-x-8 gap-y-6 lg:grid-cols-3">
        {groups.map((g) => {
          const live = g.families.filter((f) => !f.outsideProgramme);
          const total = live.reduce((s, f) => s + shown(f).total, 0);
          const starlink = live.reduce((s, f) => s + shown(f).n, 0);
          return (
            <div key={g.key}>
              <h3
                className={`flex items-baseline justify-between gap-3 border-b border-subtle pb-2 text-sm ${WRAP_AT_LARGE_TEXT}`}
              >
                <span className="min-w-0 font-display text-base text-primary wrap-break-word">
                  {g.label}
                </span>{" "}
                <span className="text-muted tabular-nums">
                  {fmt(starlink)} of {fmt(total)} · {pct(starlink, total)}
                </span>
              </h3>{" "}
              <ul className="mt-1">
                {g.families.map((f) => {
                  const link = typeLinks.get(f.family);
                  const { n, total, per } = shown(f);
                  return (
                    <ShareBarRow
                      key={f.family}
                      label={familyLabel(f.family, typeLinks)}
                      href={link ? `/fleet/${link.slug}` : undefined}
                      n={n}
                      total={total}
                      counts={providerCounts(f.tails)}
                      unsettled={unsettledCount(f.tails)}
                      labels={labels}
                      status={f.outsideProgramme?.label}
                      per={f.outsideProgramme ? null : per}
                    />
                  );
                })}
              </ul>{" "}
            </div>
          );
        })}
      </div>{" "}
      {note && <p className="mt-4 text-xs text-muted text-pretty">{note}</p>}{" "}
      {unlisted && (
        <p className="mt-4 text-xs text-muted">
          {fmt(unlisted.total)} more aircraft have no type on record, {fmt(unlisted.starlink)} of
          them with Starlink.
        </p>
      )}
    </Section>
  );
}

export function CarrierSection({ carriers }: { carriers: FleetCarrier[] }) {
  if (carriers.length === 0) return null;
  const sorted = [...carriers].sort(
    (a, b) =>
      Number(!!a.unattributed) - Number(!!b.unattributed) || b.pct - a.pct || b.total - a.total
  );
  return (
    <Section title="Regional carriers">
      <ul>
        {sorted.map((c) => (
          <ShareBarRow
            key={c.name}
            label={c.unattributed ? "Carrier not on record" : c.name}
            n={c.confirmed}
            total={c.total}
          />
        ))}
      </ul>
    </Section>
  );
}

/**
 * Home's answer to "which planes?": /fleet's own type rows (the same families,
 * labels and links TypeBarsSection draws), cut to the types that have
 * Starlink, with the rest named on one line. Types outside the programme and
 * tails with no type stay on /fleet, as they do in its totals.
 */
export function TypeShareList({
  families,
  typeLinks,
  notYetLabel = "Not yet",
  linkNotYet = false,
  airlineCounts,
  chart,
}: {
  families: FleetFamily[];
  typeLinks: Map<string, FleetTypeLink>;
  /** What a type with no counted aircraft is called. An airline whose own
   * chart counts aircraft we can't name by tail must not say "not yet". */
  notYetLabel?: string;
  /** Link each of those types to its page, where it has one. */
  linkNotYet?: boolean;
  /** /fleet's rows that give the airline's own count. */
  airlineCounts?: ReadonlyMap<string, AirlineTypeCount>;
  /** The airline's own chart: connected aircraft per type it has a line for.
   * A type with a line at 0 is then "none yet" by its count, and one without
   * a line is said to be left out; `notYetLabel` keeps the rest. */
  chart?: { owner: string; connected: ReadonlyMap<string, number> } | null;
}) {
  const shown = families.filter((f) => f.family !== "unknown" && !f.outsideProgramme);
  const fig = (f: FleetFamily) => typeRowFigure(f, airlineCounts);
  const lit = shown
    .filter((f) => fig(f).n > 0)
    .sort((a, b) => fig(b).n / fig(b).total - fig(a).n / fig(a).total || b.total - a.total);
  if (lit.length === 0) return null;
  const notYet = shown.filter((f) => fig(f).n === 0);
  const charted = (f: FleetFamily) => chart?.connected.get(f.family);
  const label = (f: FleetFamily) => familyLabel(f.family, typeLinks);
  const names = (fs: FleetFamily[]) =>
    linkNotYet
      ? fs.map((f, i) => {
          const link = typeLinks.get(f.family);
          return (
            <Fragment key={f.family}>
              {i > 0 && ", "}
              {link ? (
                <a href={`/fleet/${link.slug}`} className={`${LINK} whitespace-nowrap`}>
                  {label(f)}
                </a>
              ) : (
                <span className="whitespace-nowrap">{label(f)}</span>
              )}
            </Fragment>
          );
        })
      : fs.map(label).join(", ");
  const none = notYet.filter((f) => charted(f) === 0);
  const leftOut = chart ? notYet.filter((f) => charted(f) === undefined) : [];
  const unnamed = notYet.filter((f) => !none.includes(f) && !leftOut.includes(f));
  const lines = [
    none.length > 0 && (
      <>
        None yet, by {chart?.owner}'s count: {names(none)}
      </>
    ),
    unnamed.length > 0 && (
      <>
        {notYetLabel}: {names(unnamed)}
      </>
    ),
    leftOut.length > 0 && (
      <>
        {chart?.owner}'s count leaves out the {names(leftOut)}
      </>
    ),
  ].filter(Boolean);
  return (
    <div id="home-type-shares" className="mt-6 border-t border-subtle pt-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <Eyebrow as="h2" className="mb-1">
          By aircraft type
        </Eyebrow>{" "}
        <a href="/fleet" className={`${LINK} shrink-0 text-sm`}>
          Whole fleet →
        </a>
      </div>{" "}
      <ul className="grid gap-x-8 sm:grid-cols-2">
        {lit.map((f) => {
          const link = typeLinks.get(f.family);
          const { n, total, per } = fig(f);
          return (
            <ShareBarRow
              key={f.family}
              label={familyLabel(f.family, typeLinks)}
              href={link ? `/fleet/${link.slug}` : undefined}
              n={n}
              total={total}
              per={per}
            />
          );
        })}
      </ul>{" "}
      {notYet.length > 0 && (
        <p className="mt-2 text-sm text-muted text-pretty">
          {lines.map((line, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a fixed order, never reordered
            <Fragment key={i}>
              {i > 0 && ". "}
              {line}
            </Fragment>
          ))}
          {lines.length > 1 && "."}
        </p>
      )}
    </div>
  );
}
