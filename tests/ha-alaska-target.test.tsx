import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { allFaqEntries, getContent } from "../src/airlines/content";
import { AIRLINES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";

// The Hawaiian site's merger answer quotes the stored target, with the day
// Alaska said it, and never words of ours in its place.
describe("Hawaiian merger answer quotes Alaska's stored target", () => {
  const target = rolloutTargets("AS").find((t) => t.fractionOfTracked === 1);
  const entry = allFaqEntries(getContent(AIRLINES.HA)).find((e) =>
    e.q.includes("Alaska Airlines merger")
  );

  test("the target carries Alaska's own words", () => {
    expect(target?.statedWords).toBeTruthy();
  });

  test("the answer says the stored words, their date and source, and no second deadline", () => {
    expect(entry).toBeDefined();
    const html = renderToStaticMarkup(
      <div>{entry?.a({ starlinkCount: 0, totalCount: 0 } as never)}</div>
    );
    expect(html).toContain(target?.statedWords as string);
    expect(html).toContain("Apr 20, 2026");
    expect(html).toContain(target?.source.url as string);
    expect(html.match(/end of 2027/g)).toHaveLength(1);
  });
});
