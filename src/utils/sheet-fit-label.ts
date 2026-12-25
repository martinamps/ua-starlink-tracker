/**
 * The mainline sheet's two "not yet" Wi-Fi labels. Since 22 Dec 2026 a jet in
 * the shop for Starlink reads "SL MOD" in the Wi-Fi column, and one whose fit
 * nobody has confirmed reads "SL unvrfd"; both used to be listed "Starlink" or
 * left under the old system's name.
 *
 * Neither is a listing: normalizeSheetWifi knows neither word, so no count,
 * list or answer can stand on one. They only say which jets to look at sooner
 * (database/sheet-fit-labels.ts).
 */

export type SheetFitLabel = "in_shop" | "unverified";

/** The label in a sheet Wi-Fi cell, or null. Typed by hand, so the case, the
 * spaces and how "unverified" is shortened may vary; the "SL" may not. */
export function parseSheetFitLabel(raw: string | null | undefined): SheetFitLabel | null {
  const v = (raw ?? "").replace(/[\s\u00a0]+/g, "").toLowerCase();
  if (v === "slmod") return "in_shop";
  return /^slunv[a-z]*$/.test(v) ? "unverified" : null;
}
