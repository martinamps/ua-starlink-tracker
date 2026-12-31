import { wireRoutePlanner } from "../src/client/route-planner";
import { isRealIsoDate } from "../src/utils/board-date";
import { readableText, req } from "./helpers";

export interface PlannerSend {
  /** An address whose request fails. */
  lost?: string;
  /** The date box holds a half-typed date. */
  badInput?: boolean;
  /** The page's own address, searched on arrival where the server drew no
   * answer; else the form is sent. */
  link?: string;
}

/** The browser's own search on the planner page, against a stand-in for the few
 * DOM calls it makes: what it draws, says to a screen reader, and puts in the
 * address. */
export async function sendPlannerSearch(
  app: { dispatch(req: Request): Promise<Response> },
  host: string,
  o: string,
  d: string,
  date: string,
  { lost, badInput = false, link }: PlannerSend = {}
) {
  let submit: ((e: { preventDefault(): void }) => void) | undefined;
  let boxed = date;
  const el = (id: string, value = "") => ({
    id,
    dataset: {} as Record<string, string>,
    value,
    defaultValue: value,
    innerHTML: "",
    textContent: "",
    childElementCount: 0,
    addEventListener(kind: string, fn: typeof submit) {
      if (kind === "submit") submit = fn;
    },
    focus() {},
    getBoundingClientRect: () => ({ top: 0 }),
    scrollIntoView() {},
  });
  const els: Record<string, ReturnType<typeof el>> = {
    "route-form": { ...el("route-form"), dataset: link ? {} : { drawn: "" } },
    "route-results": el("route-results"),
    "route-flights": el("route-flights"),
    "airport-status": el("airport-status"),
    origin: el("origin", o),
    destination: el("destination", d),
    // As a browser keeps it: a value that is no date is dropped.
    "travel-date": Object.defineProperty(
      { ...el("travel-date", date), validity: { badInput } },
      "value",
      {
        get: () => boxed,
        set: (v: string) => {
          boxed = isRealIsoDate(v) ? v : "";
        },
      }
    ),
  };
  const g = globalThis as Record<string, unknown>;
  const before = { document: g.document, window: g.window, fetch: g.fetch, history: g.history };
  g.document = { getElementById: (id: string) => els[id] ?? null };
  g.window = {
    location: { search: link ?? "" },
    innerHeight: 844,
    matchMedia: () => ({ matches: false }),
  };
  let address = "";
  g.history = {
    replaceState: (_state: unknown, _title: string, to: string) => {
      address = to;
    },
  };
  g.fetch = async (url: string) => {
    if (lost && url.startsWith(lost)) throw new TypeError("Failed to fetch");
    return app.dispatch(req(url, host));
  };
  try {
    wireRoutePlanner();
    if (!link) submit?.({ preventDefault() {} });
    for (let i = 0; i < 200 && !els["airport-status"].textContent; i++) await Bun.sleep(10);
  } finally {
    Object.assign(g, before);
  }
  return {
    board: readableText(els["route-flights"].innerHTML),
    plan: readableText(els["route-results"].innerHTML),
    said: els["airport-status"].textContent,
    address,
  };
}
