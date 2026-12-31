/**
 * Three letters typed into a From/To box (United's home page search, and the
 * planner on every site that has one) that are a code on record the names
 * table lacks: a hand table or the register places it, and the browser holds
 * no name for it, but for the few in NAMES_BEYOND_TABLE. Read as text AZO (Kalamazoo) found the Azores and BUS
 * (Batumi) Houston Bush, and the search ran for the wrong airport: there the
 * code is that airport. But "pho" is also how Phoenix starts, and PHO (Point
 * Hope) has no flights: where a name or a city starts with the letters, the
 * text is read as text, as before, and the code's own row is one of the
 * choices (readTypedCode in src/utils/airport-search.ts).
 *
 * The picker is the browser's: its matching (searchAirports, resolveAirport)
 * and its box (attachAirportBox, over a stand-in for the few DOM calls it
 * makes) run here with the codes its bundle carries and the lists each
 * site's own form hands it. The page and the plan address are read through
 * the app over the snapshot, and assert shapes only.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { SITES } from "../src/airlines/registry";
import { attachAirportBox } from "../src/client/airport-picker";
import { clientScriptResponse, clientScriptSrc } from "../src/client/bundle";
import { createApp } from "../src/server/app";
import { AIRPORT_NAMES, airportPlaceName } from "../src/utils/airport-names";
import { codesOnRecordBeyondNames, isAirportOnRecord } from "../src/utils/airport-on-record";
import { NAMES_BEYOND_TABLE } from "../src/utils/airport-other-names";
import {
  type AirportMatch,
  foldPlace,
  resolveAirport,
  searchAirports,
} from "../src/utils/airport-search";
import { bodyOf, elementAttrs, jsonOf, openSnapshot, readableText } from "./helpers";

const ON_RECORD = codesOnRecordBeyondNames();
/** What the picker's bundle is built with: the same codes, as a set. */
const picker = new Set(ON_RECORD);
const pickerKnows = (code: string) => picker.has(code);

// Thousands of searches and hundreds of pages a test: seconds on a slow machine.
const SLOW = 60_000;

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const EVERY_THREE = [...LETTERS].flatMap((a) =>
  [...LETTERS].flatMap((b) => [...LETTERS].map((c) => `${a}${b}${c}`))
);

/** The codes whose letters, read as text, settled on another airport or a choice. */
const ONCE_ANOTHER = ON_RECORD.filter((code) => {
  const asText = resolveAirport(code);
  return asText.kind !== "code" || asText.code !== code;
});

/**
 * Does a name in the table, or a city it leads with, start with these
 * letters? Worked out here from the names alone, apart from the search:
 * "Seattle/Tacoma" is two cities, "Santa Maria, Azores" is Santa Maria.
 */
const CITY_STARTS = Object.keys(AIRPORT_NAMES).flatMap((code) => {
  const name = airportPlaceName(code) ?? "";
  return [name, ...name.split(",")[0].split("/")].map(foldPlace);
});
const startsACity = (code: string) => {
  const q = code.toLowerCase();
  return CITY_STARTS.some((city) => city.startsWith(q));
};
/** Codes that are also how a city starts, and the rest of ONCE_ANOTHER. */
const CITY_CLASH = ONCE_ANOTHER.filter(startsACity);
const NO_CLASH = ONCE_ANOTHER.filter((code) => !startsACity(code));

const PLANNER_HOSTS = Object.values(SITES)
  .filter((s) => s.features.routePlannerPage && s.scope !== "ALL")
  .map((s) => s.canonicalHost);

/** Most such codes have no name in the browser; NAMES_BEYOND_TABLE names a few. */
const nameOf = (code: string) => NAMES_BEYOND_TABLE[code] ?? null;
const own = (code: string): AirportMatch => ({ code, name: nameOf(code) ?? "" });

describe("a typed code on record that no city starts with is that airport", () => {
  test(
    "the codes are many, and some once found another airport",
    () => {
      expect(ON_RECORD.length).toBeGreaterThan(1000);
      expect(ONCE_ANOTHER.length).toBeGreaterThan(0);
      for (const code of ["AZO", "BUS"]) expect(NO_CLASH).toContain(code);
      for (const code of ["PHO", "TUC", "VAN", "MUN", "TAC", "HOU", "POR", "KAN", "COL", "BAL"]) {
        expect(CITY_CLASH).toContain(code);
      }
    },
    SLOW
  );

  test(
    "it resolves to itself, however it is typed, with no other airport's name",
    () => {
      for (const code of ON_RECORD) {
        if (startsACity(code)) continue;
        for (const typed of [code, code.toLowerCase(), ` ${code} `]) {
          expect(resolveAirport(typed, [], pickerKnows), typed).toEqual({
            kind: "code",
            code,
            name: nameOf(code),
          });
        }
      }
    },
    SLOW
  );

  test(
    "it leads the list, and the names its letters are found in follow",
    () => {
      for (const code of ON_RECORD) {
        if (startsACity(code)) continue;
        const withCode = searchAirports(code, 600, [], pickerKnows);
        const asText = searchAirports(code, 600);
        expect(withCode.matches[0], code).toEqual(own(code));
        expect(withCode.matches.slice(1), code).toEqual(asText.matches);
        expect(withCode.total, code).toBe(asText.total + 1);
      }
    },
    SLOW
  );
});

describe("a typed code that is also how a city starts is read as text", () => {
  test(
    "the form sends what it sent before the code was known: the city, or a choice",
    () => {
      for (const code of CITY_CLASH) {
        for (const typed of [code, code.toLowerCase(), ` ${code} `]) {
          const before = resolveAirport(typed);
          const now = resolveAirport(typed, [], pickerKnows);
          expect(now.kind, typed).toBe(before.kind);
          if (before.kind === "code" && now.kind === "code") {
            expect(now, typed).toEqual(before);
            expect(now.code, typed).not.toBe(code);
          }
          if (before.kind === "choose" && now.kind === "choose") {
            expect(now.total, typed).toBe(before.total + 1);
          }
        }
      }
    },
    SLOW
  );

  test(
    "the code's own row is offered, never first, always among the eight shown",
    () => {
      for (const code of CITY_CLASH) {
        const asText = searchAirports(code, 600).matches;
        for (const limit of [8, 600]) {
          const { matches, total } = searchAirports(code, limit, [], pickerKnows);
          const at = matches.findIndex((m) => m.code === code);
          expect(at, code).toBeGreaterThan(0);
          expect(matches[at], code).toEqual(own(code));
          expect(total, code).toBe(asText.length + 1);
          if (limit === 600) {
            expect(
              matches.filter((m) => m.code !== code),
              code
            ).toEqual(asText);
          }
        }
        // What the sent form offers is what the open list shows.
        const sent = resolveAirport(code, [], pickerKnows);
        if (sent.kind === "choose") {
          expect(sent.matches, code).toEqual(searchAirports(code, 8, [], pickerKnows).matches);
          expect(sent.matches, code).toContainEqual(own(code));
        }
      }
    },
    SLOW
  );

  test(
    "the airports this airline serves lead the choice, the code's row right after them",
    () => {
      for (const code of CITY_CLASH) {
        const asText = searchAirports(code, 600).matches;
        // Every other match served, so the served ones are not just the first.
        const servedSet = new Set(asText.filter((_, i) => i % 2 === 1).map((m) => m.code));
        const served = (c: string) => servedSet.has(c);
        const { matches } = searchAirports(code, 600, [], pickerKnows, served);
        const here = asText.filter((m) => served(m.code));
        const elsewhere = asText.filter((m) => !served(m.code));
        const lead = Math.max(here.length, 1);
        expect(
          matches.filter((m) => m.code !== code),
          code
        ).toEqual([...here, ...elsewhere]);
        expect(matches[lead], code).toEqual(own(code));
        // Being served never decides between a named airport and the code.
        expect(resolveAirport(code, [], pickerKnows, served).kind, code).toBe(
          resolveAirport(code).kind
        );
      }
    },
    SLOW
  );

  test(
    "a code this airline has flights for is that airport, or leads a choice between served airports",
    () => {
      for (const code of ONCE_ANOTHER) {
        const asText = searchAirports(code, 600).matches;
        const alone = (c: string) => c === code;
        expect(resolveAirport(code, [], pickerKnows, alone), code).toEqual({
          kind: "code",
          code,
          name: nameOf(code),
        });
        const withAll = (c: string) => c === code || asText.some((m) => m.code === c);
        const sent = resolveAirport(code, [], pickerKnows, withAll);
        if (asText.length > 1) {
          expect(sent.kind, code).toBe("choose");
          if (sent.kind === "choose") expect(sent.matches[0], code).toEqual(own(code));
        } else {
          expect(sent, code).toEqual({ kind: "code", code, name: nameOf(code) });
        }
      }
    },
    SLOW
  );
});

describe("every other text reads as before", () => {
  test(
    "typing on searches names, as before",
    () => {
      for (const code of ONCE_ANOTHER) {
        for (const typed of [`${code}x`, `${code} `.repeat(2), `${code.toLowerCase()}a`]) {
          expect(resolveAirport(typed, [], pickerKnows), typed).toEqual(resolveAirport(typed));
        }
      }
    },
    SLOW
  );

  test(
    "three letters that are no code on record, and every table code, read as before",
    () => {
      let unchanged = 0;
      for (const text of EVERY_THREE) {
        if (picker.has(text)) continue;
        expect(resolveAirport(text, [], pickerKnows), text).toEqual(resolveAirport(text));
        unchanged++;
      }
      expect(unchanged).toBe(EVERY_THREE.length - ON_RECORD.length);
    },
    SLOW
  );

  test(
    "the server's rule and the picker's codes are one set",
    () => {
      for (const text of EVERY_THREE) {
        if (picker.has(text)) expect(isAirportOnRecord(text), text).toBe(true);
        else if (isAirportOnRecord(text)) {
          // On record and not the picker's: a code the names table holds, read as its own.
          expect(resolveAirport(text), text).toMatchObject({ kind: "code" });
        }
      }
    },
    SLOW
  );

  test(
    "the picker's bundle carries those codes, and the picker reads them",
    async () => {
      const src = clientScriptSrc("airport-picker");
      expect(src).toBeTruthy();
      const code = await (clientScriptResponse(src as string) as Response).text();
      expect(code).toContain(ON_RECORD.join(" "));
      expect(code).not.toContain("AIRPORT_CODES_ON_RECORD");
    },
    SLOW
  );
});

/**
 * One From/To box as the browser runs it: attachAirportBox over stand-ins for
 * the DOM calls it makes, given the lists a site's own form carries.
 */
function boxWith(lists: { prefer: string[]; served: string[] }, prefilled = "") {
  type Row = {
    dataset: Record<string, string>;
    cells: Array<{ textContent: string }>;
    closest: () => Row;
  };
  const handlers = new Map<string, Array<(e: Record<string, unknown>) => void>>();
  const on = (target: string) => (type: string, fn: (e: Record<string, unknown>) => void) => {
    const key = `${target}:${type}`;
    handlers.set(key, [...(handlers.get(key) ?? []), fn]);
  };
  const fire = (key: string, event: Record<string, unknown> = {}) => {
    const e = { preventDefault() {}, ...event };
    for (const fn of handlers.get(key) ?? []) fn(e);
  };
  const input = {
    value: prefilled,
    addEventListener: on("input"),
    setAttribute() {},
    removeAttribute() {},
    focus() {},
  };
  const list = {
    id: "origin-list",
    hidden: true,
    children: [] as Row[],
    replaceChildren(...rows: Row[]) {
      this.children = rows;
    },
    addEventListener: on("list"),
  };
  const hint = { textContent: "", className: "" };
  const g = globalThis as Record<string, unknown>;
  const before = g.document;
  g.document = {
    activeElement: null,
    addEventListener() {},
    createElement: (): Record<string, unknown> => {
      const el: Record<string, unknown> = {
        dataset: {},
        cells: [],
        textContent: "",
        className: "",
        setAttribute() {},
        scrollIntoView() {},
        append(...cells: unknown[]) {
          (el.cells as unknown[]).push(...cells);
        },
        closest: () => el,
      };
      return el;
    },
  };
  const servedSet = new Set(lists.served);
  const box = attachAirportBox({
    input: input as unknown as HTMLInputElement,
    list: list as unknown as HTMLElement,
    hint: hint as unknown as HTMLElement,
    announce() {},
    prefer: lists.prefer,
    openNow: prefilled === "",
    onRecord: pickerKnows,
    served: (code) => servedSet.has(code),
  });
  const key = (name: string) => fire("input:keydown", { key: name });
  const rows = () =>
    list.children.map((row) => ({
      name: row.cells[0].textContent,
      code: row.cells[1].textContent,
    }));
  return {
    type(text: string) {
      input.value = text;
      fire("input:input");
    },
    rows,
    /** Enter with no row highlighted is the form's: it is sent. */
    enter: () => box.resolve(),
    /** The button takes the focus from the box first, and the list closes. */
    button() {
      fire("input:blur");
      return box.resolve();
    },
    /** Down to the top row, Enter to choose it, and the form is sent. */
    downEnter() {
      key("ArrowDown");
      key("Enter");
      return box.resolve();
    },
    /** A tap on a row, and the form is sent. */
    tap(index: number) {
      fire("list:click", { target: list.children[index] });
      return box.resolve();
    },
    send: () => box.resolve(),
    value: () => input.value,
    hint: () => hint.textContent,
    restore() {
      g.document = before;
    },
  };
}

/** A box, used, and the stand-in document put back. */
function inBox<T>(
  lists: { prefer: string[]; served: string[] },
  use: (box: ReturnType<typeof boxWith>) => T,
  prefilled = ""
): T {
  const box = boxWith(lists, prefilled);
  try {
    return use(box);
  } finally {
    box.restore();
  }
}

/** What main sent for three letters that start one served city. */
const CITIES: Array<[string, string]> = [
  ["pho", "PHX"],
  ["tuc", "TUS"],
  ["van", "YVR"],
  ["mun", "MUC"],
  ["tac", "SEA"],
];
/** Three letters that start several cities: main asked. */
const ASKED = ["hou", "por", "kan", "col", "bal"];
/** Codes no city starts with: the code is the airport. */
const CODES = ["azo", "bus", "aaa", "zzv"];

describe("the box on each site's own form, by Enter, the button, Down then Enter, and a tap on the top row", () => {
  let app: ReturnType<typeof createApp>;
  /** Each form with boxes, and the lists its page hands the picker. */
  const forms: Array<{ form: string; prefer: string[]; served: string[] }> = [];
  beforeAll(async () => {
    app = createApp(openSnapshot());
    const read = async (label: string, host: string, path: string, id: string) => {
      const { status, text } = await bodyOf(app, path, host);
      expect(status, label).toBe(200);
      const attrs = elementAttrs(text, id);
      expect(attrs["data-picker-src"], label).toBeTruthy();
      const codes = (name: string) => (attrs[name] ?? "").split(" ").filter(Boolean);
      forms.push({
        form: label,
        prefer: codes("data-busy-airports"),
        served: codes("data-served-airports"),
      });
    };
    for (const site of Object.values(SITES)) {
      if (site.scope === "ALL" || !site.features.routePlannerPage) continue;
      const host = site.canonicalHost;
      const { text: home } = await bodyOf(app, "/", host);
      if (home.includes('id="home-route-search"')) {
        await read(`${host} home`, host, "/", "home-route-search");
      }
      await read(`${host} planner`, host, "/route-planner", "route-form");
    }
  });

  const WAYS = ["enter", "button", "downEnter", "tap"] as const;
  const sentBy = (box: ReturnType<typeof boxWith>, way: (typeof WAYS)[number]) =>
    way === "tap" ? box.tap(0) : box[way]();

  test("there is a home search and three planners", () => {
    expect(forms.filter((f) => f.form.endsWith("home")).length).toBeGreaterThanOrEqual(1);
    expect(forms.filter((f) => f.form.endsWith("planner")).length).toBeGreaterThanOrEqual(3);
    for (const { form, served } of forms) {
      for (const code of served) expect(code, form).toMatch(/^[A-Z]{3}$/);
    }
  });

  test("three letters that start one city go to the city, not to the bare code", () => {
    for (const lists of forms) {
      for (const [typed, city] of CITIES) {
        for (const way of WAYS) {
          const label = `${lists.form} ${typed} ${way}`;
          inBox(lists, (box) => {
            box.type(typed);
            expect(box.rows()[0].code, label).toBe(city);
            expect(box.rows(), label).toContainEqual({
              name: "Airport code",
              code: typed.toUpperCase(),
            });
            expect(sentBy(box, way), label).toBe(city);
            expect(box.value(), label).toBe(city);
            expect(box.hint(), label).toBe(airportPlaceName(city) as string);
          });
        }
      }
    }
  });

  test("three letters that start several cities ask, and the top row is a named airport", () => {
    for (const lists of forms) {
      for (const typed of ASKED) {
        const code = typed.toUpperCase();
        for (const way of WAYS) {
          const label = `${lists.form} ${typed} ${way}`;
          inBox(lists, (box) => {
            box.type(typed);
            const sent = sentBy(box, way);
            if (way === "enter" || way === "button") {
              expect(sent, label).toBeNull();
              expect(box.hint(), label).toMatch(/^\d+ airports match “\w+”\. Choose one\.$/);
              const rows = box.rows();
              expect(rows[0].code, label).not.toBe(code);
              expect(rows[0].name, label).not.toBe("Airport code");
              expect(rows, label).toContainEqual({ name: "Airport code", code });
              // The airports this airline serves come before the rest.
              const named = rows.filter((r) => r.code !== code);
              const firstElsewhere = named.findIndex((r) => !lists.served.includes(r.code));
              const lastHere = named.findLastIndex((r) => lists.served.includes(r.code));
              if (firstElsewhere >= 0) expect(lastHere, label).toBeLessThan(firstElsewhere);
            } else {
              expect(sent, label).not.toBeNull();
              expect(sent, label).not.toBe(code);
              expect(AIRPORT_NAMES[sent as string], label).toBeTruthy();
            }
          });
        }
      }
    }
  });

  test("the code's own row, once picked, is sent as that code and stays it", () => {
    for (const lists of forms) {
      for (const typed of [...CITIES.map(([t]) => t), ...ASKED]) {
        const code = typed.toUpperCase();
        const label = `${lists.form} ${typed}`;
        inBox(lists, (box) => {
          box.type(typed);
          const at = box.rows().findIndex((r) => r.code === code);
          expect(at, label).toBeGreaterThan(0);
          expect(box.tap(at), label).toBe(code);
          expect(box.value(), label).toBe(code);
          expect(box.hint(), label).toBe("");
          // Sent a second time, it is still the code that was picked.
          expect(box.send(), label).toBe(code);
          // Typed over, the letters are read afresh.
          box.type(typed);
          expect(box.enter(), label).not.toBe(code);
        });
        // A page already searched by the code: the box holds it, and it is sent again as it is.
        inBox(lists, (box) => expect(box.send(), label).toBe(code), code);
      }
    }
  });

  test("a code no city starts with is that airport, by every way", () => {
    for (const lists of forms) {
      for (const typed of CODES) {
        const code = typed.toUpperCase();
        if (!picker.has(code)) continue;
        for (const way of WAYS) {
          const label = `${lists.form} ${typed} ${way}`;
          inBox(lists, (box) => {
            box.type(typed);
            expect(box.rows()[0], label).toEqual({ name: "Airport code", code });
            expect(sentBy(box, way), label).toBe(code);
            expect(box.value(), label).toBe(code);
            expect(box.hint(), label).toBe("");
          });
        }
      }
    }
  });

  test(
    "on every form, no code is sent in place of a city its letters start",
    () => {
      for (const lists of forms) {
        const served = (c: string) => lists.served.includes(c);
        for (const code of CITY_CLASH) {
          if (served(code)) continue;
          const sent = resolveAirport(code, lists.prefer, pickerKnows, served);
          expect(sent, `${lists.form} ${code}`).toEqual(resolveSansOwn(code, lists.prefer, sent));
        }
        for (const code of NO_CLASH) {
          expect(resolveAirport(code, lists.prefer, pickerKnows, served), code).toEqual({
            kind: "code",
            code,
            name: nameOf(code),
          });
        }
      }
    },
    SLOW
  );

  test("the served airports a form lists are ones the plan finds flights for", async () => {
    const local = { headers: { "x-forwarded-for": "127.0.0.1" } };
    for (const site of Object.values(SITES)) {
      if (site.scope === "ALL" || !site.features.routePlannerPage) continue;
      const { text } = await bodyOf(app, "/route-planner", site.canonicalHost);
      const listed = (elementAttrs(text, "route-form")["data-served-airports"] ?? "")
        .split(" ")
        .filter(Boolean);
      for (const code of listed) {
        const other = code === "DEN" ? "ORD" : "DEN";
        const json = (await jsonOf(
          app,
          `/api/plan-route?origin=${code}&destination=${other}`,
          site.canonicalHost,
          local
        )) as { message?: string };
        expect(json.message ?? "", `${site.canonicalHost} ${code}`).not.toContain(
          `flights on record to or from ${code}`
        );
      }
    }
  });
});

/**
 * What the text sent before the code was known, with the code's own row put
 * back where the sent form shows it: the two must be the same answer.
 */
function resolveSansOwn(
  code: string,
  prefer: string[],
  now: ReturnType<typeof resolveAirport>
): ReturnType<typeof resolveAirport> {
  const before = resolveAirport(code, prefer);
  if (before.kind !== "choose" || now.kind !== "choose") return before;
  return { kind: "choose", matches: now.matches, total: before.total + 1 };
}

describe("the planner page and the plan address, for each such code", () => {
  let app: ReturnType<typeof createApp>;
  beforeAll(() => {
    app = createApp(openSnapshot());
  });
  // Loopback is exempt from the per-caller limit: this reads hundreds of plans.
  const local = { headers: { "x-forwarded-for": "127.0.0.1" } };
  // Any placed airport that is not the code itself: the sentence is about the code.
  const other = (code: string) => (code === "DEN" ? "ORD" : "DEN");

  test(
    "the box keeps the code, with no other airport's name under it",
    async () => {
      for (const host of PLANNER_HOSTS) {
        for (const code of ONCE_ANOTHER) {
          const path = `/route-planner?origin=${code}&destination=${other(code)}`;
          const { status, text } = await bodyOf(app, path, host, local);
          expect(status, `${host} ${path}`).toBe(200);
          expect(elementAttrs(text, "origin").value, path).toBe(code);
          const hint = text.match(/id="origin-hint"[^>]*>([^<]*)</)?.[1] ?? "";
          expect(hint, `${host} ${path}`).toBe(nameOf(code) ?? "");
        }
      }
    },
    SLOW
  );

  test(
    "an airport on record is never called one with no record",
    async () => {
      for (const host of PLANNER_HOSTS) {
        for (const code of ONCE_ANOTHER) {
          for (const pair of [
            `origin=${code}&destination=${other(code)}`,
            `origin=${other(code)}&destination=${code}`,
          ]) {
            const json = (await jsonOf(app, `/api/plan-route?${pair}`, host, local)) as {
              message?: string;
            };
            const message = json.message ?? "";
            expect(message, `${host} ${pair}`).not.toContain("No airport on record");
            // The page says what the address says.
            if (message) {
              const { text } = await bodyOf(app, `/route-planner?${pair}`, host, local);
              expect(readableText(text), `${host} ${pair}`).toContain(message);
            }
          }
        }
      }
    },
    SLOW
  );
});
