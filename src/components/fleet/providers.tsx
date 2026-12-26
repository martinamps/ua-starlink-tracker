import type React from "react";
import { Fragment } from "react";
import { notCheckedLabel, notYet } from "../../airlines/united-checks";
import type { FleetTail, WifiProvider } from "../../types";
import { wifiPhrase } from "../../utils/reported-reason";

import { fmt } from "../ui/format";

export const PROVIDER_ORDER: WifiProvider[] = [
  "starlink",
  "starlink_listed",
  "viasat",
  "panasonic",
  "thales",
  "none",
  "unknown",
];

export const PROVIDER_LABEL: Record<WifiProvider, string> = {
  starlink: "Starlink",
  starlink_listed: "Probably Starlink (listed, not yet verified)",
  viasat: "Viasat",
  panasonic: "Panasonic",
  thales: "Thales",
  none: "No Wi-Fi",
  get unknown() {
    return notCheckedLabel();
  },
};

/** Spelled out whole so the class names appear verbatim in source. */
export const WIFI_CLASS: Record<WifiProvider, string> = {
  starlink: "wifi-starlink",
  starlink_listed: "wifi-starlink-listed",
  viasat: "wifi-viasat",
  panasonic: "wifi-panasonic",
  thales: "wifi-thales",
  none: "wifi-none",
  unknown: "wifi-unknown",
};

/** Where an airline publishes nothing per tail, an unlit tail is "no data",
 * never "not checked yet": nobody is going to check it. The hub mixes both. */
export function providerLabels(scope: "tail" | "type" | "mixed"): Record<WifiProvider, string> {
  if (scope === "tail") return PROVIDER_LABEL;
  return {
    ...PROVIDER_LABEL,
    // No check reads Wi-Fi off these airlines' sites, so "not yet" would
    // promise one; the hub mixes both, so its words promise nothing of any.
    starlink_listed:
      scope === "type" ? "Starlink (listed, not confirmed)" : "Starlink (listed, not yet verified)",
    unknown: scope === "type" ? "No per-aircraft data" : "No data yet",
  };
}

/** A plane in the "unknown" bucket that our checks have read (FleetTail.read):
 * counted in the bucket, named apart from a plane never read. */
export const UNSETTLED_LABEL = "checked but not settled";

export function unsettledCount(tails: readonly Pick<FleetTail, "provider" | "read">[]): number {
  return tails.filter((t) => t.provider === "unknown" && t.read).length;
}

/**
 * A tail's own Wi-Fi words, on its square and its row. A plane our checks
 * have read but no reading settles keeps its bucket (and so every count) yet
 * says what the newest check read, as its page does, never "Not checked yet".
 */
export function tailLabel(
  t: Pick<FleetTail, "provider" | "read">,
  labels: Record<WifiProvider, string> = PROVIDER_LABEL
): string {
  if (!t.read) return labels[t.provider];
  const verdict = t.read.starlink ? "Not confirmed" : `No Starlink read${notYet()}`;
  const which = t.read.checks === 1 ? "our one check" : "our latest check";
  const reading = /^starlink$/i.test(t.read.wifi) ? "Starlink" : wifiPhrase(t.read.wifi);
  return `${verdict}: ${which} read ${reading}`;
}

/** The legend's words for these tails: where the "unknown" bucket holds a
 * plane our checks have read, its name says so, and its number is unchanged. */
export function legendLabels(
  tails: readonly Pick<FleetTail, "provider" | "read">[],
  labels: Record<WifiProvider, string> = PROVIDER_LABEL
): Record<WifiProvider, string> {
  return unsettledCount(tails) > 0
    ? { ...labels, unknown: `${labels.unknown}, or ${UNSETTLED_LABEL}` }
    : labels;
}

export type ProviderCounts = Record<WifiProvider, number>;

export function emptyProviderCounts(): ProviderCounts {
  return {
    starlink: 0,
    starlink_listed: 0,
    viasat: 0,
    panasonic: 0,
    thales: 0,
    none: 0,
    unknown: 0,
  };
}

function Swatch({ provider, className = "" }: { provider: WifiProvider; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`${WIFI_CLASS[provider]} inline-block w-2.5 h-2.5 rounded-[1px] shrink-0 ${className}`}
    />
  );
}

/**
 * One key for every provider-colored mark on a page. With `counts`, each entry
 * carries its number and zero entries drop out; without, it is the bare key.
 */
export function ProviderLegend({
  counts,
  providers = PROVIDER_ORDER,
  labels = PROVIDER_LABEL,
  after,
  className = "",
}: {
  counts?: ProviderCounts;
  providers?: WifiProvider[];
  labels?: Record<WifiProvider, string>;
  /** Extra <li> entries for marks that aren't providers (pipeline states). */
  after?: React.ReactNode;
  className?: string;
}) {
  const shown = counts ? providers.filter((p) => counts[p] > 0) : providers;
  // The spaces after each entry and after the list draw nothing (between flex
  // items, and between two blocks), but keep words apart in the page's plain
  // text, as a crawler that doesn't render reads it: "27 Starlink8 Viasat",
  // and the last entry run into what follows ("Not checked yetN103SY").
  return (
    <>
      <ul
        className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-secondary ${className}`}
      >
        {shown.map((p) => (
          <Fragment key={p}>
            <li className="inline-flex items-center gap-1.5">
              <Swatch provider={p} />
              {counts ? (
                <span>
                  <span className="tabular-nums text-primary">{fmt(counts[p])}</span> {labels[p]}
                </span>
              ) : (
                labels[p]
              )}
            </li>{" "}
          </Fragment>
        ))}
        {after}
      </ul>{" "}
    </>
  );
}
