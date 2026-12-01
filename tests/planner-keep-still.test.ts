/**
 * The planner keeps still while its form is in use.
 *
 * Two readings at 390 wide, both in a browser. A plan call that took two
 * seconds came back to a visitor who had tapped into From again and was
 * typing: the answer was scrolled to the top and the box they were in ended
 * 381 px above the screen. And with an airport list open, a first tap on a
 * link under the form closed the list and did nothing else: the box blurred
 * at mousedown, the list gave its room back, and the click was sent to where
 * the link no longer was.
 *
 * Where a finger lands needs a browser; what is held here is what the two
 * scripts do, against stand-ins for the few DOM calls they make.
 */

import { describe, expect, test } from "bun:test";
import { attachAirportBox } from "../src/client/airport-picker";
import { wireRoutePlanner } from "../src/client/route-planner";

type Handler = (e: { preventDefault(): void }) => void;

const PHONE = { width: 390, height: 844, touch: true };
const NARROW_WINDOW = { width: 390, height: 844, touch: false };
const DESKTOP = { width: 1280, height: 900, touch: false };

interface Sent {
  screen: { width: number; height: number; touch: boolean };
  /** What the visitor does in the form while the plan call is out. */
  meanwhile?: "click" | "focusin" | "input" | "pointerdown";
  /** The same, but before the form is sent rather than after. */
  before?: "click" | "focusin" | "input";
  /** The airport list's script arrives and leaves a count in the status line. */
  withList?: boolean;
}

/** Sends the form, lets the visitor act while the answer is out, and returns what moved. */
async function send(opts: Sent) {
  const did: string[] = [];
  const handlers = new Map<string, Handler[]>();
  const el = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    dataset: {} as Record<string, string>,
    value: "",
    defaultValue: "",
    innerHTML: "",
    textContent: "",
    className: "",
    childElementCount: 0,
    addEventListener(type: string, fn: Handler) {
      if (id === "route-form") handlers.set(type, [...(handlers.get(type) ?? []), fn]);
    },
    setAttribute() {},
    removeAttribute() {},
    querySelector: () => null,
    focus: () => did.push(`focus ${id}`),
    blur: () => did.push(`blur ${id}`),
    // The answer starts low on the screen: every rule but the new one scrolls it.
    getBoundingClientRect: () => ({ top: 760 }),
    scrollIntoView: () => did.push(`scroll ${id}`),
    ...more,
  });
  const results = el("route-results");
  Object.defineProperty(results, "childElementCount", { get: () => (results.innerHTML ? 1 : 0) });
  Object.defineProperty(results, "textContent", {
    get: () => results.innerHTML.replace(/<[^>]*>/g, ""),
  });
  const els: Record<string, ReturnType<typeof el>> = {
    "route-form": el("route-form", {
      dataset: opts.withList ? { pickerSrc: "/static/app/airport-picker.js" } : {},
    }),
    "route-results": results,
    "route-flights": el("route-flights"),
    "airport-status": el("airport-status"),
    origin: el("origin"),
    destination: el("destination"),
    "travel-date": el("travel-date"),
    "origin-list": el("origin-list"),
    "origin-hint": el("origin-hint"),
    "destination-list": el("destination-list"),
    "destination-hint": el("destination-hint"),
  };
  const fire = (type: string) => {
    for (const fn of handlers.get(type) ?? []) fn({ preventDefault() {} });
  };
  let answer: () => void = () => {};
  const held = new Promise<void>((go) => {
    answer = go;
  });
  const g = globalThis as Record<string, unknown>;
  const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
  g.document = {
    getElementById: (id: string) => els[id] ?? null,
    activeElement: els.origin,
    createElement: () => ({ remove() {} }),
    head: { append: (script: { onload?: () => void }) => queueMicrotask(() => script.onload?.()) },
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
    // The list's script as the planner meets it: typing left a count behind.
    attachAirportBox: (parts: { input: { value: string }; announce: (text: string) => void }) => {
      parts.announce("19 airports match. Showing 8; keep typing to narrow.");
      return { resolve: () => parts.input.value.trim().toUpperCase() };
    },
  };
  g.history = { replaceState() {} };
  g.fetch = async (url: string) => {
    const plan = url.startsWith("/api/plan-route");
    if (plan) await held;
    return { ok: plan, status: plan ? 200 : 404, json: async () => ({ itineraries: [] }) };
  };
  let statusOnceSent = "";
  let statusOnceAnswered = "";
  try {
    wireRoutePlanner();
    els.origin.value = opts.withList ? "san diego" : "SAN";
    els.destination.value = opts.withList ? "los angeles" : "LAX";
    if (opts.before) fire(opts.before);
    fire("submit");
    await Bun.sleep(5);
    statusOnceSent = els["airport-status"].textContent;
    if (opts.meanwhile) fire(opts.meanwhile);
    answer();
    await Bun.sleep(10);
    statusOnceAnswered = els["airport-status"].textContent;
  } finally {
    Object.assign(g, before);
  }
  return {
    scrolls: did.filter((d) => d.startsWith("scroll")),
    statusOnceSent,
    statusOnceAnswered,
    results,
  };
}

describe("an answer that arrives while the visitor is back in the form", () => {
  test("moves nothing after a tap into a box, on a phone", async () => {
    const { scrolls, results } = await send({ screen: PHONE, meanwhile: "focusin" });
    expect(scrolls).toEqual([]);
    // The answer itself is still drawn.
    expect(results.innerHTML).toContain("No same-day connection");
  });

  test("moves nothing after typing or a click in the box that kept the focus, with a mouse", async () => {
    for (const screen of [NARROW_WINDOW, DESKTOP]) {
      for (const meanwhile of ["input", "click"] as const) {
        expect((await send({ screen, meanwhile })).scrolls).toEqual([]);
      }
    }
  });

  test("is brought into view as before when nothing in the form was touched", async () => {
    for (const screen of [PHONE, NARROW_WINDOW, DESKTOP]) {
      expect((await send({ screen })).scrolls).toEqual(["scroll route-results"]);
    }
  });

  test("is brought into view when the form was only used before the search was sent", async () => {
    // The press on the search button itself is one of these.
    for (const before of ["click", "focusin", "input"] as const) {
      expect((await send({ screen: PHONE, before })).scrolls).toEqual(["scroll route-results"]);
    }
  });
});

describe("a finger that scrolls the page from the form", () => {
  test("is no return to the form: a pointerdown alone leaves the answer to be brought up", async () => {
    // A scroll sends pointerdown and pointercancel, and no click. Counted as
    // a return, it left the late answer at 747 px of an 844 px screen.
    const fired = await send({ screen: PHONE, meanwhile: "pointerdown" });
    expect(fired.scrolls).toEqual(["scroll route-results"]);
  });
});

describe("the hidden status line", () => {
  test("says the answer has come: the one sentence drawn in its place, when that is all there is", async () => {
    for (const screen of [PHONE, DESKTOP]) {
      const { statusOnceAnswered, results } = await send({ screen });
      expect(statusOnceAnswered).toContain("No same-day connection");
      expect(statusOnceAnswered).toBe(results.textContent);
    }
  });

  test("says so to a visitor who is back in the form too, where nothing is scrolled", async () => {
    const { scrolls, statusOnceAnswered } = await send({ screen: PHONE, meanwhile: "focusin" });
    expect(scrolls).toEqual([]);
    expect(statusOnceAnswered).toContain("No same-day connection");
  });

  test("holds no count of matches once both boxes have settled and the search is sent", async () => {
    expect((await send({ screen: PHONE, withList: true })).statusOnceSent).toBe("");
  });
});

/** One box with its list, and a document that hands its listeners back. */
function box(listPosition: "static" | "absolute") {
  const onInput = new Map<string, () => void>();
  const onDocument = new Map<string, () => void>();
  const input = {
    value: "",
    addEventListener: (type: string, fn: () => void) => onInput.set(type, fn),
    setAttribute() {},
    removeAttribute() {},
    focus() {},
  };
  const list = {
    id: "origin-list",
    hidden: true,
    children: [] as unknown[],
    replaceChildren(...rows: unknown[]) {
      this.children = rows;
    },
    addEventListener() {},
  };
  const g = globalThis as Record<string, unknown>;
  const before = { document: g.document, getComputedStyle: g.getComputedStyle };
  g.document = {
    activeElement: null,
    addEventListener: (type: string, fn: () => void) => onDocument.set(type, fn),
    createElement: () => ({ dataset: {}, setAttribute() {}, scrollIntoView() {}, append() {} }),
  };
  g.getComputedStyle = () => ({ position: listPosition });
  attachAirportBox({
    input: input as unknown as HTMLInputElement,
    list: list as unknown as HTMLElement,
    hint: { textContent: "", className: "" } as unknown as HTMLElement,
    announce() {},
    prefer: [],
    openNow: true,
  });
  return {
    type(text: string) {
      input.value = text;
      onInput.get("input")?.();
    },
    blur: () => onInput.get("blur")?.(),
    page: (type: string) => onDocument.get(type)?.(),
    open: () => !list.hidden,
    restore: () => Object.assign(g, before),
  };
}

describe("an open airport list and a press outside the form", () => {
  test("in the page's flow, the list keeps its room until the click has been sent", () => {
    const b = box("static");
    try {
      b.type("san");
      expect(b.open()).toBe(true);
      b.page("mousedown");
      b.blur();
      // Closed here, the link under the form moved up and the click missed it.
      expect(b.open()).toBe(true);
      b.page("click");
      expect(b.open()).toBe(false);
    } finally {
      b.restore();
    }
  });

  test("a press that ends with no click still closes it, a moment after the mouseup", async () => {
    const b = box("static");
    try {
      b.type("san");
      b.page("mousedown");
      b.blur();
      b.page("mouseup");
      expect(b.open()).toBe(true);
      await Bun.sleep(150);
      expect(b.open()).toBe(false);
    } finally {
      b.restore();
    }
  });

  for (const over of ["dragend", "pointercancel"]) {
    test(`a press that ends with no mouseup and no click is let go at ${over}`, () => {
      const b = box("static");
      try {
        b.type("san");
        b.page("mousedown");
        b.blur();
        expect(b.open()).toBe(true);
        b.page(over);
        expect(b.open()).toBe(false);
        // Left held, the next Tab found the list still open.
        b.type("san");
        b.blur();
        expect(b.open()).toBe(false);
      } finally {
        b.restore();
      }
    });
  }

  test("floating over the page, it closes with the blur as before: nothing moves", () => {
    const b = box("absolute");
    try {
      b.type("san");
      b.page("mousedown");
      b.blur();
      expect(b.open()).toBe(false);
    } finally {
      b.restore();
    }
  });

  test("the focus leaving by the keyboard closes it at once", () => {
    const b = box("static");
    try {
      b.type("san");
      b.blur();
      expect(b.open()).toBe(false);
      // And a press that is over leaves nothing behind for the next blur.
      b.type("san");
      b.page("mousedown");
      b.page("click");
      b.blur();
      expect(b.open()).toBe(false);
    } finally {
      b.restore();
    }
  });
});
