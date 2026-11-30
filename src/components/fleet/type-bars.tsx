import { Fragment } from "react";
import { aircraftName } from "../../airlines/aircraft-families";
import type { BodyClass, FleetCarrier, FleetFamily, FleetTail } from "../../types";
import { Eyebrow, LINK, Section } from "../layout";
import { fmt, pct } from "../ui/format";
import { Meter } from "../ui/meter";
import {
  PROVIDER_LABEL,
  PROVIDER_ORDER,
  type ProviderCounts,
  ProviderLegend,
  WIFI_CLASS,
  emptyProviderCounts,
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
  status,
}: {
  label: string;
  href?: string;
  n: number;
  total: number;
  counts?: ProviderCounts;
  /** Replaces the "n/total · pct" figure (types outside the programme). */
  status?: string;
}) {
  const segments = counts
    ? PROVIDER_ORDER.filter((p) => p !== "none" && p !== "unknown" && counts[p] > 0).map((p) => ({
        p,
        n: counts[p],
      }))
    : [{ p: "starlink" as const, n }];
  const detail = counts
    ? PROVIDER_ORDER.filter((p) => counts[p] > 0)
        .map((p) => `${fmt(counts[p])} ${PROVIDER_LABEL[p]}`)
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

export function TypeBarsSection({
  families,
  typeLinks,
  unknownLabel = "not checked yet",
}: {
  families: FleetFamily[];
  typeLinks: Map<string, FleetTypeLink>;
  /** What an unlit tail means on this host, lowercased for mid-sentence use. */
  unknownLabel?: string;
}) {
  const known = families.filter((f) => f.family !== "unknown");
  const unlisted = families.find((f) => f.family === "unknown");
  const byShare = (a: FleetFamily, b: FleetFamily) =>
    b.starlink / b.total - a.starlink / a.total || b.total - a.total;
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
        after={<li className="text-muted">Empty track: no Wi-Fi or {unknownLabel}</li>}
      />
      <div className="grid gap-x-8 gap-y-6 lg:grid-cols-3">
        {groups.map((g) => {
          const live = g.families.filter((f) => !f.outsideProgramme);
          const total = live.reduce((s, f) => s + f.total, 0);
          const starlink = live.reduce((s, f) => s + f.starlink, 0);
          return (
            <div key={g.key}>
              <h3 className="flex items-baseline justify-between gap-3 border-b border-subtle pb-2 text-sm">
                <span className="font-display text-base text-primary">{g.label}</span>{" "}
                <span className="text-muted tabular-nums">
                  {fmt(starlink)} of {fmt(total)} · {pct(starlink, total)}
                </span>
              </h3>{" "}
              <ul className="mt-1">
                {g.families.map((f) => {
                  const link = typeLinks.get(f.family);
                  return (
                    <ShareBarRow
                      key={f.family}
                      label={familyLabel(f.family, typeLinks)}
                      href={link ? `/fleet/${link.slug}` : undefined}
                      n={f.starlink}
                      total={f.total}
                      counts={providerCounts(f.tails)}
                      status={f.outsideProgramme?.label}
                    />
                  );
                })}
              </ul>{" "}
            </div>
          );
        })}
      </div>{" "}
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
}: {
  families: FleetFamily[];
  typeLinks: Map<string, FleetTypeLink>;
  /** What a type with no counted aircraft is called. An airline whose own
   * chart counts aircraft we can't name by tail must not say "not yet". */
  notYetLabel?: string;
  /** Link each of those types to its page, where it has one. */
  linkNotYet?: boolean;
}) {
  const shown = families.filter((f) => f.family !== "unknown" && !f.outsideProgramme);
  const lit = shown
    .filter((f) => f.starlink > 0)
    .sort((a, b) => b.starlink / b.total - a.starlink / a.total || b.total - a.total);
  if (lit.length === 0) return null;
  const notYet = shown
    .filter((f) => f.starlink === 0)
    .map((f) => ({ label: familyLabel(f.family, typeLinks), link: typeLinks.get(f.family) }));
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
          return (
            <ShareBarRow
              key={f.family}
              label={familyLabel(f.family, typeLinks)}
              href={link ? `/fleet/${link.slug}` : undefined}
              n={f.starlink}
              total={f.total}
            />
          );
        })}
      </ul>{" "}
      {notYet.length > 0 && (
        <p className="mt-2 text-sm text-muted text-pretty">
          {notYetLabel}:{" "}
          {linkNotYet
            ? notYet.map((t, i) => (
                <Fragment key={t.label}>
                  {i > 0 && ", "}
                  {t.link ? (
                    <a href={`/fleet/${t.link.slug}`} className={LINK}>
                      {t.label}
                    </a>
                  ) : (
                    t.label
                  )}
                </Fragment>
              ))
            : notYet.map((t) => t.label).join(", ")}
        </p>
      )}
    </div>
  );
}
