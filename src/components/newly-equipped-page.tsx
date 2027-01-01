import { aircraftName } from "../airlines/aircraft-families";
import { marketingFlightNumber } from "../airlines/flight-number";
import { AIRLINES, type SiteConfig, verifierReadsWifi } from "../airlines/registry";
import { siteShowsAircraftNotWifi } from "../api/check-flight-core";
import { firstReadNote } from "../database/first-read";
import { listingNote, listingReadNote } from "../database/listing-note";
import {
  likelyShopExitOf,
  shopExitDay,
  shopExitFactsOf,
  shopExitNote,
  shopExitTimelineOf,
} from "../database/shop-exit";
import { foundDay } from "../database/sql/equipped";
import type {
  FirstFlight,
  LikelyShopExitRow,
  PerAirlineStat,
  RecentInstall,
  ReportedInstall,
} from "../types";
import { panelClause, takenBackSentences } from "../utils/reported-reason";
import { PROVIDER_LABEL } from "./fleet/providers";
import type { Link } from "./layout";
import { ClientScriptTag, EYEBROW, PANEL, PageHeader, PageShell, SECTION } from "./layout";
import { MonthAccountLinks, type MonthSummary } from "./month-account-links";
import {
  LIKELY_ID,
  LIKELY_TITLE,
  LikelyShopExitLine,
  LikelyShopExitNote,
  ShopExitTimelineLine,
} from "./shop-exit-timeline";
import { tailHref } from "./tail-link";
import { fmt, monthDay, shortDate } from "./ui/format";
import { LIKELY_LABEL } from "./ui/listed-doubt";

export interface ReportedWord {
  word: string;
  /** Said in place of the row's own reason. */
  why?: string;
}

interface NewlyEquippedPageProps {
  site: SiteConfig;
  installs: RecentInstall[];
  /** Tails of `installs` that our list alone counts (listOnlyOf). */
  likelyTails?: readonly string[];
  /** Sheet listings our own check has not confirmed. Rendered apart from
   * `installs` and never counted; empty on every tenant without a sheet. */
  reported?: ReportedInstall[];
  /** By tail, the word that plane's own page answers with (tailWord), and the
   * hangar note that leads it there: the panel's rows open with them, so a row
   * and its page never part. */
  reportedWords?: Record<string, ReportedWord>;
  /** United planes seen leaving a fit line that no list names yet: likely,
   * never counted, and apart from both lists (getLikelyShopExits). */
  likely?: LikelyShopExitRow[];
  airlines: PerAirlineStat[];
  /** First observed departure per tail; sparse — most tails have none yet. */
  firstFlights: Record<string, FirstFlight>;
  /** Finished months with an account (/timeline/{YYYY-MM}), oldest first. */
  accountMonths?: MonthSummary[];
  pageLinks?: Link[];
  currentPath?: string;
}

const OPERATOR_CASE: Record<string, string> = {
  skywest: "SkyWest",
  gojet: "GoJet",
  commutair: "CommutAir",
};

/** The operator as a reader names it, or null when it is just the airline the
 * row is grouped under. Roster strings arrive as FR24 spells them ("Skywest
 * dba UAX", "SkyWest floater"). */
export function operatorLabel(raw: string | null, airline: string): string | null {
  if (!raw || raw === airline) return null;
  const express = /\s+dba UAX$/i.test(raw);
  const base = raw.replace(/\s+dba UAX$/i, "").replace(/\s+floater$/i, "");
  const name = OPERATOR_CASE[base.toLowerCase()] ?? base;
  if (name === airline) return null;
  return express ? `${name} (United Express)` : name;
}

/** "UA3880 MIA → SFO": the marketing number the rest of the site uses, never
 * the stored ICAO callsign (UAL3880, GJS4616). */
export function firstFlightLabel(first: FirstFlight): string {
  const cfg = AIRLINES[first.airline];
  const fn = cfg ? marketingFlightNumber(cfg, first.flight_number) : first.flight_number;
  return `${fn} ${first.origin} → ${first.destination}`;
}

/** The tail, linked to its own page where this host has one. */
function TailName({
  site,
  row,
  tone,
}: { site: SiteConfig; row: RecentInstall; tone: "text-accent" | "text-secondary" }) {
  const href = tailHref(site, row.TailNumber, row.airline);
  return href ? (
    <a href={href} className={`font-mono text-sm ${tone} hover:underline`}>
      {row.TailNumber}
    </a>
  ) : (
    <span className={`font-mono text-sm ${tone}`}>{row.TailNumber}</span>
  );
}

/**
 * A counted aircraft the one tier rule calls "listed": no settled reading of
 * ours names Starlink on it. Only where our own check reads Wi-Fi off the
 * airline's site; elsewhere nothing may say "not yet" (verifierReadsWifi).
 */
export function listedNotYetVerified(install: RecentInstall): boolean {
  const cfg = AIRLINES[install.airline];
  return install.tier === "listed" && !!cfg && verifierReadsWifi(cfg);
}

/** What the mark means, for a row that carries no first-read note of its own:
 * the sheet's listing with its date, where the count rests on one. */
export function listedNote(site = "united.com", since?: number | null): string {
  if (since != null) return listingNote(since || null, site);
  return `Listed with Starlink and in our count. Our checks of ${site} have not settled on Starlink for this aircraft yet.`;
}

/** The footer's sentence while a row tells its fit-line dates. */
export const SHOP_EXIT_DATE_NOTE =
  "A row that left a fit line gives the ferry out, the day we counted it and the day our own check of the airline's site first read Starlink on it, which can be days after the site first showed it, as that line's local days. Its found date is a UTC day, the one the open tail file gives.";

/** What a row's date is, for every row: the listing's day, whichever source
 * listed it, and often days before our own check read Starlink on it. */
export const FOUND_DATE_NOTE =
  "Dates are the day each aircraft joined our list, which can be before or after its antenna went on.";

function InstallRow({
  site,
  install,
  likely,
  first,
  airlineName,
}: {
  site: SiteConfig;
  install: RecentInstall;
  /** Our list alone counts it. */
  likely: boolean;
  first?: FirstFlight;
  airlineName: string;
}) {
  const operator = operatorLabel(install.OperatedBy, airlineName);
  const listed = listedNotYetVerified(install);
  const exit = shopExitFactsOf(install);
  const timeline = shopExitTimelineOf(install);
  // A row that tells a fit line's dates names every instant in that line's
  // clock (shopExitDay); its found day is the listing's, as the tail file's.
  const dayOf = timeline ? (sec: number) => shopExitDay(timeline, sec) : undefined;
  const found = foundDay(install.DateFound);
  return (
    <div
      id={install.TailNumber}
      className="py-2.5 border-b border-subtle last:border-0"
      style={{ scrollMarginTop: "5rem" }}
    >
      <div className="flex items-baseline gap-3 flex-wrap">
        <TailName site={site} row={install} tone="text-accent" />
        <span className="text-xs text-secondary">{aircraftName(install.Aircraft)}</span>
        {operator && <span className="text-xs text-muted hidden sm:inline">{operator}</span>}
        {(listed || likely) && (
          <span className="text-xs text-secondary">
            {listed ? PROVIDER_LABEL.starlink_listed : LIKELY_LABEL}
          </span>
        )}
        {found && (
          <span className="text-xs text-muted tabular-nums ml-auto">Found {shortDate(found)}</span>
        )}
      </div>
      {timeline && (
        <div className="text-xs text-muted mt-1">
          <ShopExitTimelineLine timeline={timeline} site={AIRLINES[install.airline]?.verifySite} />
        </div>
      )}
      {first && (
        // "observed", not bald "first": DateFound is when this tracker found
        // the tail equipped, not when the antenna went on, so the true first
        // flight is often unknowable. Same wording the syndicated feed uses.
        <div className="text-xs text-muted mt-1">
          {listed || likely
            ? "First flight we saw since the listing"
            : "First seen flying Starlink"}
          : <span className="font-mono text-secondary">{firstFlightLabel(first)}</span>,{" "}
          {monthDay(dayOf ? dayOf(first.departed_at) : first.departed_at)}
        </div>
      )}
      {install.first_read_at ? (
        <div className="text-xs text-muted mt-1">
          {firstReadNote(install.first_read_at, AIRLINES[install.airline]?.verifySite, dayOf)}
        </div>
      ) : exit ? (
        <div className="text-xs text-muted mt-1">
          {shopExitNote(exit, AIRLINES[install.airline]?.verifySite)}
        </div>
      ) : listed ? (
        <div className="text-xs text-muted mt-1">
          {install.listed_since != null && install.starlink_reads
            ? listingReadNote(
                install.listed_since || null,
                install.starlink_reads,
                AIRLINES[install.airline]?.verifySite
              )
            : listedNote(AIRLINES[install.airline]?.verifySite, install.listed_since)}
        </div>
      ) : null}
    </div>
  );
}

/** The panel's rows, newest first. A sheet tab misread in bulk would list every
 * tail on it; past this the panel says how many more and points at the full
 * list, so one bad scrape can't bury the page. */
export const REPORTED_PANEL_ROWS = 20;

function ReportedRow({
  site,
  row,
  answer = { word: "Not confirmed" },
  airlineName,
}: { site: SiteConfig; row: ReportedInstall; answer?: ReportedWord; airlineName: string }) {
  const operator = operatorLabel(row.OperatedBy, airlineName);
  return (
    <div
      id={row.TailNumber}
      className="py-2.5 border-b border-subtle last:border-0"
      style={{ scrollMarginTop: "5rem" }}
    >
      <div className="flex items-baseline gap-3 flex-wrap">
        <TailName site={site} row={row} tone="text-secondary" />
        <span className="text-xs text-secondary">{aircraftName(row.Aircraft)}</span>
        {operator && <span className="text-xs text-muted hidden sm:inline">{operator}</span>}
        {row.DateFound ? (
          <span className="text-xs text-muted tabular-nums ml-auto">
            First seen {shortDate(row.DateFound.slice(0, 10))}
            {row.found_approx ? " or earlier" : ""}
          </span>
        ) : null}
      </div>
      <div className="text-xs text-muted mt-1">
        {answer.word}: {answer.why ?? panelClause(row, Date.now() / 1000)}
        {row.observed_wifi && row.last_read_at && !answer.why
          ? `, last checked ${monthDay(row.last_read_at)}`
          : ""}
        .{takenBackSentences(row, AIRLINES[row.airline]?.verifySite)}
      </div>
    </div>
  );
}

/** A plane seen leaving a fit line that no list names: its tail, type and dated line. */
function LikelyRow({
  site,
  row,
  airline,
}: { site: SiteConfig; row: LikelyShopExitRow; airline: string }) {
  const likely = likelyShopExitOf(row);
  if (!likely) return null;
  const href = tailHref(site, row.tail, airline);
  return (
    <div className="py-2.5 border-b border-subtle last:border-0">
      <div className="flex items-baseline gap-3 flex-wrap">
        {href ? (
          <a href={href} className="font-mono text-sm text-secondary hover:underline">
            {row.tail}
          </a>
        ) : (
          <span className="font-mono text-sm text-secondary">{row.tail}</span>
        )}
        {row.aircraft && (
          <span className="text-xs text-secondary">{aircraftName(row.aircraft)}</span>
        )}
      </div>
      <div className="text-xs text-muted mt-1">
        <LikelyShopExitLine likely={likely} site={AIRLINES[airline]?.verifySite} />
      </div>
    </div>
  );
}

/** The site's own airline's likely list: the reader gives rows on United's site alone. */
function LikelySection({ site, likely }: { site: SiteConfig; likely: LikelyShopExitRow[] }) {
  const cfg = site.scope !== "ALL" ? AIRLINES[site.scope] : undefined;
  if (!cfg || !likely.some((r) => likelyShopExitOf(r))) return null;
  return (
    <section className={SECTION}>
      <div id={LIKELY_ID} className={PANEL}>
        <div className={EYEBROW}>{LIKELY_TITLE}</div>
        {likely.map((r) => (
          <LikelyRow site={site} key={r.tail} row={r} airline={cfg.code} />
        ))}
        <LikelyShopExitNote site={cfg.verifySite} />
      </div>
    </section>
  );
}

/** Planes on their first day on the sheet (listingsOnFirstDay): the newest find there is, so they lead the page. */
export const FRESH_TITLE = "New on the community sheet";

export default function NewlyEquippedPage({
  site,
  installs,
  likelyTails = [],
  reported,
  reportedWords = {},
  likely,
  airlines,
  firstFlights,
  accountMonths,
  pageLinks,
  currentPath,
}: NewlyEquippedPageProps) {
  const scopeCode = site.scope !== "ALL" ? site.scope : null;
  const grouped = airlines
    .map((a) => ({ cfg: a, rows: installs.filter((i) => i.airline === a.code) }))
    .filter((g) => g.rows.length > 0);
  const firstLikely = installs.find((i) => likelyTails.includes(i.TailNumber));
  // One cap for both lists: reportedWords (server/app.ts) covers these rows alone.
  const shown = reported?.slice(0, REPORTED_PANEL_ROWS) ?? [];
  const fresh = shown.filter((r) => r.first_day);
  const held = shown.filter((r) => !r.first_day);
  const more = (reported?.length ?? 0) - shown.length;
  const reportedRow = (r: ReportedInstall) => (
    <ReportedRow
      site={site}
      key={r.TailNumber}
      row={r}
      answer={reportedWords[r.TailNumber]}
      airlineName={airlines.find((a) => a.code === r.airline)?.name ?? r.airline}
    />
  );
  const dek = !scopeCode
    ? "The latest aircraft on our Starlink lists across tracked airlines, newest first."
    : fresh.length > 0
      ? `${AIRLINES[scopeCode].shortName} aircraft new on the community sheet, then the latest on our Starlink list.`
      : `The latest ${AIRLINES[scopeCode].shortName} aircraft on our Starlink list, newest first.`;

  return (
    <PageShell site={site} currentPath={currentPath} pageLinks={pageLinks}>
      <PageHeader title="Newly equipped aircraft" dek={dek}>
        <MonthAccountLinks months={accountMonths} />
      </PageHeader>

      {fresh.length > 0 && (
        <section className={SECTION}>
          <div className={PANEL}>
            <div className={EYEBROW}>{FRESH_TITLE}</div>
            <p className="text-sm text-muted mb-3">
              The community fleet sheet lists {fresh.length === 1 ? "this" : "these"} aircraft with
              Starlink. {fresh.length === 1 ? "It is" : "They are"} not in our count yet: a listing
              counts once it has stood for a full day and nothing speaks against it.
            </p>
            {fresh.map(reportedRow)}
          </div>
        </section>
      )}

      <section className={SECTION}>
        <div className={PANEL}>
          <div className="flex items-baseline justify-between gap-3 flex-wrap">
            <div className={EYEBROW}>Latest installs</div>
            <a
              href="/feed.xml"
              className="font-mono text-xs text-accent hover:underline"
              type="application/atom+xml"
            >
              Subscribe (Atom feed) →
            </a>
          </div>
          {grouped.length === 0 ? (
            <p className="text-sm text-muted">
              No new installs yet. Aircraft appear here the day we find them.
            </p>
          ) : (
            grouped.map((g) => (
              <div key={g.cfg.code} className="mb-4 last:mb-0">
                <div className="flex items-center gap-1.5 text-xs font-mono text-muted mb-1">
                  <span
                    className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                    style={{
                      background:
                        g.cfg.accentText ?? g.cfg.accentColor ?? "var(--color-text-muted)",
                    }}
                  />
                  {g.cfg.name}
                </div>
                {g.rows.map((r) => (
                  <InstallRow
                    site={site}
                    key={r.TailNumber}
                    install={r}
                    likely={likelyTails.includes(r.TailNumber)}
                    first={firstFlights[r.TailNumber]}
                    airlineName={g.cfg.name}
                  />
                ))}
              </div>
            ))
          )}
          <p className="text-xs text-muted mt-4">
            {FOUND_DATE_NOTE}
            {installs.some((i) => shopExitTimelineOf(i)) && <> {SHOP_EXIT_DATE_NOTE}</>}
            {firstLikely &&
              ` "Likely" marks an aircraft that is on our list and that we can't confirm: ${siteShowsAircraftNotWifi(AIRLINES[firstLikely.airline])}.`}
            {site.features.methodologyPage && (
              <>
                {" "}
                <a href="/methodology" className="text-accent hover:underline">
                  How we verify →
                </a>
              </>
            )}
          </p>
        </div>
      </section>

      {likely && <LikelySection site={site} likely={likely} />}
      {reported && (
        <section className={SECTION}>
          <div className={PANEL}>
            <div className={EYEBROW}>Reported, not yet confirmed</div>
            {held.length + more === 0 ? (
              <p className="text-sm text-muted">
                None right now. An aircraft that the community fleet sheet lists with Starlink shows
                here if it isn't in our count after its first day on the sheet.
              </p>
            ) : (
              <>
                <p className="text-sm text-muted mb-3">
                  The community fleet sheet lists these aircraft with Starlink. They are not in our
                  count, and each row says why. An airline's site can take several days to show a
                  new install. A plane moves to the list above once nothing holds it back.
                </p>
                {held.map(reportedRow)}
                {more > 0 && (
                  <p className="text-sm text-secondary mt-3">
                    And {fmt(more)} more, all in{" "}
                    <a href="/api/mismatches" className="text-accent hover:underline">
                      the full list
                    </a>
                    .
                  </p>
                )}
                <p className="text-xs text-muted mt-4">
                  Dates are when we first saw the listing on the sheet, which can be later than the
                  day it was added; "or earlier" marks a day when many listings reached us at once.
                  A listing stays here for as long as the sheet keeps it and we don't count it.
                </p>
              </>
            )}
          </div>
        </section>
      )}
      <ClientScriptTag name="newly-equipped" />
    </PageShell>
  );
}
