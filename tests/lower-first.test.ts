// A sentence quoted after a colon reads mid-sentence, so its first letter is
// lowered; a code that opens it keeps every capital it has.

import { describe, expect, test } from "bun:test";
import { lowerFirst } from "../src/components/ui/format";

describe("lowerFirst", () => {
  test("lowers a plain capitalized first word", () => {
    expect(lowerFirst("The 737 MAX 9 is on both departures")).toBe(
      "the 737 MAX 9 is on both departures"
    );
    expect(lowerFirst("A 737-800 flew it")).toBe("a 737-800 flew it");
    expect(lowerFirst("Its aircraft vary")).toBe("its aircraft vary");
    expect(lowerFirst("Hawaiian-operated A330s")).toBe("hawaiian-operated A330s");
    expect(lowerFirst("Alaska's count")).toBe("alaska's count");
  });

  test("never lowers a flight number, an airport, a tail or a type code", () => {
    for (const s of [
      "AS11 is on more than one aircraft type",
      "UA5212 flies it",
      "SEA–LAX is flown by",
      "N491AS flew it",
      "B737-MAX8 days",
      "A330 aircraft",
      "MAX 8s are half done",
    ]) {
      expect(lowerFirst(s)).toBe(s);
    }
  });

  test("leaves a sentence that opens with a digit or a small letter alone", () => {
    expect(lowerFirst("737-800s have none")).toBe("737-800s have none");
    expect(lowerFirst("none of its 6")).toBe("none of its 6");
    expect(lowerFirst("")).toBe("");
  });
});
