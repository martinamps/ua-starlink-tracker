/**
 * /fleet's in-the-air script, run against a stand-in document holding the
 * block's data, with the browser clock set where a visitor's might be. A
 * clock more than an hour fast loads the page already past its data: the
 * count holds at the data's end, and "The rest of them" must still fill when
 * it is opened. No outside request is made.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { AIR_DATA_ID, BOARD_OPEN } from "../src/client/air-board";
import { airData } from "../src/components/fleet/in-the-air";
import { utcDayTime } from "../src/components/ui/format";
import type { FleetPulse } from "../src/types";

const NOW = 1_800_000_000;
const H = 3600;
const ALOFT = BOARD_OPEN + 4;

const site = Object.values(SITES).find((s) => s.scope === "UA");
if (!site) throw new Error("no UA site");

/** Twelve planes in the air at NOW, each landing two to three hours later. */
function pulse(): FleetPulse {
  const legs = Array.from({ length: ALOFT }, (_, i) => ({
    tail: `N${100 + i}SY`,
    airline: "UA",
    flightNumber: `UA${5000 + i}`,
    linkable: true,
    origin: "ORD",
    destination: "IAH",
    departure: NOW - H,
    arrival: NOW + 2 * H + i * 60,
    aircraftType: "ERJ-175",
  }));
  return {
    now: ALOFT,
    sparkline: [ALOFT],
    through: NOW,
    peak: ALOFT,
    trough: ALOFT,
    totalHours: ALOFT * 3,
    asOf: NOW,
    until: NOW + H,
    legs,
  };
}

interface Node {
  innerHTML: string;
  textContent: string;
  hidden: boolean;
  open: boolean;
  listeners: Record<string, Array<() => void>>;
  addEventListener(type: string, fn: () => void): void;
}

const node = (): Node => ({
  innerHTML: "",
  textContent: "",
  hidden: false,
  open: false,
  listeners: {},
  addEventListener(type, fn) {
    this.listeners[type] = [...(this.listeners[type] ?? []), fn];
  },
});

const globals = globalThis as Record<string, unknown>;
const realNow = Date.now;
const realInterval = globalThis.setInterval;
let run = 0;

/** Load the block with the browser clock `skewSec` off the server's, then open the fold. */
async function openFold(skewSec: number) {
  const nodes = new Map<string, Node>();
  const root = {
    querySelector: (sel: string) => {
      if (!nodes.has(sel)) nodes.set(sel, node());
      return nodes.get(sel);
    },
  };
  const data = JSON.stringify(airData(pulse(), site as never, false));
  globals.document = {
    readyState: "complete",
    hidden: false,
    querySelector: (sel: string) => (sel === ".js-air" ? root : null),
    querySelectorAll: () => [],
    getElementById: (id: string) => (id === AIR_DATA_ID ? { textContent: data } : null),
    addEventListener() {},
  };
  globals.window = { addEventListener() {}, matchMedia: () => ({ matches: false }) };
  globals.location = { hash: "", reload() {} };
  Date.now = () => (NOW + skewSec) * 1000;
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval;

  await import(`../src/client/entries/fleet.ts?run=${++run}`);
  const more = root.querySelector(".js-air-more") as Node;
  const rest = root.querySelector(".js-air-rest") as Node;
  more.open = true;
  for (const fn of more.listeners.toggle ?? []) fn();
  return {
    count: (root.querySelector(".js-air-count") as Node).textContent,
    asOf: (root.querySelector(".js-air-asof") as Node).textContent,
    stale: !(root.querySelector(".js-air-stale") as Node).hidden,
    moreHidden: more.hidden,
    restRows: rest.innerHTML.match(/<li /g)?.length ?? 0,
  };
}

afterEach(() => {
  Date.now = realNow;
  globalThis.setInterval = realInterval;
  globals.document = undefined;
  globals.window = undefined;
  globals.location = undefined;
});

describe("the in-the-air fold, by the visitor's clock", () => {
  test("a clock in step: the fold fills with the planes past the open rows", async () => {
    const page = await openFold(0);
    expect(page.stale).toBe(false);
    expect(page.count).toBe(String(ALOFT));
    expect(page.restRows).toBe(ALOFT - BOARD_OPEN);
  });

  test("a clock two hours fast: the page loads stale, and the fold still fills", async () => {
    const page = await openFold(2 * H);
    expect(page.stale).toBe(true);
    // Held at the data's last second, with its own stamp, not the browser's.
    expect(page.count).toBe(String(ALOFT));
    expect(page.asOf).toBe(utcDayTime(NOW + H));
    expect(page.moreHidden).toBe(false);
    expect(page.restRows).toBe(ALOFT - BOARD_OPEN);
  });
});
