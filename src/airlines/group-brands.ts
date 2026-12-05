/**
 * The brands an airline page answers for, each with where it stands and the
 * dated fact that says so. A page that answers for one brand has none.
 *
 * A brand with a flight code stands exactly where a flight lookup under that
 * code puts it: its standing, its fact and its words are read from that
 * answer (untracked-airline.ts), never worked out a second time here. A brand
 * the lookup has no answer for is listed only where a held fact names it, and
 * is said to have no fact of its own. A brand with no code of its own carries
 * its line in the roster.
 */

import { passedGoalSuffix } from "./fact-goal";
import {
  type AirlineFactsEntry,
  type RolloutFact,
  type RolloutFactsStatus,
  factStamp,
  factsBySlug,
  formatFactDate,
} from "./rollout-facts";
import { untrackedAirlineInfo } from "./untracked-airline";

/** flying: a fact reports Starlink in service. announced: a plan, and no
 * report of an aircraft flying. other: any other standing a lookup gives.
 * named: no fact of its own; a fact about a sister airline names it.
 * written: no code of its own; its line is the roster's. */
type BrandKind = "flying" | "announced" | "other" | "named" | "written";

export interface BrandLine {
  name: string;
  /** The alias that redirects to this page for the brand, and the id of its
   * own line there. */
  anchor?: string;
  kind: BrandKind;
  status: RolloutFactsStatus;
  /** Set where the roster words the brand's standing itself. */
  statusLabel?: string;
  /** The words held are its group's, not the airline's own. */
  byGroup: boolean;
  /** The dated fact the line rests on. */
  fact: RolloutFact;
  /** Where `byGroup`: the entry's fact in which the group itself speaks, when
   * `fact` is a report that names no announcer. */
  groupPlan?: RolloutFact;
  /** The brand's line where it stands alone. */
  own: string;
  /** False where `own` is worded for this brand alone and no shared sentence
   * says the same of several. */
  shares: boolean;
}

export interface BrandGroup {
  kind: BrandKind;
  status: RolloutFactsStatus;
  statusLabel?: string;
  brands: BrandLine[];
  text: string;
  /** Each distinct fact the group's brands rest on, with the brands it is
   * for. `groupPlan` marks the fact that carries "the plan is their group's",
   * which is for all of them. */
  sources: Array<{ fact: RolloutFact; names: string[]; groupPlan?: true }>;
}

const NO_REPORT = "we hold no report of an aircraft flying with it";

/** A flying brand's answer in a reader's words. The lookup holds none for a
 * flying code (its lead is "What we know about …"), so the answer is worded
 * from the standing alone: an airline still installing flies Starlink on part
 * of its fleet. Any other flying standing keeps the stage word and no opener. */
const FLYING_ANSWER: Partial<Record<RolloutFactsStatus, { pill: string; opens: string }>> = {
  installing: { pill: "Part of the fleet", opens: "Yes, on part of" },
};

/** "Cebu Pacific's announcement of Jul 14, 2026": whose a fact is, where it
 * speaks for exactly one brand of the entry and carries its source's date. */
function announcementOf(entry: AirlineFactsEntry, fact: RolloutFact): string | null {
  const [code, ...others] = fact.brands ?? [];
  if (!code || others.length > 0 || !fact.asOf) return null;
  const speaker =
    code === entry.iata
      ? (entry.ownBrand?.name ?? entry.titleName ?? entry.shortName)
      : entry.brandCodes?.[code]?.name;
  return speaker ? `${speaker}'s announcement of ${formatFactDate(fact.asOf)}` : null;
}

function codeBrand(
  entry: AirlineFactsEntry,
  code: string,
  name: string,
  alias: string | undefined,
  byGroup: boolean,
  groupFact?: string,
  starts?: string
): BrandLine | null {
  const info = untrackedAirlineInfo(`${code}1`);
  if (!info) {
    // The newest current fact that names it speaks for another brand.
    const naming = entry.facts
      .filter((f) => !f.superseded && f.fact.includes(name))
      .sort((a, b) => factStamp(b).date.localeCompare(factStamp(a).date))[0];
    const announcement = naming && announcementOf(entry, naming);
    if (!naming || !announcement) return null;
    return {
      name,
      anchor: alias,
      kind: "named",
      status: entry.status,
      // Short: a pill does not wrap, and a longer one is wider than a phone
      // at a large text size. The sentence beside it says the rest.
      statusLabel: "Named only",
      byGroup: false,
      fact: naming,
      own: `We hold no Starlink announcement from ${name} itself. ${announcement} names it: ${naming.fact}${passedGoalSuffix(naming)}`,
      shares: true,
    };
  }
  const fact = entry.facts.find((f) => f.fact === info.fact);
  if (!fact) return null;
  // The lookup names an entry's own code by the entry's short name, which for
  // a page titled after several brands is not the one brand's name.
  const lead = info.lead.replace(info.airline, name);
  const base = { name, anchor: alias, status: info.status, fact };
  if (info.flying) {
    const answer = FLYING_ANSWER[info.status];
    return {
      ...base,
      kind: "flying",
      statusLabel: answer?.pill,
      byGroup: false,
      own: `${answer ? `${answer.opens} its fleet. ${fact.fact}` : fact.fact}${passedGoalSuffix(fact)}`,
      shares: true,
    };
  }
  if (info.status !== "announced") {
    return { ...base, kind: "other", byGroup: false, own: `${lead}.`, shares: false };
  }
  const groups = byGroup ? " The plan is its group's." : "";
  const groupPlan = byGroup
    ? entry.facts.find((f) => !f.superseded && f.source.url === groupFact && f !== fact)
    : undefined;
  return {
    ...base,
    kind: "announced",
    // The brand's own start, where its own fact gives one: the page's pill
    // names a year, and the panel must not leave it out for the brands it
    // holds for.
    ...(starts ? { statusLabel: starts } : {}),
    byGroup,
    ...(groupPlan ? { groupPlan } : {}),
    own: `${lead}.${groups}`,
    // Only the plain "not yet" is said of several at once: a lead that says a
    // rollout is underway, or bounds the clause by a trial, is one brand's.
    shares: lead === `Not yet: Starlink is announced for ${name}, and ${NO_REPORT}`,
  };
}

/** Every brand of the entry, its own first; empty unless the entry answers
 * for more than one and each can be placed. */
export function brandLines(entry: AirlineFactsEntry): BrandLine[] {
  const coded = Object.entries(entry.brandCodes ?? {});
  const shared = entry.sharedCodeBrands ?? [];
  if (entry.trackedCode || coded.length + shared.length === 0) return [];
  const own = codeBrand(
    entry,
    entry.iata,
    entry.ownBrand?.name ?? entry.titleName ?? entry.shortName,
    entry.ownBrand?.alias,
    false,
    undefined,
    entry.ownBrand?.starts
  );
  if (!own || own.kind === "named") return [];
  const lines: BrandLine[] = [own];
  for (const [code, brand] of coded) {
    const line = codeBrand(
      entry,
      code,
      brand.name,
      brand.alias,
      Boolean(brand.namedByGroup),
      brand.groupFact,
      brand.starts
    );
    if (line) lines.push(line);
  }
  for (const brand of shared) {
    const fact = entry.facts.find((f) => !f.superseded && f.source.url === brand.fact);
    if (!fact) continue;
    lines.push({
      name: brand.name,
      anchor: brand.alias,
      kind: "written",
      status: "not_starlink",
      statusLabel: brand.statusLabel,
      byGroup: false,
      fact,
      own: brand.line,
      shares: false,
    });
  }
  return lines.length > 1 ? lines : [];
}

function sharedText(entry: AirlineFactsEntry, byGroup: boolean, brands: BrandLine[]): string {
  const [first] = brands;
  const { kind } = first;
  const many = brands.length > 1;
  if (kind === "flying") {
    const answer = FLYING_ANSWER[first.status];
    const opens = answer
      ? `${answer.opens} ${many ? "each airline's" : "its"} fleet`
      : "Flying with Starlink";
    return `${opens}, by the dated facts we hold. The newest ${many ? "for each is" : "is"} linked below.`;
  }
  if (!many) return first.own;
  if (kind === "named") {
    const announcement = announcementOf(entry, first.fact);
    return `We hold no Starlink announcement from any of these airlines themselves. ${announcement} names each of them, and is linked below.`;
  }
  return `Not yet: Starlink is announced for each, and ${NO_REPORT} at ${brands.length === 2 ? "either" : "any"} of them.${byGroup ? " The plan is their group's." : ""}`;
}

/** The brands grouped by where they stand, in the order they are listed. */
export function brandGroups(entry: AirlineFactsEntry): BrandGroup[] {
  const groups = new Map<string, BrandLine[]>();
  for (const line of brandLines(entry)) {
    const key = line.shares
      ? `${line.kind}|${line.status}|${line.byGroup}|${line.statusLabel ?? ""}`
      : `one|${line.name}`;
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  return [...groups.values()].map((brands) => {
    const [first] = brands;
    const sources: BrandGroup["sources"] = [];
    for (const b of brands) {
      const held = sources.find((s) => s.fact === b.fact);
      if (held) held.names.push(b.name);
      else sources.push({ fact: b.fact, names: [b.name] });
    }
    // Said once for the group, after the facts its brands rest on.
    for (const b of brands) {
      if (b.groupPlan && !sources.some((s) => s.fact === b.groupPlan)) {
        sources.push({ fact: b.groupPlan, names: [], groupPlan: true });
      }
    }
    return {
      kind: first.kind,
      status: first.status,
      statusLabel: first.statusLabel,
      brands,
      text: sharedText(entry, first.byGroup, brands),
      sources,
    };
  });
}

/**
 * The page id of each dated row a brand's line rests on, so the panel can
 * lead to the row itself: "fact-" and the row's date, numbered where two
 * linked rows share a date. Empty for a page with no panel.
 */
export function brandFactIds(entry: AirlineFactsEntry): Map<RolloutFact, string> {
  const ids = new Map<RolloutFact, string>();
  const facts = brandLines(entry).flatMap((b) => (b.groupPlan ? [b.fact, b.groupPlan] : [b.fact]));
  for (const fact of facts) {
    if (ids.has(fact)) continue;
    const base = `fact-${factStamp(fact).date}`;
    const taken = [...ids.values()].filter((id) => id === base || id.startsWith(`${base}-`)).length;
    ids.set(fact, taken ? `${base}-${taken + 1}` : base);
  }
  return ids;
}

/** The page anchor an alias's redirect carries: the line of the brand the
 * alias names, by its anchor or by its full name ("asiana-airlines" opens
 * Asiana's line), where the target page holds one, else none. */
export function brandAnchor(alias: string, targetSlug: string): string | null {
  const entry = factsBySlug(targetSlug);
  if (!entry) return null;
  const spelled = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const line =
    brandLines(entry).find((b) => b.anchor === alias) ??
    brandLines(entry).find((b) => b.anchor && spelled(b.name) === alias);
  return line?.anchor ?? null;
}
