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

import {
  type AirlineFactsEntry,
  type RolloutFact,
  type RolloutFactsStatus,
  factStamp,
  factsBySlug,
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
  /** Each distinct fact the group's brands rest on, with the brands it is for. */
  sources: Array<{ fact: RolloutFact; names: string[] }>;
}

const NO_REPORT = "we hold no report of an aircraft flying with it";

function codeBrand(
  entry: AirlineFactsEntry,
  code: string,
  name: string,
  alias: string | undefined,
  byGroup: boolean
): BrandLine | null {
  const info = untrackedAirlineInfo(`${code}1`);
  if (!info) {
    // The newest current fact that names it speaks for another brand.
    const naming = entry.facts
      .filter((f) => !f.superseded && f.fact.includes(name))
      .sort((a, b) => factStamp(b).date.localeCompare(factStamp(a).date))[0];
    if (!naming) return null;
    return {
      name,
      anchor: alias,
      kind: "named",
      status: entry.status,
      statusLabel: "No fact of its own",
      byGroup: false,
      fact: naming,
      own: `${name} is named in the dated fact below, which speaks for another airline of its group. We hold no dated fact of ${name}'s own.`,
      shares: true,
    };
  }
  const fact = entry.facts.find((f) => f.fact === info.fact);
  if (!fact) return null;
  // The lookup names an entry's own code by the entry's short name, which for
  // a page titled after several brands is not the one brand's name.
  const lead = info.lead.replace(info.airline, name);
  const base = { name, anchor: alias, status: info.status, fact };
  if (info.flying) return { ...base, kind: "flying", byGroup: false, own: fact.fact, shares: true };
  if (info.status !== "announced") {
    return { ...base, kind: "other", byGroup: false, own: `${lead}.`, shares: false };
  }
  const groups = byGroup ? " The plan is its group's." : "";
  return {
    ...base,
    kind: "announced",
    byGroup,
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
    false
  );
  if (!own || own.kind === "named") return [];
  const lines: BrandLine[] = [own];
  for (const [code, brand] of coded) {
    const line = codeBrand(entry, code, brand.name, brand.alias, Boolean(brand.namedByGroup));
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

function sharedText(kind: BrandKind, byGroup: boolean, brands: BrandLine[]): string {
  const many = brands.length > 1;
  if (kind === "flying") {
    return `Flying with Starlink, by the dated facts we hold. The newest ${many ? "for each is" : "is"} below.`;
  }
  if (kind === "named") {
    return many
      ? "Each is named in the dated fact below, which speaks for another airline of the group. We hold no dated fact of their own."
      : brands[0].own;
  }
  if (!many) return brands[0].own;
  return `Not yet: Starlink is announced for each, and ${NO_REPORT} at any of them.${byGroup ? " The plan is their group's." : ""}`;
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
    return {
      kind: first.kind,
      status: first.status,
      statusLabel: first.statusLabel,
      brands,
      text: sharedText(first.kind, first.byGroup, brands),
      sources,
    };
  });
}

/** The page anchor an alias's redirect carries: the alias itself where the
 * target page holds a line for that brand, else none. */
export function brandAnchor(alias: string, targetSlug: string): string | null {
  const entry = factsBySlug(targetSlug);
  if (!entry) return null;
  return brandLines(entry).some((b) => b.anchor === alias) ? alias : null;
}
