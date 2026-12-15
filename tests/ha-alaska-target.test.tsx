import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { allFaqEntries, getContent } from "../src/airlines/content";
import { AIRLINES } from "../src/airlines/registry";
import { rolloutTargets } from "../src/airlines/targets";

// The Hawaiian site's merger answer once said Alaska would finish "by the end
// of 2027", a date Alaska never gave: its own words are "by 2027". The answer
// now quotes the stored target, with the day Alaska said it.
describe("Hawaiian merger answer quotes Alaska's stored target", () => {
  const target = rolloutTargets("AS").find((t) => t.fractionOfTracked === 1);
  const entry = allFaqEntries(getContent(AIRLINES.HA)).find((e) =>
    e.q.includes("Alaska Airlines merger")
  );

  test("the target carries Alaska's own words", () => {
    expect(target?.statedWords).toBeTruthy();
  });

  test("the answer says the stored words, their date and source, and no deadline of ours", () => {
    expect(entry).toBeDefined();
    const html = renderToStaticMarkup(
      <div>{entry?.a({ starlinkCount: 0, totalCount: 0 } as never)}</div>
    );
    expect(html).toContain(target?.statedWords as string);
    expect(html).toContain("Aug 20, 2025");
    expect(html).toContain(target?.source.url as string);
    expect(html).not.toContain("end of 2027");
  });
});
