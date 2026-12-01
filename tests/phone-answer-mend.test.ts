/**
 * The planner's answer after a search sent on a phone.
 *
 * Two things kept the answer from the visitor. The box kept the focus once
 * the search was sent, so a phone's keyboard stayed up over the lower half of
 * the screen. And a visitor who had scrolled down to reach the button (an open
 * airport list holds it below the first screen) got an answer that started
 * 607 px down an 844 px screen: under the 80% mark, so the page counted it as
 * in view and did not move.
 *
 * Where a finger lands and what a keyboard covers need a browser, and a real
 * keyboard needs a phone; what is held here is what the script does with the
 * focus and the scroll, against a stand-in for the few DOM calls it makes.
 */

import { describe, expect, test } from "bun:test";
import { wireRoutePlanner } from "../src/client/route-planner";

const PHONE = { width: 390, height: 844, touch: true };
const NARROW_WINDOW = { width: 390, height: 844, touch: false };
const TABLET = { width: 768, height: 1024, touch: true };
const DESKTOP = { width: 1280, height: 900, touch: false };

interface Sent {
  screen: { width: number; height: number; touch: boolean };
  /** Where the answer's top sits once it is drawn. */
  answerTop: number;
  /** The element holding the focus when the form is sent. */
  focus: "origin" | "destination" | "travel-date";
  origin?: string;
  /** The airport list's script fails to load, so a typed name is refused. */
  listFails?: boolean;
}

/** Sends the form once and returns what the script did, in order. */
async function send(opts: Sent) {
  const did: string[] = [];
  const handlers = new Map<string, (e: { preventDefault(): void }) => void>();
  const el = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    dataset: {} as Record<string, string>,
    value: "",
    defaultValue: "",
    innerHTML: "",
    textContent: "",
    className: "",
    childElementCount: 0,
    addEventListener(type: string, fn: (e: { preventDefault(): void }) => void) {
      if (id === "route-form") handlers.set(type, fn);
    },
    setAttribute() {},
    removeAttribute() {},
    querySelector: () => null,
    focus: () => did.push(`focus ${id}`),
    blur: () => did.push(`blur ${id}`),
    getBoundingClientRect: () => ({ top: opts.answerTop }),
    scrollIntoView: () => did.push(`scroll ${id}`),
    ...more,
  });
  // The answer has children once the script has drawn into it.
  const results = el("route-results");
  Object.defineProperty(results, "childElementCount", {
    get: () => (results.innerHTML ? 1 : 0),
  });
  const els: Record<string, ReturnType<typeof el>> = {
    "route-form": el("route-form", {
      dataset: opts.listFails ? { pickerSrc: "/static/app/airport-picker.js" } : {},
    }),
    "route-results": results,
    "route-flights": el("route-flights"),
    origin: el("origin"),
    destination: el("destination"),
    "travel-date": el("travel-date"),
    "origin-list": el("origin-list"),
    "origin-hint": el("origin-hint"),
    "destination-list": el("destination-list"),
    "destination-hint": el("destination-hint"),
  };
  const g = globalThis as Record<string, unknown>;
  const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
  g.document = {
    getElementById: (id: string) => els[id] ?? null,
    activeElement: els[opts.focus],
    createElement: () => ({ remove() {} }),
    head: {
      append: (script: { onerror?: () => void }) => queueMicrotask(() => script.onerror?.()),
    },
  };
  g.window = {
    location: { search: "" },
    innerHeight: opts.screen.height,
    matchMedia: (query: string) => {
      const minWidth = query.match(/min-width:\s*(\d+)rem/);
      if (minWidth) return { matches: opts.screen.width >= Number(minWidth[1]) * 16 };
      if (query.includes("pointer: coarse")) return { matches: opts.screen.touch };
      return { matches: false };
    },
  };
  g.history = { replaceState() {} };
  g.fetch = async (url: string) => {
    did.push(`fetch ${url.split("?")[0]}`);
    const plan = url.startsWith("/api/plan-route");
    return { ok: plan, status: plan ? 200 : 404, json: async () => ({ itineraries: [] }) };
  };
  try {
    wireRoutePlanner();
    // Typed after the page arrived: boxes filled on arrival are searched at once.
    els.origin.value = opts.origin ?? "SAN";
    els.destination.value = "LAX";
    const submit = handlers.get("submit");
    expect(submit).toBeDefined();
    submit?.({ preventDefault() {} });
    await Bun.sleep(10);
  } finally {
    Object.assign(g, before);
  }
  return did;
}

const blurs = (did: string[]) => did.filter((d) => d.startsWith("blur"));
const scrolls = (did: string[]) => did.filter((d) => d.startsWith("scroll"));
const fetches = (did: string[]) => did.filter((d) => d.startsWith("fetch"));

describe("a search sent on a phone", () => {
  test("the box lets go of the focus, then the answer is brought to the top", async () => {
    // The live reading: From's eight-row list open, the page scrolled 140 to
    // reach the button, the answer 607 px down.
    const did = await send({ screen: PHONE, answerTop: 607, focus: "origin" });
    expect(did).toEqual([
      "blur origin",
      "fetch /api/route-flights",
      "fetch /api/plan-route",
      "scroll route-results",
    ]);
  });

  test("either box lets go, sent by the button or by the keyboard's own Enter", async () => {
    // Both reach the script as the form's submit, with the focus in a box.
    for (const focus of ["origin", "destination"] as const) {
      expect(blurs(await send({ screen: PHONE, answerTop: 747, focus }))).toEqual([
        `blur ${focus}`,
      ]);
    }
  });

  test("an answer already near the top stays where it is", async () => {
    for (const answerTop of [16, 120, 200]) {
      expect(scrolls(await send({ screen: PHONE, answerTop, focus: "origin" }))).toEqual([]);
    }
    for (const answerTop of [403, 417, 607, 747]) {
      expect(scrolls(await send({ screen: PHONE, answerTop, focus: "origin" }))).toEqual([
        "scroll route-results",
      ]);
    }
  });

  test("a search the form refuses keeps the focus in the box that needs a choice", async () => {
    const did = await send({
      screen: PHONE,
      answerTop: 607,
      focus: "origin",
      origin: "portland",
      listFails: true,
    });
    expect(fetches(did)).toEqual([]);
    expect(blurs(did)).toEqual([]);
    expect(did).toContain("focus origin");
    expect(scrolls(did)).toEqual([]);
  });

  test("only an airport box is let go: the date brings no keyboard", async () => {
    const did = await send({ screen: PHONE, answerTop: 607, focus: "travel-date" });
    expect(blurs(did)).toEqual([]);
    expect(fetches(did).length).toBe(2);
  });
});

describe("a search sent with a mouse", () => {
  test("at desktop width the focus stays in the box and the page moves as before", async () => {
    for (const focus of ["origin", "destination"] as const) {
      const shown = await send({ screen: DESKTOP, answerTop: 553, focus });
      expect(blurs(shown)).toEqual([]);
      expect(scrolls(shown)).toEqual([]);
      expect(fetches(shown).length).toBe(2);
    }
    // Still brought up from under the fold, as before.
    const low = await send({ screen: DESKTOP, answerTop: 747, focus: "origin" });
    expect(blurs(low)).toEqual([]);
    expect(scrolls(low)).toEqual(["scroll route-results"]);
  });

  test("a narrow window gets the phone's scroll and keeps its focus", async () => {
    const did = await send({ screen: NARROW_WINDOW, answerTop: 607, focus: "origin" });
    expect(blurs(did)).toEqual([]);
    expect(scrolls(did)).toEqual(["scroll route-results"]);
  });
});

describe("a search sent on a tablet", () => {
  test("the box lets go, and the side-by-side form keeps the wide screen's scroll", async () => {
    const did = await send({ screen: TABLET, answerTop: 581, focus: "origin" });
    expect(blurs(did)).toEqual(["blur origin"]);
    expect(scrolls(did)).toEqual([]);
  });
});
