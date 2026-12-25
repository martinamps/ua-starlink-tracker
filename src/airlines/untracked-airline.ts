/**
 * What a flight lookup may say about an airline this site doesn't answer by
 * flight: where the airline stands, the newest current rollout fact it holds,
 * with its date and source, and the airline's own way to check a flight where
 * one is on file. Never a
 * yes, a no or odds of ours: nothing held names the aircraft on such a flight.
 * An airline with no Starlink programme gets its dated fact too, worded as the
 * airline's choice (or as nothing found), not as a check of the flight.
 */

import { passedGoalNote } from "./fact-goal";
import { canonicalFlightInput } from "./flight-input";
import { hubFlightSpelling } from "./flight-number";
import { SITES } from "./registry";
import {
  AIRLINE_FACTS,
  type AirlineFactsEntry,
  type GroupBrand,
  type RolloutFact,
  type RolloutFactsStatus,
  factStamp,
  formatFactDate,
} from "./rollout-facts";

interface OwnCheck {
  /** Only what the page at `source.url` says, in this site's words; quoted
   * words are the page's own. */
  text: string;
  source: { label: string; url: string };
  /** The day the page was opened and read: these pages carry no date. */
  checked: string;
}

/**
 * How the airline itself tells a traveller whether a flight has its Wi-Fi,
 * keyed by IATA code. Held to the rollout-facts rule: an entry says only what
 * its page says, and exists only for a page that opened when read.
 */
const OWN_CHECKS: Readonly<Record<string, OwnCheck>> = {
  WN: {
    text: 'Southwest says a trip viewed in the Southwest app shows "WiFi Powered by Starlink", and that all flights are subject to last-minute aircraft changes.',
    source: {
      label: "Southwest Help Center",
      url: "https://support.southwest.com/helpcenter/article/starlink-wifi",
    },
    checked: "2026-11-25",
  },
  WS: {
    text: "WestJet says to check Wi-Fi availability for a flight in its Flight Guide within 72 hours of departure. Its help page calls the service WestJet Wi-Fi, presented by TELUS, and does not name Starlink.",
    source: {
      label: "WestJet help: WestJet Wi-Fi",
      url: "https://www.westjet.com/en-ca/help/westjet-wifi",
    },
    checked: "2026-11-25",
  },
  AC: {
    text: "Air Canada's Wi-Fi page has a tool that shows whether Wi-Fi is available on a flight in the next five days. The page does not say the tool tells Starlink from Air Canada's other Wi-Fi.",
    source: {
      label: "Air Canada: Wi-Fi onboard",
      url: "https://www.aircanada.com/ca/en/aco/home/fly/onboard/wi-fi.html",
    },
    checked: "2026-11-25",
  },
};

/** An entry answers under its own code, and a group entry under each of its
 * brands' codes too, unless that code is another entry's. An entry with
 * `flightFacts: false` answers under none. */
const answerable = AIRLINE_FACTS.filter((e) => !e.trackedCode && e.flightFacts !== false);
const byIata = new Map<string, { entry: AirlineFactsEntry; brand?: GroupBrand }>(
  answerable.map((entry) => [entry.iata, { entry }])
);
for (const entry of answerable) {
  for (const [code, brand] of Object.entries(entry.brandCodes ?? {})) {
    if (!byIata.has(code)) byIata.set(code, { entry, brand });
  }
}

export interface UntrackedAirlineInfo {
  /** The name a headline uses. A group entry (IAG, Lufthansa Group) answers
   * under the brand whose code it carries. */
  airline: string;
  iata: string;
  /** "installing" | "complete" | "trial" | "announced" | "not_starlink". */
  status: RolloutFactsStatus;
  status_label: string;
  /** False when nothing flies with Starlink: announced and not yet flying, or
   * no Starlink programme at all. */
  flying: boolean;
  /** The words that open the answer: a dated "not yet" when Starlink is
   * announced and nothing flies, the airline's other choice when it has made
   * one, "no Starlink deal announced" when it has announced none, and for an
   * airline flying Starlink its entry's summary, which says where it stands
   * across its fleet. */
  lead: string;
  /** "As of Oct 8, 2026", or "Checked Nov 17, 2026" for an undated page. */
  dated: string;
  fact: string;
  /** Exactly one of these: `as_of` is the source's own date, `checked` the day
   * an undated page was read. YYYY-MM-DD, or YYYY-MM. */
  as_of?: string;
  checked?: string;
  source: { label: string; url: string; second_hand?: true };
  /** Only once a date `fact` names for something then ahead is over: what we
   * hold on it since, or that we hold nothing later (fact-goal.ts). Ours, not
   * the source's. The lead is chosen by where the airline stands and the fact
   * by its date, so without this a "Not yet" kept printing beside "due to go
   * live in early 2026" long after. */
  date_passed?: string;
  /** Why this is no answer for the flight asked about. */
  caveat: string;
  /** This airline's page on the hub. */
  page: string;
  how_to_check?: { text: string; checked: string; source: { label: string; url: string } };
  /** The whole of the above as one paragraph, for a surface that prints text. */
  summary: string;
}

/** The current fact with the latest date, a source-dated one before a merely
 * checked one of the same day, and the brand's own words before the group's of
 * the same day and kind. In a group entry only facts that speak for the brand
 * whose code the flight carries, or for the whole group, compete; under the
 * entry's own code the group's newest fact answers where that brand has none,
 * and under another brand's code nothing does. */
function newestCurrentFact(
  entry: AirlineFactsEntry,
  iata: string,
  ownOnly: boolean
): RolloutFact | null {
  const current = entry.facts.filter((f) => !f.superseded);
  const ownBrand = current.filter((f) => !f.brands || f.brands.includes(iata));
  const pool = ownBrand.length > 0 || ownOnly ? ownBrand : current;
  const rank = (f: RolloutFact) =>
    `${factStamp(f).date}${f.asOf ? "1" : "0"}${f.brands?.includes(iata) ? "1" : "0"}`;
  return pool.sort((a, b) => rank(b).localeCompare(rank(a)))[0] ?? null;
}

function iataPrefix(flightNumber: string): string | null {
  return canonicalFlightInput(flightNumber).match(/^([A-Z][A-Z0-9]|\d[A-Z])\d{1,4}$/)?.[1] ?? null;
}

const sentence = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);

/** "As of Oct 8, 2026" for a source-dated fact, "Checked Nov 17, 2026" for an
 * undated page. */
function stampWords(stamp: ReturnType<typeof factStamp>): string {
  return `${stamp.label === "as of" ? "As of" : "Checked"} ${formatFactDate(stamp.date)}`;
}

/** The system a `chose` entry's status label names ("Chose Amazon Leo"). The
 * lead carries it because the newest fact need not name it: a later note on
 * Wi-Fi in general would otherwise leave the answer saying only "another
 * system". */
function chosenSystem(entry: Standing): string {
  return entry.statusLabel?.match(/^Chose (.+)$/)?.[1] ?? "another system";
}

/** The words that open the fact: a dated "not yet" where nothing flies. An
 * airline we found no Starlink deal from is never called a no: silence is an
 * absence of evidence (rollout-facts.ts, `negative`). The words are about a
 * deal, not about any mention of Starlink: an airline that names Starlink as
 * one bidder in a tender has still announced no deal. */
function leadWords(entry: Standing, airline: string, standingSummary?: string): string {
  if (entry.status === "not_starlink") {
    return entry.negative === "chose"
      ? `${airline} has no Starlink programme: it chose ${chosenSystem(entry)}`
      : `We have found no Starlink deal announced by ${airline}`;
  }
  if (entry.status !== "announced") {
    const opens = `What we know about ${airline}`;
    // Every surface ends the lead with a full stop of its own.
    return standingSummary ? `${opens}: ${standingSummary.replace(/\.$/, "")}` : opens;
  }
  const noReport = `we hold no report of an aircraft flying with it${entry.trialAside ? ` ${entry.trialAside}` : ""}`;
  return entry.saysUnderway
    ? `${airline} says its Starlink rollout is underway, and ${noReport}`
    : `Not yet: Starlink is announced for ${airline}, and ${noReport}`;
}

/**
 * What a flying airline's lead says after its name: the entry's summary, the
 * one text here written to say where Starlink stands across the airline's
 * fleet. The newest fact alone can be a side note (one airport's Wi-Fi
 * listing, a subsidiary's plan), and the other standings' leads already say
 * where the airline stands. A group brand answering under its own code has no
 * summary of its own: the entry's is the group's, and it keeps the bare lead
 * before its own fact.
 */
function standingSummaryOf(entry: AirlineFactsEntry, brand: GroupBrand | undefined) {
  return brand ? undefined : entry.summary;
}

/** What the lead and caveat are worded from: the entry's own, or a group
 * brand's where it has a standing of its own. */
type Standing = Pick<AirlineFactsEntry, "status" | "negative" | "saysUnderway" | "trialAside"> & {
  statusLabel?: string;
};

function standingOf(entry: AirlineFactsEntry, brand: GroupBrand | undefined): Standing {
  return brand?.standing ? { status: brand.standing.status } : entry;
}

const SCOPE_NOTE =
  "This is the airline-wide picture, not an answer for this flight: nothing we hold names the aircraft on it.";
const PLAN_NOTE = "This is the airline's plan, not a check of this flight.";
const GROUP_PLAN_NOTE = "This is its group's plan, not a check of this flight.";
const CHOICE_NOTE = "This is the airline's own choice of system, not a check of this flight.";
const SILENCE_NOTE =
  "Finding no announced deal is not proof there is none, and this is not a check of this flight.";

function caveatFor(entry: Standing, brand?: GroupBrand): string {
  if (entry.status === "not_starlink") {
    return entry.negative === "chose" ? CHOICE_NOTE : SILENCE_NOTE;
  }
  if (entry.status !== "announced" || entry.saysUnderway) return SCOPE_NOTE;
  return brand?.namedByGroup ? GROUP_PLAN_NOTE : PLAN_NOTE;
}

function summaryOf(info: Omit<UntrackedAirlineInfo, "summary">): string {
  const how = info.how_to_check
    ? ` To check for yourself: ${sentence(info.how_to_check.text)} (Source: ${info.how_to_check.source.label}, ${info.how_to_check.source.url}, read ${formatFactDate(info.how_to_check.checked)}.)`
    : "";
  const passed = info.date_passed ? ` ${info.date_passed}` : "";
  return `${info.lead}. ${info.dated}: ${sentence(info.fact)} (Source: ${info.source.label}, ${info.source.url}.)${passed} ${info.caveat}${how} More: ${info.page}`;
}

/**
 * The dated fact for the airline a flight number names, by its IATA code or
 * its ICAO one (SWA123 is Southwest's), or null: a number that isn't
 * code-plus-digits, an airline with no entry, or one answered by flight
 * elsewhere on this site.
 */
export function untrackedAirlineInfo(
  flightNumber: string,
  nowMs: number = Date.now()
): UntrackedAirlineInfo | null {
  const iata = iataPrefix(hubFlightSpelling(flightNumber));
  const found = iata ? byIata.get(iata) : undefined;
  if (!found || !iata) return null;
  const { entry, brand } = found;
  const fact = newestCurrentFact(entry, iata, Boolean(brand));
  if (!fact) return null;
  const stamp = factStamp(fact);
  const own = OWN_CHECKS[iata];
  // An entry titled after several brands ("Frontier + Cebu Pacific") answers
  // its own code under that code's one airline.
  const airline = brand?.name ?? entry.ownBrand?.name ?? entry.titleName ?? entry.shortName;
  const standing = standingOf(entry, brand);
  const passed = passedGoalNote(fact, nowMs);
  const flying = standing.status !== "announced" && standing.status !== "not_starlink";
  const info: Omit<UntrackedAirlineInfo, "summary"> = {
    airline,
    iata,
    status: standing.status,
    status_label: brand?.standing?.statusLabel ?? entry.statusLabel,
    flying,
    lead: leadWords(standing, airline, standingSummaryOf(entry, brand)),
    dated: stampWords(stamp),
    fact: fact.fact,
    ...(stamp.label === "as of" ? { as_of: stamp.date } : { checked: stamp.date }),
    source: {
      label: fact.source.label,
      url: fact.source.url,
      ...(fact.source.secondHand ? { second_hand: true as const } : {}),
    },
    ...(passed ? { date_passed: passed } : {}),
    caveat: caveatFor(standing, brand),
    page: `https://${SITES.airline.canonicalHost}/airlines/${entry.slug}`,
    ...(own ? { how_to_check: { text: own.text, checked: own.checked, source: own.source } } : {}),
  };
  return { ...info, summary: summaryOf(info) };
}

/**
 * Hawaiian's own HA code no longer sells a flight: its flights carry Alaska's
 * AS code, and the registry answers them in the AS800-1299 blocks. A traveller
 * holding an old HA number is told which number to use.
 */
export const RETIRED_CODE_NOTES: Readonly<Record<string, string>> = {
  HA: "Hawaiian's flights now carry Alaska's AS code: the HA code was retired on April 22, 2026. Look this flight up by the AS number on the booking.",
};

export function retiredCodeNote(flightNumber: string): string | null {
  const iata = iataPrefix(flightNumber);
  return iata ? (RETIRED_CODE_NOTES[iata] ?? null) : null;
}

/** The code each retired code's flights are sold under today. */
const RETIRED_CODE_SOLD_AS: Readonly<Record<string, string>> = { HA: "AS" };

/**
 * The note for the site of the airline that sells the retired code's flights
 * today, where "the AS number" is a number its own check answers. Any other
 * single-airline site stays silent: it never names an airline that isn't its own.
 */
export function retiredCodeNoteFor(siteIata: string, flightNumber: string): string | null {
  const iata = iataPrefix(flightNumber);
  return iata && RETIRED_CODE_SOLD_AS[iata] === siteIata ? RETIRED_CODE_NOTES[iata] : null;
}
