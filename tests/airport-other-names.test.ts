/**
 * What else people call a place (src/utils/airport-other-names.ts). Until 2027
 * "Cabo San Lucas" found no airport and "Azores" only Santa Maria's.
 *
 * The lines held here:
 *  - every name is spelled as the search reads it, stands once, and offers the
 *    airports it lists, best first;
 *  - the names take nothing away: while one is being typed, what the names
 *    table finds is where it was, and three letters read as they did;
 *  - the airports the table lacks are named as the register names them.
 */

import { describe, expect, test } from "bun:test";
import { attachAirportBox } from "../src/client/airport-picker";
import { clientScriptResponse, clientScriptSrc } from "../src/client/bundle";
import { PLACE_ALIASES } from "../src/utils/airport-aliases";
import { AIRPORT_NAMES, airportPlaceName as handName } from "../src/utils/airport-names";
import { isAirportOnRecord } from "../src/utils/airport-on-record";
import { NAMES_BEYOND_TABLE, OTHER_NAMES } from "../src/utils/airport-other-names";
import { airportPlaceName } from "../src/utils/airport-places";
import { isRetiredAirportCode } from "../src/utils/airport-renames";
import { foldPlace, resolveAirport, searchAirports } from "../src/utils/airport-search";
import { isHandPlacedAirport } from "../src/utils/airport-tz";

const ALL = OTHER_NAMES.flatMap(({ names, airports }) => names.map((name) => ({ name, airports })));
const codes = (text: string, prefer: string[] = []) =>
  searchAirports(text, 600, prefer).matches.map((m) => m.code);
/** What a sent box does with the text: the one airport, or the choices it opens with. */
const sent = (text: string): string | string[] => {
  const r = resolveAirport(text);
  return r.kind === "code" ? r.code : r.kind === "choose" ? r.matches.map((m) => m.code) : [];
};

/** "st louis" is typed "saint louis" too. */
const long = (name: string) => name.replace(/\bst\b/g, "saint").replace(/\bft\b/g, "fort");
/**
 * Does the names table alone hold this text, by the starts of its words, and
 * do its names start with it? Worked out here from the table, apart from the
 * search.
 */
const TABLE = Object.keys(AIRPORT_NAMES)
  .filter((code) => !isRetiredAirportCode(code))
  .map((code) => ({ code, name: long(foldPlace(handName(code) as string)) }));

describe("the list of names", () => {
  test("each is spelled as the search reads it, and stands once", () => {
    const seen = ALL.map(({ name }) => name);
    for (const name of seen) expect(foldPlace(name), name).toBe(name);
    expect(new Set(seen).size).toBe(seen.length);
    // The page's own list (airport-aliases.ts) already answers for its names.
    const page = new Set(PLACE_ALIASES.flatMap(({ names }) => names.map(foldPlace)));
    for (const name of seen) expect(page.has(name), name).toBe(false);
  });

  test("each has four letters or more, and is no airport's code", () => {
    for (const { name } of ALL) {
      expect(name.replace(/ /g, "").length, name).toBeGreaterThanOrEqual(4);
      if (/^[kp][a-z]{3}$/.test(name))
        expect(AIRPORT_NAMES[name.slice(1).toUpperCase()]).toBeUndefined();
    }
  });

  test("each airport is one the search can name, and all fit the open list", () => {
    for (const { airports, names } of OTHER_NAMES) {
      expect(airports.length, names[0]).toBeLessThanOrEqual(8);
      expect(new Set(airports).size, names[0]).toBe(airports.length);
      for (const code of airports) {
        expect(AIRPORT_NAMES[code] || NAMES_BEYOND_TABLE[code], `${names[0]} ${code}`).toBeTruthy();
        expect(isRetiredAirportCode(code), code).toBe(false);
      }
    }
  });
});

describe("a place typed by another name", () => {
  test("offers its airports first, in the order written", () => {
    for (const { name, airports } of ALL) {
      const lead = codes(name).slice(0, airports.length);
      expect(lead, name).toEqual([...airports]);
      expect(codes(name.toUpperCase()), name).toEqual(codes(name));
      const now = sent(name);
      if (typeof now === "string") expect(airports as string[], name).toEqual([now]);
      else expect(now.slice(0, airports.length), name).toEqual([...airports]);
    }
  });

  test("the airports this airline flies most come first among them", () => {
    expect(codes("california", ["SAN", "SFO"]).slice(0, 3)).toEqual(["SAN", "SFO", "LAX"]);
  });

  test("the ones asked for find their airport", () => {
    for (const typed of ["Cabo San Lucas", "San José del Cabo", "cabo", "CABO SAN LUCAS "]) {
      expect(sent(typed), typed).toBe("SJD");
    }
    expect(sent("Azores")).toEqual(["PDL", "SMA"]);
    expect(sent("Ponta Delgada")).toBe("PDL");
    expect(sent("oahu")).toBe("HNL");
    expect(sent("disney world")).toBe("MCO");
    expect(sent("disneyland")).toBe("SNA");
    expect(sent("St Pete")).toBe("TPA");
    expect(sent("saint barths")).toBe("SXM");
  });

  test("a place no airport of ours is near still finds nothing", () => {
    for (const typed of ["atlantis", "bern", "zzzz"]) {
      expect(resolveAirport(typed), typed).toEqual({ kind: "none" });
    }
  });
});

describe("the word airport, and a code beside its place", () => {
  test("are read past", () => {
    for (const [typed, code] of [
      ["Dulles Airport", "IAD"],
      ["washington dulles international airport", "IAD"],
      ["Denver International", "DEN"],
      ["denver intl. airport", "DEN"],
      ["LAX airport", "LAX"],
      ["paris cdg", "CDG"],
      ["SFO San Francisco", "SFO"],
    ]) {
      expect(sent(typed), typed).toBe(code);
    }
    // Alone, it is no place.
    expect(resolveAirport("airport")).toEqual({ kind: "none" });
  });

  test("no airport's name holds the words that are dropped", () => {
    for (const { name } of [...TABLE, ...ALL]) {
      expect(name).not.toMatch(/ (airport|international|intl)$/);
    }
  });
});

describe("the names take nothing away", () => {
  const typedAs = new Set<string>();
  for (const { name } of TABLE) {
    for (let n = 1; n <= name.length; n++) typedAs.add(name.slice(0, n).trim());
    for (const word of name.split(" ")) {
      for (let n = 1; n <= Math.min(word.length, 6); n++) typedAs.add(word.slice(0, n));
    }
  }
  const whole = new Set(ALL.map(({ name }) => name.replace(/ /g, "")));
  const alias = PLACE_ALIASES.flatMap(({ names }) => names.map(foldPlace));
  const holds = (name: string, q: string) =>
    q.split(" ").every((t) => name.split(" ").some((w) => w.startsWith(t)));

  test("what the table finds is still offered, ahead of what only they find", () => {
    for (const q of typedAs) {
      // The page's own list decides these alone, as before.
      if (alias.some((name) => name.replace(/ /g, "") === q.replace(/ /g, ""))) continue;
      const found = codes(q);
      const table = TABLE.filter(({ name }) => holds(name, q)).map(({ code }) => code);
      for (const code of table) expect(found.includes(code), `${q} ${code}`).toBe(true);
      if (whole.has(q.replace(/ /g, ""))) continue;
      const names = OTHER_NAMES.filter((o) => o.names.some((n) => n.startsWith(q)));
      const added = found.filter((c) => NAMES_BEYOND_TABLE[c] && !table.includes(c));
      if (names.length === 0 && added.length === 0) continue;
      const last = Math.max(-1, ...table.map((code) => found.indexOf(code)));
      for (const code of added) expect(found.indexOf(code), `${q} ${code}`).toBeGreaterThan(last);
    }
  });

  test("the one airport whose name starts with the text is still searched", () => {
    let alone = 0;
    for (const q of typedAs) {
      if (q.replace(/ /g, "").length < 4 || whole.has(q.replace(/ /g, ""))) continue;
      const table = TABLE.filter(({ name }) => holds(name, q));
      if (table.length !== 1 || !table[0].name.startsWith(q)) continue;
      if (alias.some((name) => name.startsWith(q))) continue;
      if (/^[kp][a-z]{3}$/.test(q) && AIRPORT_NAMES[q.slice(1).toUpperCase()]) continue;
      expect(sent(q), q).toBe(table[0].code);
      alone++;
    }
    expect(alone).toBeGreaterThan(1000);
    for (const [typed, code] of [
      ["vancouver", "YVR"],
      ["san francisco", "SFO"],
      ["naples", "NAP"],
      ["colomb", "CMB"],
    ]) {
      expect(codes(typed)[0], typed).toBe(code);
    }
  });

  test("three letters never read these names", () => {
    const only = new Set(Object.keys(NAMES_BEYOND_TABLE));
    const LETTERS = "abcdefghijklmnopqrstuvwxyz";
    for (const a of LETTERS)
      for (const b of LETTERS)
        for (const c of LETTERS) {
          const q = a + b + c;
          const found = codes(q);
          expect(
            found.some((code) => only.has(code)),
            q
          ).toBe(false);
        }
    expect(sent("pho")).toBe("PHX");
    // "oah" starts "oahu": the box waits for the fourth letter.
    expect(codes("oah")).toEqual([]);
    expect(codes("oahu")).toEqual(["HNL"]);
  }, 60_000);
});

describe("the airports the names table lacks", () => {
  test("are named as the server names them, and not placed by hand", () => {
    for (const [code, name] of Object.entries(NAMES_BEYOND_TABLE)) {
      expect(airportPlaceName(code), code).toBe(name);
      expect(AIRPORT_NAMES[code], code).toBeUndefined();
      expect(isHandPlacedAirport(code), code).toBe(false);
      expect(codes(name)[0], name).toBe(code);
      // "Dominica" is also how the Dominican Republic starts: the box asks.
      if (code !== "DOM") expect(sent(name), name).toBe(code);
    }
  });

  test("the browser's picker carries the names; the planner's own script does not", async () => {
    const script = async (name: "airport-picker" | "route-planner") =>
      (clientScriptResponse(clientScriptSrc(name) as string) as Response).text();
    expect(await script("airport-picker")).toContain("cabo san lucas");
    expect(await script("route-planner")).not.toContain("cabo san lucas");
  });

  test("one chosen from the list stays that airport when the form is sent", () => {
    // YAK typed is how Yakima starts; chosen by name it is Yakutat.
    const handlers = new Map<string, (e: Record<string, unknown>) => void>();
    const input = {
      value: "",
      addEventListener: (type: string, fn: (e: Record<string, unknown>) => void) =>
        handlers.set(type, fn),
      setAttribute() {},
      removeAttribute() {},
      focus() {},
    };
    const hint = { textContent: "", className: "" };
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
    const before = g.document;
    g.document = {
      activeElement: null,
      addEventListener() {},
      createElement: () => ({ dataset: {}, setAttribute() {}, append() {}, scrollIntoView() {} }),
    };
    try {
      const box = attachAirportBox({
        input: input as unknown as HTMLInputElement,
        list: list as unknown as HTMLElement,
        hint: hint as unknown as HTMLElement,
        announce() {},
        prefer: [],
        openNow: true,
        onRecord: (code) => isAirportOnRecord(code) && !AIRPORT_NAMES[code],
      });
      const key = (k: string) => handlers.get("keydown")?.({ key: k, preventDefault() {} });
      input.value = "yakutat";
      handlers.get("input")?.({});
      key("ArrowDown");
      key("Enter");
      expect(input.value).toBe("YAK");
      expect(hint.textContent).toBe("Yakutat");
      expect(box.resolve()).toBe("YAK");
      expect(hint.textContent).toBe("Yakutat");
      // Typed by hand, the same three letters still mean Yakima.
      input.value = "yak";
      handlers.get("input")?.({});
      expect(box.resolve()).toBe("YKM");
    } finally {
      g.document = before;
    }
  });
});
