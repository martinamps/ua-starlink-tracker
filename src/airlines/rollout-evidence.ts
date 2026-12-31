/**
 * What the database holds about Alaska's mainline types, for the one rollout
 * sentence that names the types with nothing connected.
 *
 * That sentence was typed from Alaska's chart of 26 Oct 2026 and is read
 * through the registry by pages, llms.txt, MCP and the flight answers, none of
 * which pass a database handle. The server runs each request with a reader
 * for it here, so the sentence drops a type the day a stored chart or a named
 * tail counts one, with no change at any reader.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { longDate } from "../components/ui/format";

export interface MainlineEvidence {
  /**
   * Connected aircraft per family on the airline's stored chart. "none": no
   * chart was ever stored (a fresh database). "refused": one is stored and
   * fails its bounds today (chart-bounds.ts), its 92-day age among them.
   */
  chart: "none" | "refused" | ReadonlyMap<string, number>;
  /** Aircraft per family this site lists as equipped, tail by tail. */
  named: ReadonlyMap<string, number>;
  /** With a chart that passes: its own "last updated" date and its rows, for
   * the readers that word a dated fact from it (chart-fact.ts). */
  charted?: {
    asOf: string;
    types: ReadonlyArray<{ family: string; segment: string; connected: number; total: number }>;
  };
}

const scope = new AsyncLocalStorage<{ read: () => MainlineEvidence; value?: MainlineEvidence }>();

/** Runs one request with `read` as its evidence, read at most once. */
export function withMainlineEvidence<T>(read: () => MainlineEvidence, run: () => T): T {
  return scope.run({ read }, run);
}

/** The running request's evidence; null outside one (jobs, scripts). */
export function mainlineEvidence(): MainlineEvidence | null {
  const s = scope.getStore();
  if (!s) return null;
  s.value ??= s.read();
  return s.value;
}

/** Mainline types to call unconnected while nothing counts one: [family, name].
 * Alaska's 26 Oct 2026 chart counted none of them, but for the 737-700, which
 * it had no row for. */
const ALASKA_UNSTARTED: ReadonlyArray<readonly [string, string]> = [
  ["B737-700", "737-700"],
  ["B737-800", "737-800"],
  ["B737-900", "737-900"],
  ["B787", "787"],
];

const orList = (names: readonly string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : (names[0] ?? "");

/**
 * Alaska's rollout in one line. A type is called unconnected only while no
 * tail of it is named and the stored chart, if there is one, has a row for it
 * that counts none. With a refused chart, or with no database to ask, the
 * line names no such type: an unchecked "none yet" is the claim that goes
 * false unseen. Alaska's chart (Dec 1, 2026) has no row for the 737-700, and a
 * chart without one can't be the word that none is connected: beside it the
 * line says that we know of none, and why, until we name a tail of the type.
 */
export function alaskaPhaseNote(e: MainlineEvidence | null = mainlineEvidence()): string {
  const started =
    "Every regional E175 has Starlink. Mainline has started with the 737-8 MAX and 737-9 MAX";
  if (!e || e.chart === "refused") return `${started}.`;
  const { chart, named } = e;
  const noneCounted = (family: string) =>
    chart === "none" ? family !== "B737-700" : chart.get(family) === 0;
  const unstarted = ALASKA_UNSTARTED.filter(
    ([family]) => !named.get(family) && noneCounted(family)
  ).map(([, name]) => name);
  const line =
    unstarted.length > 0 ? `${started}; no ${orList(unstarted)} is connected yet.` : `${started}.`;
  const leftOut = chart !== "none" && !chart.has("B737-700") && !named.get("B737-700");
  return leftOut
    ? `${line} We know of no Alaska 737-700 with Starlink; Alaska's chart leaves that type out.`
    : line;
}

/**
 * What a Hawaiian flight answer says of the 787s: Alaska's stored count, with
 * its date. The shared word there is "mid-installation", which nothing we hold
 * says of them: the charts of 25 Sep, 26 Oct and 1 Dec 2026 count none
 * connected. Null keeps that word: no chart that passes its bounds, no 787 row
 * on it, or a 787 named here that it doesn't count.
 */
export function alaska787Label(e: MainlineEvidence | null = mainlineEvidence()): string | null {
  const row = e?.charted?.types.find((t) => t.family === "B787");
  if (!e?.charted || !row || (e.named.get("B787") ?? 0) > row.connected) return null;
  return `${row.connected === 0 ? "none" : row.connected} of ${row.total} connected (Alaska's chart, ${longDate(e.charted.asOf)})`;
}
