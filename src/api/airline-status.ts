/**
 * The airline-level answer ("does Finnair have Starlink?", "which airlines
 * have Starlink?") as text, for the MCP tool get_airline_starlink_status.
 *
 * It holds no claim of its own. One airline's answer is its hub page said as
 * text: the page's headline, pill and summary, then every stored fact with its
 * date and source, the replaced ones kept apart and marked. The list is the
 * hub's roster under the hub home's own groups, opened by the tally sentence
 * /timeline prints. Each piece comes from the function the page calls, so the
 * two cannot drift (tests/mcp-airline-status.test.ts renders both).
 */

import { chartLedEntry } from "../airlines/chart-fact";
import { GRID_GROUPS } from "../airlines/content/hub";
import { passedGoalNote } from "../airlines/fact-goal";
import { type FreeTermsRow, freeTermsAnnounced, freeTermsFlying } from "../airlines/free-terms";
import { rowLead } from "../airlines/published-count";
import {
  AIRLINES,
  type AirlineConfig,
  SITES,
  hubContentAirlines,
  publicAirlines,
  siteForAirline,
} from "../airlines/registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type GroupBrand,
  type RolloutFact,
  factStamp,
  factsStamp,
  replacingFact,
} from "../airlines/rollout-facts";
import {
  currentFacts,
  factsHeadline,
  hubTimelineHref,
  trackedHeadline,
} from "../components/airlines-page";
import { factsPageStage, factsStage, trackedPageLabel, trackedStage } from "../components/atoms";
import { NEED_UNSTATED } from "../components/free-terms-page";
import { hubTimelineAirlines, hubTimelineOpening } from "../components/hub-timeline-page";
import { longSourceDate } from "../components/ui/format";
import type { PerAirlineStat } from "../types";

const HUB = `https://${SITES.airline.canonicalHost}`;

/** The live counts of an airline the hub tracks, as its hub page reads them. */
export type TrackedStat = (code: string) => PerAirlineStat | undefined;

export interface AirlineMatch {
  entry: AirlineFactsEntry;
  /** Set when the ask named one brand of an entry that covers several, by
   * its code, its name or the hub's alias for it. `name` is our stored
   * spelling, never the caller's. */
  brand?: { name: string; code?: string; standing?: GroupBrand["standing"] };
}

// Longer than any name held (a group entry's runs past 70); a longer ask is
// not a name.
const MAX_ASK = 120;

/** Caller text as a lookup key: letters and digits only, lower case, accents
 * dropped. Nothing of the caller's text survives into an answer. */
function flatKey(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "");
}

// "Delta Airlines" for Delta Air Lines, "Qatar" for Qatar Airways: the word
// that only says "airline" may be missing or differ.
const GENERIC_ENDING = /(airlines|airline|airways|group)$/;
const withoutEnding = (key: string) => {
  const cut = key.replace(GENERIC_ENDING, "");
  return cut.length >= 3 ? cut : key;
};

/**
 * The brand a hub alias stands for, where the entry covers several brands
 * (British Airways, Vueling and LEVEL in IAG's): the brand held under a code,
 * else the alias as the entry's own name spells it. An alias that is only
 * another spelling of a one-airline entry ("tap") is no brand.
 */
function aliasBrand(entry: AirlineFactsEntry, alias: string): AirlineMatch["brand"] {
  const key = flatKey(alias);
  // The entry's own short name is the entry, as its IATA code is: "British
  // Airways" and "BA" both name the entry whose headline British Airways leads.
  if (key === flatKey(entry.shortName)) return undefined;
  for (const [code, brand] of Object.entries(entry.brandCodes ?? {})) {
    const held = flatKey(brand.name);
    if (held === key || withoutEnding(held) === key) return { ...brand, code };
  }
  if (!entry.brandCodes && !/[,&]/.test(entry.name)) return undefined;
  const spelled = entry.name.match(
    new RegExp(`(?<![A-Za-z])${alias.split("-").join("[ -]")}(?![A-Za-z])`, "i")
  )?.[0];
  return spelled ? { name: spelled } : undefined;
}

function listWords(words: string[], joiner: "and" | "or"): string {
  return words.length <= 1
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} ${joiner} ${words.at(-1)}`;
}

/** ICAO codes exist only in the registry, so only its airlines have one. */
function icaoEntries(): Array<{ icao: string; entry: AirlineFactsEntry }> {
  return Object.values(AIRLINES).flatMap((cfg) => {
    const entry = AIRLINE_FACTS.find((e) => e.trackedCode === cfg.code || e.iata === cfg.iata);
    return entry ? [{ icao: cfg.icao, entry }] : [];
  });
}

/**
 * The ICAO codes an ask resolves by, spelled out wherever the tool says which
 * it understands. Naming the codes keeps that set (the registry's airlines)
 * apart from the smaller one whose stage follows our own counts.
 */
export const ICAO_CODES_HELD = listWords(
  icaoEntries().map((e) => e.icao),
  "or"
);

let lookup: Map<string, AirlineMatch> | null = null;

/**
 * Every key an ask can resolve by, in the hub's own order: a slug, an alias
 * (the hub 301s it to its entry), an IATA code, a group brand's code, then
 * names. A name two entries share resolves to neither.
 */
function lookupIndex(): Map<string, AirlineMatch> {
  if (lookup) return lookup;
  const exact = new Map<string, AirlineMatch>();
  const put = (key: string, match: AirlineMatch) => {
    if (key && !exact.has(key)) exact.set(key, match);
  };
  for (const entry of AIRLINE_FACTS) put(flatKey(entry.slug), { entry });
  for (const entry of AIRLINE_FACTS) {
    for (const alias of entry.aliases ?? []) {
      put(flatKey(alias), { entry, brand: aliasBrand(entry, alias) });
    }
  }
  for (const entry of AIRLINE_FACTS) put(flatKey(entry.iata), { entry });
  for (const entry of AIRLINE_FACTS) {
    for (const [code, brand] of Object.entries(entry.brandCodes ?? {})) {
      put(flatKey(code), { entry, brand: { ...brand, code } });
    }
  }
  for (const { icao, entry } of icaoEntries()) put(flatKey(icao), { entry });

  const named = new Map<string, AirlineMatch[]>();
  const name = (raw: string | undefined, match: AirlineMatch) => {
    if (!raw) return;
    for (const key of new Set([flatKey(raw), withoutEnding(flatKey(raw))])) {
      if (!key || exact.has(key)) continue;
      const held = named.get(key) ?? [];
      if (!held.some((m) => m.entry === match.entry)) held.push(match);
      named.set(key, held);
    }
  };
  for (const entry of AIRLINE_FACTS) {
    const cfg = entry.trackedCode ? AIRLINES[entry.trackedCode] : undefined;
    for (const n of [entry.name, entry.shortName, entry.titleName, cfg?.name, cfg?.shortName]) {
      name(n, { entry });
    }
    for (const [code, brand] of Object.entries(entry.brandCodes ?? {})) {
      name(brand.name, { entry, brand: { ...brand, code } });
    }
  }
  for (const [key, held] of named) if (held.length === 1) exact.set(key, held[0]);
  lookup = exact;
  return exact;
}

/** The entry an ask names, by slug, alias, IATA code or name; null when it
 * names none or more than one. */
export function resolveAirline(raw: string): AirlineMatch | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ASK) return null;
  const key = flatKey(trimmed);
  if (!key) return null;
  const index = lookupIndex();
  return index.get(key) ?? index.get(withoutEnding(key)) ?? null;
}

/** The registry airline behind a tracked entry, where the hub serves its page. */
function hubCfg(entry: AirlineFactsEntry): AirlineConfig | null {
  if (!entry.trackedCode) return null;
  return hubContentAirlines().find((a) => a.code === entry.trackedCode) ?? null;
}

/**
 * Where the hub tracks the aircraft, the stage is the /airlines row's: from
 * the count that leads it (rowLead) or the registry, not from a statement. The
 * list's closing sentence names exactly these airlines.
 */
export function hubTracksAircraft(entry: AirlineFactsEntry, stat: TrackedStat): boolean {
  const cfg = hubCfg(entry);
  return cfg !== null && stat(cfg.code) !== undefined;
}

/** The stage the /airlines list shows for this airline: from the row's count
 * where the hub tracks it, else from its facts entry. */
function listedStage(entry: AirlineFactsEntry, stat: TrackedStat): ReturnType<typeof factsStage> {
  const cfg = hubCfg(entry);
  const s = cfg ? stat(cfg.code) : undefined;
  return cfg && s ? trackedStage(cfg, s) : factsStage(entry);
}

/** The pill on the airline's own hub page. */
function pagePill(entry: AirlineFactsEntry, stat: TrackedStat): string {
  const cfg = hubCfg(entry);
  const s = cfg ? stat(cfg.code) : undefined;
  return cfg && s ? trackedPageLabel(cfg, s) : factsPageStage(entry).label;
}

/** The airline's own hub page's H1. */
function pageHeadline(entry: AirlineFactsEntry, stat: TrackedStat): string {
  const cfg = hubCfg(entry);
  const s = cfg ? stat(cfg.code) : undefined;
  return (cfg && s ? trackedHeadline(cfg, s, entry) : null) ?? factsHeadline(entry);
}

const airlinePageUrl = (entry: AirlineFactsEntry) => `${HUB}/airlines/${entry.slug}`;

const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

function stampWords(fact: RolloutFact): string {
  const stamp = factStamp(fact);
  return stamp.label === "as of"
    ? `As of ${longSourceDate(stamp.date)}`
    : `Checked ${longSourceDate(stamp.date)} (the source carries no date of its own)`;
}

/** Whose page the source is, only where the fact itself records it. */
function publisher(fact: RolloutFact): string {
  if (fact.source.secondHand || fact.source.by === "report") return ", another publisher's report";
  return fact.source.by === "airline" ? ", the airline's own page or release" : "";
}

function sourceWords(fact: RolloutFact): string {
  const mirror = fact.source.mirror ? ` Archived copy: ${fact.source.mirror}` : "";
  return `Source: ${fact.source.label}${publisher(fact)}: ${fact.source.url}${mirror}`;
}

function brandWords(entry: AirlineFactsEntry, fact: RolloutFact): string {
  if (!fact.brands) return "";
  const named = fact.brands.map((code) => {
    const brand = entry.brandCodes?.[code]?.name;
    return brand ? `${code} (${brand})` : code;
  });
  return ` [speaks only for ${named.join(", ")}]`;
}

function factLine(entry: AirlineFactsEntry, fact: RolloutFact): string {
  const topic = fact.topic ? ` [${fact.topic}]` : "";
  // Ours, so after the source: what is held since a date the fact names.
  const passed = passedGoalNote(fact);
  return `${stampWords(fact)}${topic}${brandWords(entry, fact)}: ${sentence(fact.fact)} ${sourceWords(fact)}${passed ? ` Our note: ${passed}` : ""}`;
}

function replacedLine(entry: AirlineFactsEntry, fact: RolloutFact): string {
  const by = replacingFact(entry, fact);
  const replaced =
    by?.asOf && fact.replacedBy
      ? `Replaced by the statement dated ${longSourceDate(by.asOf)} that opens "${fact.replacedBy.opens}".`
      : "Replaced by a later statement.";
  return `${factLine(entry, fact)} ${replaced}`;
}

function freeTermsLines(entry: AirlineFactsEntry): string[] {
  const rows: FreeTermsRow[] = [...freeTermsFlying(), ...freeTermsAnnounced()].filter(
    (r) => r.slug === entry.slug
  );
  return rows.map((row) => {
    const sources = row.sources
      .map(
        (s) =>
          `${s.label} (${s.by === "airline" ? "the airline's own page or release" : "another publisher's report"}, ${s.stamp === "as of" ? "as of" : "checked"} ${longSourceDate(s.date)}): ${s.url}`
      )
      .join("; ");
    const bound = row.starts
      ? ` Announced start: ${sentence(row.starts)}`
      : row.limit
        ? ` Limits: ${sentence(row.limit)}`
        : "";
    return `Who Starlink is free for (${row.name}), from the statements held: free for ${sentence(row.freeFor)} What you need: ${row.need ? sentence(row.need) : NEED_UNSTATED}${bound} Sources: ${sources}`;
  });
}

export interface AirlineAnswerOptions {
  stat: TrackedStat;
  /** The server's scope lets get_fleet_stats count this airline. */
  fleetStatsCountsIt: (cfg: AirlineConfig) => boolean;
}

/** One airline's stage, dated statements, free terms and page. */
export function airlineStatusText(match: AirlineMatch, opts: AirlineAnswerOptions): string {
  const { brand } = match;
  // Its page's own reading: the chart fact follows the stored chart there.
  const entry = chartLedEntry(match.entry);
  const cfg = hubCfg(entry);
  const out: string[] = [];

  // The brand asked for comes first: the headline below is the entry's, and
  // read alone it would pass for the brand's own answer.
  if (brand) {
    const standing = brand.standing
      ? ` The stage of ${brand.name} itself: ${brand.standing.statusLabel}.`
      : "";
    out.push(
      `${brand.name}${brand.code ? ` (${brand.code})` : ""} is covered by our ${entry.name} entry. What follows is the answer for that whole entry, not for ${brand.name} alone.${standing} A statement marked with brand codes speaks only for those brands.`
    );
  }
  out.push(`${pageHeadline(entry, opts.stat)}`);
  out.push(`${entry.name} (${entry.iata}). Stage: ${pagePill(entry, opts.stat)}.`);
  out.push(`Summary, as its page gives it: ${sentence(entry.summary)}`);
  if (entry.status === "not_starlink") {
    if (entry.insteadOf) out.push(`What it runs instead: ${sentence(entry.insteadOf)}`);
    if (entry.negative === "unannounced") {
      out.push(
        "We have found no Starlink deal announced by this airline. Finding no announced deal is not proof there is none."
      );
    }
  }

  const current = currentFacts(entry.facts);
  const replaced = entry.facts
    .filter((f) => f.superseded)
    .sort((a, b) => factStamp(b).date.localeCompare(factStamp(a).date));
  if (current.length > 0) {
    out.push(
      [
        "Statements held, newest first. Each restates only what its cited source says, at that source's date:",
        ...current.map((f, i) => `${i + 1}. ${factLine(entry, f)}`),
      ].join("\n")
    );
  }
  if (replaced.length > 0) {
    out.push(
      [
        "Earlier statements that a later one replaced, kept as the dated record and not current:",
        ...replaced.map((f) => `- ${replacedLine(entry, f)}`),
      ].join("\n")
    );
  }

  out.push(...freeTermsLines(entry));

  if (cfg && opts.fleetStatsCountsIt(cfg)) {
    out.push(
      `We also count ${cfg.shortName}'s Starlink aircraft ourselves: get_fleet_stats has today's count.`
    );
  }
  const own = cfg ? siteForAirline(cfg.code, true) : null;
  const timeline = hubTimelineHref(SITES.airline, entry);
  out.push(
    [
      `Page: ${airlinePageUrl(entry)}`,
      own ? `${cfg?.shortName}'s own tracker: https://${own.canonicalHost}/` : null,
      timeline ? `Dated record, replaced statements included: ${HUB}${timeline}` : null,
    ]
      .filter((l): l is string => l !== null)
      .join("\n")
  );
  out.push(
    "This is the airline as a whole, not a check of one flight: nothing here names the aircraft on a flight."
  );
  return out.join("\n\n");
}

const listNames = (names: string[]) => listWords(names, "and");

function newestWords(entry: AirlineFactsEntry): string {
  const stamp = factsStamp(entry);
  if (!stamp.date) return "no dated source";
  return stamp.label === "updated"
    ? `newest dated source ${longSourceDate(stamp.date)}`
    : `undated source, checked ${longSourceDate(stamp.date)}`;
}

/** Every airline held, under the hub home's groups, each with its stage, the
 * date of its newest source and its page. */
export function airlineListText(stat: TrackedStat): string {
  // Each entry as the one-airline answer and its page read it. The typed
  // entries dated Alaska and Hawaiian by the chart fact typed on October 26
  // while the answer for either one led with the stored chart of December 1.
  const roster = AIRLINE_FACTS.map((entry) => chartLedEntry(entry));
  const opening = hubTimelineOpening(roster, hubTimelineAirlines(roster));
  const staged = roster.map((entry) => ({ entry, info: listedStage(entry, stat) }));
  const row = ({ entry, info }: (typeof staged)[number]) =>
    `• ${entry.name} (${entry.iata}): ${info.label}; ${newestWords(entry)}; ${airlinePageUrl(entry)}`;

  const grouped = new Set<string>();
  const sections: string[] = [];
  for (const group of GRID_GROUPS) {
    const members = staged.filter((s) => group.stages.includes(s.info.stage));
    for (const s of group.stages) grouped.add(s);
    if (members.length === 0) continue;
    sections.push([`${group.heading} (${members.length}):`, ...members.map(row)].join("\n"));
  }
  // A stage the home's groups don't name yet still lists its airlines.
  const rest = staged.filter((s) => !grouped.has(s.info.stage));
  for (const stage of new Set(rest.map((s) => s.info.stage))) {
    const members = rest.filter((s) => s.info.stage === stage);
    sections.push([`${stage} (${members.length}):`, ...members.map(row)].join("\n"));
  }

  // "Track", not "count": Qatar's stage is the /airlines row's too, but its
  // aircraft are tracked by type, and get_fleet_stats holds no count of them.
  const tracked = staged.filter(({ entry }) => hubTracksAircraft(entry, stat));
  const byChart = tracked
    .filter(({ entry }) => {
      const s = entry.trackedCode && stat(entry.trackedCode);
      return s && rowLead(s).own;
    })
    .map(
      (s) => ` (for ${s.entry.shortName}, its own chart's count, while that is higher than ours)`
    )
    .join("");
  const ownStages =
    tracked.length > 0
      ? ` A stage comes from those statements too, except for ${listNames(tracked.map((s) => s.entry.shortName))}: we track their aircraft ourselves, and their stage follows our own counts and programme notes${byChart}, as on ${HUB}/airlines.`
      : " A stage comes from those statements too.";

  return [
    opening,
    ...sections,
    `Each date is that of a statement held with a source.${ownStages} Call this tool with an airline's name, IATA code or page slug for the statements themselves. An airline not listed is one we hold no dated statement from, which is not a "no".`,
  ]
    .filter((s): s is string => Boolean(s))
    .join("\n\n");
}

/** For an ask that names no airline held. Never a "no", and never the ask's
 * own text. */
export const NOT_HELD_TEXT = `We hold no dated statement from an airline matching that name or code. That is not a "no": nothing held says either way. Call this tool with no airline for the ${AIRLINE_FACTS.length} airlines we do hold, then ask by the IATA code shown there: an ICAO code is understood only if it is ${ICAO_CODES_HELD}. The list is also at ${HUB}/airlines.`;

/** Does get_fleet_stats on the hub's server count this airline? */
export const hubCountsFleet = (cfg: AirlineConfig) =>
  publicAirlines().some((a) => a.code === cfg.code);
