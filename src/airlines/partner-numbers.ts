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
 */

interface PartnerBlock {
  from: number;
  to: number;
  /** "mostly": partners were seen flying it. "maybe": nobody was. */
  partners: "mostly" | "maybe";
}

const PARTNER_BLOCKS: Record<string, readonly PartnerBlock[]> = {
  // Above the numbers United flies itself or as United Express (OWN_NUMBERS).
  // Our own planes fly a charter or a ferry there now and then.
  UA: [{ from: 7000, to: 9999, partners: "mostly" }],
  AS: [
    { from: 2600, to: 2999, partners: "maybe" },
    { from: 3500, to: 3999, partners: "maybe" },
    { from: 4000, to: 8999, partners: "mostly" },
  ],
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
