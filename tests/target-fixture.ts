/**
 * A made-up United list for tests of stated targets at set clocks: United's
 * real targets (targets.ts) over listings that hold 750 on 4 Dec 2026, about
 * 61 a month. Every clock is given, none is read.
 */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SITES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";
import InstallRatePage, { type AirlineInstallRate } from "../src/components/install-rate-page";
import { type DailyInstalls, computeInstallRate } from "../src/utils/install-rate";

const DAY = 86_400_000;

/** A drawn fragment as its words. */
export const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
export const at = (iso: string) => Date.parse(iso);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Listings a day from 1 Mar 2026 through the clock's own day: `perDay` to the
 * end of 2026, `after` from 2027 on. */
export function listings(nowMs: number, perDay = 2, after = perDay): DailyInstalls[] {
  const out: DailyInstalls[] = [];
  for (let ms = at("2026-03-01T00:00:00Z"); ms <= nowMs; ms += DAY) {
    out.push({ day: dayOf(ms), installs: dayOf(ms) < "2027-01-01" ? perDay : after });
  }
  return out;
}

/** United's own targets over a made-up list that holds 750 on 4 Dec 2026. */
export function unitedAt(nowMs: number, after = 2) {
  const daily = listings(nowMs, 2, after);
  const equipped = 192 + daily.reduce((n, d) => n + d.installs, 0);
  return computeInstallRate({
    daily,
    equipped,
    total: 1639,
    targets: rolloutTargets("UA"),
    nowMs,
  });
}

export function unitedPage(nowMs: number, after = 2): string {
  const united: AirlineInstallRate = {
    code: "UA",
    name: "United Airlines",
    shortName: "United",
    accentColor: "#0b5",
    statusLabel: "Rolling out",
    phaseNote: "",
    asOfDate: new Date(nowMs).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    }),
    noun: "United Airlines aircraft",
    stats: unitedAt(nowMs, after),
  };
  return plain(
    renderToStaticMarkup(
      React.createElement(InstallRatePage, { site: SITES.united, airlines: [united] })
    )
  );
}

export const CLOCKS = {
  dec4: at("2026-12-04T12:00:00Z"),
  dec28: at("2026-12-28T12:00:00Z"),
  dec31am: at("2026-12-31T06:00:00Z"),
  dec31late: at("2026-12-31T23:30:00Z"),
  jan1: at("2027-01-01T00:30:00Z"),
  feb1: at("2027-02-01T12:00:00Z"),
  y2028: at("2028-01-01T12:00:00Z"),
};
