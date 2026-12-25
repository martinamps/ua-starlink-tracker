/**
 * The words for a sheet-listed tail we don't count, one clause per reason
 * (database/sql/listed-not-counted.ts). None of them says the plane has
 * Starlink: each says what the sheet lists and what our check has or hasn't read.
 */

import { unitedChecksStop } from "../airlines/united-checks";
import { firstReadTakenBackNote } from "../database/first-read";
import { shopExitTakenBackNote } from "../database/shop-exit";
import type { ReportedInstall } from "../types";

type Reported = Pick<ReportedInstall, "reason" | "observed_wifi" | "checks_since_listed">;

/** verified_wifi 'None' means no Wi-Fi installed; it is never a provider name. */
export function wifiPhrase(raw: string | null): string {
  return !raw || /^none$/i.test(raw) ? "no Wi-Fi" : `${raw} Wi-Fi`;
}

/** Listings our own rule holds back (database/listing-rule.ts), whatever our checks say. */
const HELD_CLAUSE: Partial<Record<Reported["reason"], string>> = {
  new_listing: "the sheet has listed it for less than a day",
  workbook_mark: "the community progress sheet has it in the shop or awaiting verification",
  many_at_once:
    "the sheet added many aircraft within a day, and none of them counts until looked at",
};

/** After "Not confirmed: " or "the sheet lists it with Starlink; ". `who` is "our" or "this tracker's". */
export function reportedClause(r: Reported, who: "our" | "this tracker's" = "our"): string {
  const we = who === "our" ? "we have" : "this tracker has";
  const check = who === "our" ? "our check" : "this tracker's own check of the airline's site";
  const held = HELD_CLAUSE[r.reason];
  if (held) return held;
  if (unitedChecksStop()) {
    const last =
      who === "our" ? "our last check" : "this tracker's last check of the airline's site";
    if (r.reason === "other_provider") return `${last} read ${r.observed_wifi}`;
    if (r.reason === "no_wifi") {
      return `${last} read no Wi-Fi, and no check read Starlink on it`;
    }
    if (r.reason !== "fit_pending" && r.checks_since_listed !== 0) {
      return `${who} reads after the listing did not settle on a reading`;
    }
  }
  switch (r.reason) {
    case "other_provider":
      return `${check} still reads ${r.observed_wifi}`;
    case "no_wifi":
      return `${check} reads no Wi-Fi, and has never read Starlink on it`;
    case "fit_pending":
      return "the sheet's own note says the install is under way or still to come";
    default:
      return r.checks_since_listed === 0
        ? `${we} not checked it since first seeing the listing`
        : `${who} reads since the listing have not settled on a reading`;
  }
}

/**
 * The corrections a reported row carries for each count of it that was taken
 * back, a first read's and a shop exit's, each after a space; "" with none.
 */
export function takenBackSentences(
  r: Pick<
    ReportedInstall,
    "first_read_taken_back_at" | "first_read_taken_back_reason" | "shop_exit_taken_back"
  >,
  site?: string
): string {
  const firstRead = r.first_read_taken_back_at
    ? ` ${firstReadTakenBackNote(r.first_read_taken_back_at, r.first_read_taken_back_reason, site)}`
    : "";
  const exit = r.shop_exit_taken_back
    ? ` ${shopExitTakenBackNote(r.shop_exit_taken_back, site)}`
    : "";
  return firstRead + exit;
}
