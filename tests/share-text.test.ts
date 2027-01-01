import { expect, test } from "bun:test";
import { shareText } from "../src/utils/share-text";

test("sharing text changes no value, and leaves the columns it isn't given alone", () => {
  const rows = () => [
    { flight: "UA1", from: "SFO", to: null as string | null, at: 1 },
    { flight: "UA1", from: "LAX", to: "SFO", at: 2 },
    { flight: "SFO", from: "SFO", to: "", at: 1 },
    { flight: "UA2", from: "SFO", to: "", at: 0 },
  ];
  const given = rows();
  expect(shareText(given, ["flight", "from", "to", "at"])).toBe(given);
  expect(given).toEqual(rows());
  expect(shareText(rows(), ["flight"])).toEqual(rows());
  expect(shareText([], [])).toEqual([]);
});
