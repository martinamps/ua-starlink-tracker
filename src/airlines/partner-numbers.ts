/**
 * The flight-number blocks an airline sells partners' flights under, or may:
 * on such a number the airline's own fleet says nothing. Read by the registry's
 * bands, the predictor and the pages, in the browser too, so it imports nothing.
 *
 * Alaska's, as read on 26 Dec 2026. In the US DOT's on-time record (every
 * domestic flight, Nov 2025 to Oct 2026) its regional jets flew AS2000-2599
 * (Horizon) and AS3000-3499 (SkyWest), 171,432 flights, and no other number.
 * The published schedules put American, British Airways, Qantas, Qatar,
 * Finnair, Condor and others on AS4000-8999. Between those, neither source
 * shows a flight, and two that our own records hold were no regional jets:
 * AS3971 flew London to Seattle, AS3992 Auckland to Honolulu by Pago Pago.
 * AS9000 up is Alaska's own charters and positioning.
 *
 * United's, as read on 27 Dec 2026. The same record holds 2.06 million flights
 * sold as United's from July 2025 to October 2026, and none above UA6379; our
 * own schedules of 13 to 26 Dec 2026, Mexico and Canada among them, end at
 * UA6376. The published schedules put partners on UA6455 up (Airlink's UA6475,
 * flydubai's UA6532, Lufthansa's UA8839) and none of United's own; neither
 * source shows a flight on UA6380-6454. UA8100-8299 is two things: partners
 * are sold there (at least 69 of the 200), and our records show United's own
 * charters and ferries, on another route each time.
 *
 * Aer Lingus's, from the published schedules of 26 Dec 2026: its own flights
 * end at EI3930, and every number seen from EI7000 up is American's or British
 * Airways' (EI7113 to Dallas, EI8325 to London). Iberia flies a few below
 * (EI5791), on European routes that its statement doesn't cover anyway.
 */

interface PartnerBlock {
  from: number;
  to: number;
  /** "mostly": partners were seen flying it. "maybe": nobody was. */
  partners: "mostly" | "maybe";
}

const PARTNER_BLOCKS: Record<string, readonly PartnerBlock[]> = {
  // Above the numbers United flies itself or as United Express (OWN_NUMBERS).
  UA: [
    { from: 6380, to: 8099, partners: "mostly" },
    { from: 8100, to: 8299, partners: "maybe" },
    { from: 8300, to: 9999, partners: "mostly" },
  ],
  AS: [
    { from: 2600, to: 2999, partners: "maybe" },
    { from: 3500, to: 3999, partners: "maybe" },
    { from: 4000, to: 8999, partners: "mostly" },
  ],
  EI: [{ from: 7000, to: 9999, partners: "mostly" }],
};

/** The block a number of the airline falls in, null for its own numbers. */
export const partnerBlock = (iata: string, n: number): PartnerBlock | null =>
  PARTNER_BLOCKS[iata]?.find((b) => n >= b.from && n <= b.to) ?? null;

/** "United's own planes", for the airline whose number it is. */
export const ownPlanes = (fn: string): string =>
  `${fn.startsWith("UA") ? "United" : "Alaska"}'s own planes`;

const blockOf = (fn: string): PartnerBlock | null => {
  const m = fn.match(/^([A-Z]{2})(\d{1,4})$/);
  return m ? partnerBlock(m[1], Number(m[2])) : null;
};

/** The ticket number (UA8839, AS4618) is in a block partners fly, or may. */
export const isPartnerNumber = (fn: string): boolean => blockOf(fn) !== null;

/** Whose flight the number is, as far as its block tells. */
export function partnerFlightClause(fn: string): string {
  const block = blockOf(fn);
  if (block?.partners !== "mostly") return `A partner airline may fly ${fn}`;
  const iata = fn.slice(0, 2);
  return `${iata}${block.from} to ${iata}${block.to} are mostly flights that partner airlines fly`;
}

/** All that we know of its Wi-Fi, where the airline's odds are by aircraft type. */
export const partnerWifi = (fn: string): string =>
  `${partnerFlightClause(fn)}, and we can't tell which Wi-Fi a partner's plane has.`;

/** The whole answer to give for one: no odds, and who can say more. */
export const partnerWifiUnknown = (fn: string): string =>
  `${partnerWifi(fn)} Your booking names the airline that flies it.`;

/** partnerOddsNote for a search description, which has room for a few words. */
export const PARTNER_TOO = "A partner airline may fly it too.";

/** What to say beside odds that a partner's number keeps, since the airline
 * flew it too: whose planes they are about. Null for every other number. */
export const partnerOddsNote = (fn: string): string | null =>
  isPartnerNumber(fn)
    ? `These odds are only for ${ownPlanes(fn)}. A partner airline may fly ${fn} too, and we can't tell which Wi-Fi a partner's plane has. Your booking names the airline that flies it.`
    : null;
