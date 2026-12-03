/**
 * The one definition of "this tail has Starlink", as a SQL predicate and its
 * JS twin. Headline counts, /fleet families, type pages, hub cards, the verdict
 * engine and the assignment log all read it from here; tests/equipped.test.ts
 * pins the two forms to each other.
 *
 * The evidence, strongest first:
 *  1. united_fleet settled the tail 'negative' — the verifier's own
 *     observation. Outranks any listing, whatever it says.
 *  2. starlink_planes.verified_wifi names another provider: listed, then
 *     observed on something else.
 *  3. starlink_planes.verified_wifi = 'Starlink': listed and observed.
 *  4. listed and never observed, while the sheet's own hangar note says the
 *     jet is in for its Starlink fit, or that it is due in for a shop visit
 *     (an induction note, held from then through the visit) (sheet_mod_notes,
 *     holding). The listing ran ahead of the install: not
 *     equipped until the note lapses or we observe Starlink. A note never
 *     outranks an observation, so a stranger's cell can only withdraw the
 *     sheet's own unobserved listing; an induction note yields to a single
 *     Starlink read, since the jet can't be flying with it otherwise.
 *  5. listed (sheet, discovery, type rule, community guide), not yet observed.
 *  6. not listed, but united_fleet says 'confirmed' (a settle the listing
 *     hasn't caught up with). Evidence, not equipped: every count starts
 *     from the listing.
 * Equipped = 3 or 5.
 */

import type { StarlinkStatus, WifiProvider } from "../../types";

export type TailEvidence =
  | "settled_negative"
  | "verified_other"
  | "verified"
  | "in_mod"
  | "listed"
  | "fleet_confirmed"
  | "unknown";

export interface TailEvidenceInput {
  /** The tail's starlink_planes row, or null when it isn't listed. */
  listed: { verified_wifi: string | null } | null;
  /** The tail's united_fleet row, or null when it isn't on the roster. */
  fleet: { starlink_status: string | null } | null;
  /** A hangar note holds for the tail: modHoldSql, or its twin modNoteHolds. */
  inMod?: boolean;
}

export function tailEvidence({ listed, fleet, inMod }: TailEvidenceInput): TailEvidence {
  if (fleet?.starlink_status === "negative") return "settled_negative";
  if (listed) {
    if (listed.verified_wifi === null) return inMod ? "in_mod" : "listed";
    return listed.verified_wifi === "Starlink" ? "verified" : "verified_other";
  }
  return fleet?.starlink_status === "confirmed" ? "fleet_confirmed" : "unknown";
}

export function isEquipped(e: TailEvidence): boolean {
  return e === "verified" || e === "listed";
}

/** The two tiers an equipped tail is shown and counted in. */
export type EquippedTier = "verified" | "listed";

const READS_STARLINK = /^\s*starlink\s*$/i;

/**
 * The tier of an equipped tail, for every surface that splits the count:
 * /fleet's squares, the tail page's answer, /api/data's fleetStats and
 * /api/mismatches' counted_* keys. "verified" while a settled reading of ours
 * (verified_wifi) names Starlink on the tail, on a listing or on the roster:
 * the consensus clears a listing's verdict while its newest reads are mixed,
 * and the roster's own settled reading still stands then. "listed" otherwise,
 * a first-read count among them: one read settles nothing. Ask it only of a tail
 * the one definition counts; it says nothing about whether a tail is equipped.
 */
export function equippedTier(i: {
  /** A listing of the tail carries verified_wifi = 'Starlink' (listedVerifiedSql). */
  listedVerified: boolean;
  /** The roster's reading, united_fleet.verified_wifi. */
  fleetWifi: string | null | undefined;
}): EquippedTier {
  return i.listedVerified || READS_STARLINK.test(i.fleetWifi ?? "") ? "verified" : "listed";
}

/** The provider buckets an equipped tail renders in: "verified" and "listed". */
export function isStarlinkProvider(p: WifiProvider): boolean {
  return p === "starlink" || p === "starlink_listed";
}

/**
 * The assignment log's 1/0/null: any positive evidence is 1, any negative 0,
 * null when the tail is in neither table.
 */
export function starlinkFlag(e: TailEvidence): 1 | 0 | null {
  if (e === "unknown") return null;
  return e === "settled_negative" || e === "verified_other" || e === "in_mod" ? 0 : 1;
}

/** united_fleet status that a starlink_planes verified_wifi implies (null = unverified). */
export function fleetStatusFromWifi(verifiedWifi: string | null): StarlinkStatus {
  if (verifiedWifi === null) return "unknown";
  return verifiedWifi === "Starlink" ? "confirmed" : "negative";
}

// equippedSql's own alias for the settle probe, so it never collides with a
// caller's uf/united_fleet alias.
const NEG = "_neg";

/**
 * SQL over starlink_verification_log (unqualified columns): a clean Starlink
 * read of the tail on united.com.
 */
export const UNITED_STARLINK_READ_WHERE = `tail_confirmed = 1 AND has_starlink = 1
  AND source = 'united' AND error IS NULL`;

/**
 * SQL: the sheet_mod_notes row aliased `n` still speaks for its tail on
 * `today` (a SQL date expression, UTC). An induction note's fit is still
 * ahead, so any Starlink read of ours ends it; a hangar note's doesn't.
 * getSheetModNotes reads notes through it, so the JS twin modNoteHolds sees
 * only notes that stand.
 */
export function modNoteStandsSql(n: string, today = "date('now')"): string {
  return `${n}.holds_until >= ${today}
        AND (${n}.induction = 0 OR NOT EXISTS (
          SELECT 1 FROM starlink_verification_log _slr
          WHERE _slr.tail_number = ${n}.tail_number AND _slr.airline = ${n}.airline
            AND ${UNITED_STARLINK_READ_WHERE}
        ))`;
}

/**
 * SQL: a hangar note holds for the tail (evidence 4's condition): the sheet is
 * sure it is a Starlink fit, and the note stands. date('now') is UTC, as
 * holds_until is.
 */
export function modHoldSql(tailExpr: string, airlineExpr: string): string {
  return `EXISTS (
      SELECT 1 FROM sheet_mod_notes _mod
      WHERE _mod.tail_number = ${tailExpr} AND _mod.airline = ${airlineExpr}
        AND _mod.unsure = 0 AND ${modNoteStandsSql("_mod")}
    )`;
}

/**
 * SQL: the starlink_planes row aliased `sp` is equipped (evidence 3 or 5).
 * Correlated on the tail, so it embeds anywhere `sp` is in scope. Never NULL:
 * `IS`, not `=`, so a held listing with no verdict reads 0, and NOT of it
 * (listed-not-counted.ts) puts that listing on the uncounted list.
 */
export function equippedSql(sp: string): string {
  return `(${sp}.verified_wifi IS 'Starlink'
      OR (${sp}.verified_wifi IS NULL AND NOT ${modHoldSql(`${sp}.TailNumber`, `${sp}.airline`)}))
    AND NOT EXISTS (
      SELECT 1 FROM united_fleet ${NEG}
      WHERE ${NEG}.tail_number = ${sp}.TailNumber AND ${NEG}.airline = ${sp}.airline
        AND ${NEG}.starlink_status = 'negative'
    )`;
}

/** SQL: equipped and observed on Starlink (evidence 3), the "verified" tier. */
export function verifiedEquippedSql(sp: string): string {
  return `${sp}.verified_wifi = 'Starlink' AND ${equippedSql(sp)}`;
}

/** SQL: the tail in `tailExpr` has an equipped listing (under `airlineExpr`, when given). */
export function tailEquippedSql(tailExpr: string, airlineExpr?: string): string {
  const scope = airlineExpr ? ` AND _eq.airline = ${airlineExpr}` : "";
  return `EXISTS (
    SELECT 1 FROM starlink_planes _eq
    WHERE _eq.TailNumber = ${tailExpr}${scope} AND ${equippedSql("_eq")}
  )`;
}

/**
 * SQL: a listing for the tail names Starlink — evidence tier "verified" rather
 * than "listed". A correlated EXISTS, not a join, because starlink_planes has
 * no uniqueness guarantee on (TailNumber, airline) and a roster row must not
 * be able to duplicate.
 */
export function listedVerifiedSql(tailExpr: string, airlineExpr: string): string {
  return `EXISTS (
    SELECT 1 FROM starlink_planes _lv
    WHERE _lv.TailNumber = ${tailExpr} AND _lv.airline = ${airlineExpr}
      AND _lv.verified_wifi = 'Starlink'
  )`;
}

/**
 * SQL twin of equippedTier(...) === "verified": a settled reading of ours
 * names Starlink on the tail, on a listing or on the roster.
 */
export function observedStarlinkSql(tailExpr: string, airlineExpr: string): string {
  return `(${listedVerifiedSql(tailExpr, airlineExpr)}
    OR EXISTS (
      SELECT 1 FROM united_fleet _obs
      WHERE _obs.tail_number = ${tailExpr} AND _obs.airline = ${airlineExpr}
        AND LOWER(TRIM(_obs.verified_wifi)) = 'starlink'
    ))`;
}

/**
 * LEFT JOIN of the negative settle, for readers that return evidence columns
 * (settled_negative, settled_wifi) rather than filter on them.
 */
export function settledNegativeJoin(alias: string, tailExpr: string, airlineExpr: string): string {
  return `LEFT JOIN united_fleet ${alias}
    ON ${alias}.tail_number = ${tailExpr} AND ${alias}.airline = ${airlineExpr}
      AND ${alias}.starlink_status = 'negative'`;
}

/**
 * JS twin for rows that carry the evidence columns (settled_negative, the
 * listing's verified_wifi) from an INNER JOIN on the listing, as
 * getFlightAssignments returns them. Departure slots LEFT JOIN the listing and
 * carry `equipped` itself.
 */
export function rowEvidence(r: {
  settled_negative: number;
  verified_wifi: string | null;
  in_mod?: number;
}): TailEvidence {
  return tailEvidence({
    listed: { verified_wifi: r.verified_wifi },
    fleet: r.settled_negative ? { starlink_status: "negative" } : null,
    inMod: r.in_mod === 1,
  });
}

/** The provider that contradicts a non-equipped row, when anything names one. */
export function contradictingWifi(r: {
  settled_negative: number;
  settled_wifi: string | null;
  verified_wifi: string | null;
}): string | null {
  return r.settled_negative ? r.settled_wifi : r.verified_wifi;
}
