/**
 * United's home answer on how to check whether a flight has Starlink.
 * United added booking-time Starlink likelihood labels on united.com and the
 * United app on Dec 16, 2026 (based on scheduled aircraft type and departure
 * date, per united.com/en/us/fly/travel/inflight/starlink-wifi.html), beside
 * its three-day tracker. The answer names both, keeps our flight-history /
 * two-day assignment explanation, and notes that aircraft swaps can change it.
 */
import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { allFaqEntries } from "../src/airlines/content";
import { content as uaContent } from "../src/airlines/content/ua";
import { homeFaqJsonLd } from "../src/components/faq";
import { plain } from "./target-fixture";

const Q = "How do I know if my United flight has Starlink?";
const entry = allFaqEntries(uaContent).find((e) => e.q === Q);
if (!entry) throw new Error(`no "${Q}" on United's home page: nothing is tested`);

const STATS = { starlinkCount: 798, totalCount: 1649 };
const html = renderToStaticMarkup(React.createElement("div", null, entry.a(STATS)));
const visible = plain(html)
  .replace(/&quot;/g, '"')
  .replace(/ ([,.])/g, "$1")
  .replace(/\( /g, "(")
  .replace(/ \)/g, ")");

describe("United's home answer on checking a flight", () => {
  test("explains our flight check and Chrome extension", () => {
    expect(visible).toContain("About two days before departure United assigns the aircraft");
    expect(visible).toContain("based on the planes that flight has used recently");
    expect(visible).toContain("Chrome extension");
  });

  test("names United's booking-time availability and three-day tracker with links", () => {
    expect(visible).toContain(
      "United also shows Starlink availability when you book on united.com and in the United app"
    );
    expect(visible).toContain("based on the scheduled aircraft type and departure date");
    expect(visible).toContain('for flights "within three days of departure", in United\'s words');
    expect(visible).toContain("Neither guarantees Starlink if the aircraft is swapped.");
    expect(html).toContain("https://www.united.com/en/us/fly/travel/inflight/starlink-wifi.html");
    expect(html).toContain("https://starlinktracker.united.com/program/starlink");
  });

  test("the FAQPage data carries the same text as the page", () => {
    const ld = JSON.parse(homeFaqJsonLd([entry], STATS).replace(/^<script[^>]*>|<\/script>$/g, ""));
    const answer: string = ld.mainEntity[0].acceptedAnswer.text.replace(/&#x27;|\u0027/g, "'");
    expect(answer).toBe(visible);
  });
});
