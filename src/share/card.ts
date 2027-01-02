/**
 * The share picture of one page: its subject, the answer in a word or a
 * figure, the page's own sentence, and the date the data behind it was true.
 * 1200x630 PNG, drawn in-process (see raster.ts) in the nightly cards' palette.
 *
 * Every string is drawn as glyph outlines, never as markup, so nothing printed
 * here can break out of anything; `printable` only keeps unknown characters
 * from rendering as boxes.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { PLANE, STAND, type YearBody } from "../client/year-view";
import type { Tone } from "../components/ui/tone-classes";
import { Font } from "./font";
import { Canvas, type Rgb, hexRgb, textWidth } from "./raster";

export const SHARE_CARD_WIDTH = 1200;
export const SHARE_CARD_HEIGHT = 630;

export interface ShareCard {
  /** Site label, top left: "UNITED STARLINK TRACKER". */
  label: string;
  domain: string;
  /** Brand accent, "#0ea5e9". */
  accent: string;
  /** YYYY-MM-DD of the data behind the card. */
  asOf: string;
  /** What the page is about: "UA123", "N12345", "ORD". */
  subject: string;
  /** Beside the subject: the date asked about, the aircraft type. */
  context: string | null;
  /** The answer, large: "YES", "74%", "NOT YET". */
  figure: string;
  tone: Tone;
  /** What the figure counts or means, small capitals under it. */
  caption: string | null;
  /** The page's own answer sentence(s). */
  sentence: string;
}

const BG = hexRgb("#0a0f1a");
const RULE = hexRgb("#232c40");
const TEXT = hexRgb("#f3f6fb");
const SECONDARY = hexRgb("#aab6c8");
const MUTED = hexRgb("#7b8aa3");
// index.html's tones. A neutral answer (a plain no) reads in the primary text
// colour, as on the answer card.
const TONE_RGB: Partial<Record<Tone, Rgb>> = {
  success: hexRgb("#22c55e"),
  warn: hexRgb("#f59e0b"),
};

const MARGIN = 64;
const INNER = SHARE_CARD_WIDTH - MARGIN * 2;
const FIGURE_SIZE = 136;
const SENTENCE_SIZE = 24;
const SENTENCE_LINES = 3;

let fonts: { bold: Font; medium: Font } | undefined;

function loadFonts() {
  if (!fonts) {
    const read = (file: string) =>
      new Font(readFileSync(path.join(import.meta.dir, "fonts", file)));
    fonts = {
      bold: read("JetBrainsMono-ExtraBold.ttf"),
      medium: read("JetBrainsMono-Medium.ttf"),
    };
  }
  return fonts;
}

/** Text the font can draw: whitespace runs fold to one space, a character it
 * has no glyph for becomes "?". */
function printable(font: Font, raw: string): string {
  let out = "";
  for (const ch of raw.replace(/\s+/g, " ").trim()) {
    out += font.has(ch.codePointAt(0) as number) ? ch : "?";
  }
  return out;
}

/** The largest size up to `max` at which `str` fits `width`. */
function fitSize(font: Font, str: string, max: number, width: number, tracking = 0): number {
  const at1 = textWidth(font, str, 1, tracking);
  return at1 > 0 ? Math.min(max, width / at1) : max;
}

/**
 * Whole sentences, wrapped, as many as fit: a sentence cut short can turn its
 * meaning ("…lists N1 with Starlink" without the "but"). Only a first sentence
 * too long for the box on its own is cut, at a word, with an ellipsis.
 */
export function wrapSentences(text: string, perLine: number, maxLines: number): string[] {
  const wrap = (s: string): string[] => {
    const lines: string[] = [];
    let line = "";
    for (const word of s.split(" ")) {
      if (!line) line = word;
      else if (line.length + 1 + word.length <= perLine) line += ` ${word}`;
      else {
        lines.push(line);
        line = word;
      }
    }
    if (line) lines.push(line);
    return lines;
  };
  // Split after a full stop that ends a word, so "united.com" stays whole.
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  let kept = "";
  for (const s of sentences) {
    const next = kept ? `${kept} ${s}` : s;
    if (wrap(next).length > maxLines) break;
    kept = next;
  }
  if (kept) return wrap(kept);
  const lines = wrap(text).slice(0, maxLines);
  const last = lines.length - 1;
  if (last >= 0) lines[last] = `${(lines[last] as string).slice(0, perLine - 1).trimEnd()}…`;
  return lines;
}

/** The sentence lines as the card draws them (the font is monospaced). */
export function sentenceLines(text: string): string[] {
  const perLine = Math.floor(INNER / textWidth(loadFonts().medium, "0", SENTENCE_SIZE));
  return wrapSentences(text, perLine, SENTENCE_LINES);
}

export function drawShareCard(card: ShareCard): Uint8Array {
  const { bold, medium } = loadFonts();
  const canvas = new Canvas(SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT, BG);
  const accent = hexRgb(card.accent);
  const tone = TONE_RGB[card.tone] ?? TEXT;

  canvas.rect(0, 0, 12, SHARE_CARD_HEIGHT, accent);

  canvas.text(medium, printable(medium, card.label.toUpperCase()), MARGIN, 80, 22, MUTED, 0.32);

  const subject = printable(bold, card.subject);
  const subjectSize = fitSize(bold, subject, 76, INNER * 0.6);
  canvas.text(bold, subject, MARGIN, 172, subjectSize, TEXT);
  if (card.context) {
    const x = MARGIN + textWidth(bold, subject, subjectSize) + 28;
    const context = printable(medium, card.context);
    const size = fitSize(medium, context, 30, SHARE_CARD_WIDTH - MARGIN - x);
    canvas.text(medium, context, x, 172, size, MUTED);
  }

  const figure = printable(bold, card.figure.toUpperCase());
  const figureSize = fitSize(bold, figure, FIGURE_SIZE, INNER, -0.02);
  // Sit every figure on one cap-height band, so a long one that was scaled
  // down doesn't float above the caption.
  const figureBase = 226 + (FIGURE_SIZE * bold.capHeight) / bold.unitsPerEm;
  canvas.text(bold, figure, MARGIN - figureSize * 0.02, figureBase, figureSize, tone, -0.02);

  canvas.roundRect(MARGIN, figureBase + 24, 420, 5, 3, accent);
  let y = figureBase + 68;
  if (card.caption) {
    const caption = printable(medium, card.caption.toUpperCase());
    canvas.text(medium, caption, MARGIN, y, fitSize(medium, caption, 22, INNER, 0.22), MUTED, 0.22);
    y += 42;
  }

  for (const line of sentenceLines(printable(medium, card.sentence))) {
    canvas.text(medium, line, MARGIN, y, SENTENCE_SIZE, SECONDARY);
    y += 34;
  }

  canvas.rect(MARGIN, 542, INNER, 1, RULE);
  canvas.text(medium, printable(medium, card.domain), MARGIN, 586, 20, MUTED, 0.04);
  const stamp = `AS OF ${card.asOf}`;
  const stampWidth = textWidth(medium, stamp, 20, 0.12);
  canvas.text(medium, stamp, SHARE_CARD_WIDTH - MARGIN - stampWidth, 586, 20, TEXT, 0.12);

  return canvas.png();
}

/** The hangar replay's picture: the year's two counts over one square per
 * aircraft of the hangar, lit as the replay lights them. */
export interface HangarCard extends ShareCard {
  squares: { before: number; during: number; rest: number };
  /** The legend's three words, in the squares' order. */
  legend: readonly [before: string, during: string, rest: string];
}

const WAFFLE_TOP = 318;
const WAFFLE_BOTTOM = 482;

/** The largest square, with its gap, at which `n` squares fill `width` by
 * `height` in rows; never under 2 px. */
export function waffleGrid(n: number, width: number, height: number) {
  for (let size = 24; size > 2; size--) {
    const gap = Math.max(1, Math.round(size / 4));
    const pitch = size + gap;
    const cols = Math.floor((width + gap) / pitch);
    const rows = Math.ceil(n / cols);
    if (rows * pitch - gap <= height) return { size, pitch, cols, rows };
  }
  const cols = Math.floor((width + 1) / 3);
  return { size: 2, pitch: 3, cols, rows: Math.ceil(n / cols) };
}

export function drawHangarCard(card: HangarCard): Uint8Array {
  const { bold, medium } = loadFonts();
  const canvas = new Canvas(SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT, BG);
  const accent = hexRgb(card.accent);

  canvas.rect(0, 0, 12, SHARE_CARD_HEIGHT, accent);
  canvas.text(medium, printable(medium, card.label.toUpperCase()), MARGIN, 80, 22, MUTED, 0.32);

  const subject = printable(bold, card.subject);
  const subjectSize = fitSize(bold, subject, 60, INNER * 0.6);
  canvas.text(bold, subject, MARGIN, 150, subjectSize, TEXT);
  if (card.context) {
    const x = MARGIN + textWidth(bold, subject, subjectSize) + 24;
    const context = printable(medium, card.context);
    canvas.text(
      medium,
      context,
      x,
      150,
      fitSize(medium, context, 30, SHARE_CARD_WIDTH - MARGIN - x),
      MUTED
    );
  }

  // "228 → 759": the year's first count dim, the end's in the accent its
  // squares are lit in.
  const figure = printable(bold, card.figure);
  const size = fitSize(bold, figure, 96, INNER, -0.02);
  const parts = figure.split(" ");
  const colors = [SECONDARY, MUTED, accent];
  let x = MARGIN - size * 0.02;
  const space = textWidth(bold, " ", size, -0.02);
  parts.forEach((part, i) => {
    canvas.text(bold, part, x, 254, size, colors[Math.min(i, 2)] ?? accent, -0.02);
    x += textWidth(bold, part, size, -0.02) + space;
  });
  if (card.caption) {
    const caption = printable(medium, card.caption.toUpperCase());
    canvas.text(medium, caption, MARGIN, 292, fitSize(medium, caption, 20, INNER, 0.2), MUTED, 0.2);
  }

  const { before, during, rest } = card.squares;
  const total = before + during + rest;
  const grid = waffleGrid(total, INNER, WAFFLE_BOTTOM - WAFFLE_TOP);
  const fills: [number[][], number[][], number[][]] = [[], [], []];
  for (let i = 0; i < total; i++) {
    const sx = MARGIN + (i % grid.cols) * grid.pitch;
    const sy = WAFFLE_TOP + Math.floor(i / grid.cols) * grid.pitch;
    const s = grid.size;
    fills[i < before ? 0 : i < before + during ? 1 : 2].push([
      sx,
      sy,
      sx + s,
      sy,
      sx + s,
      sy + s,
      sx,
      sy + s,
    ]);
  }
  const swatches: Array<[Rgb, number]> = [
    [accent, 0.4],
    [accent, 1],
    [RULE, 1],
  ];
  fills.forEach((polys, i) => {
    const [color, alpha] = swatches[i] as [Rgb, number];
    if (polys.length) canvas.fill(polys, color, alpha);
  });

  let lx = MARGIN;
  card.legend.forEach((word, i) => {
    const [color, alpha] = swatches[i] as [Rgb, number];
    canvas.rect(lx, 506, 14, 14, color, alpha);
    const label = printable(medium, word);
    canvas.text(medium, label, lx + 22, 519, 18, MUTED);
    lx += 22 + textWidth(medium, label, 18) + 36;
  });

  canvas.rect(MARGIN, 542, INNER, 1, RULE);
  canvas.text(medium, printable(medium, card.domain), MARGIN, 586, 20, MUTED, 0.04);
  const stamp = `AS OF ${card.asOf}`;
  const stampWidth = textWidth(medium, stamp, 20, 0.12);
  canvas.text(medium, stamp, SHARE_CARD_WIDTH - MARGIN - stampWidth, 586, 20, TEXT, 0.12);

  return canvas.png();
}

/** A year page's picture: its count at each end over the page's own planes,
 * parked by type and lit as on its last frame. */
export interface YearCard extends ShareCard {
  groups: ReadonlyArray<{
    body: YearBody;
    types: ReadonlyArray<{
      name: string;
      total: number;
      atStart: number;
      planes: readonly unknown[];
    }>;
    none: ReadonlyArray<{ total: number }>;
  }>;
}

const YEAR_TOP = 262;
const YEAR_GAP = 40;
const YEAR_ACROSS: Record<YearBody, number> = { regional: 60, narrowbody: 60, widebody: 46 };
const YEAR_FILLS = {
  regional: [hexRgb("#8a5632"), hexRgb("#d0803f")],
  mainline: [hexRgb("#16658d"), hexRgb("#0ea5e9")],
  none: hexRgb("#28344a"),
} as const;

export function drawYearCard(card: YearCard): Uint8Array {
  const { bold, medium } = loadFonts();
  const canvas = new Canvas(SHARE_CARD_WIDTH, SHARE_CARD_HEIGHT, BG);
  const accent = hexRgb(card.accent);

  canvas.rect(0, 0, 12, SHARE_CARD_HEIGHT, accent);
  const title = printable(bold, `${card.subject}${card.context ? `: ${card.context}` : ""}`);
  canvas.text(bold, title, MARGIN, 80, fitSize(bold, title, 44, INNER), TEXT);

  const parts = printable(bold, card.figure).split(" ");
  const size = 104;
  const space = textWidth(bold, " ", size, -0.02);
  let x = MARGIN - size * 0.02;
  parts.forEach((part, i) => {
    canvas.text(
      bold,
      part,
      x,
      184,
      size,
      [SECONDARY, MUTED, accent][Math.min(i, 2)] ?? accent,
      -0.02
    );
    x += textWidth(bold, part, size, -0.02) + space;
  });
  if (card.caption) {
    const caption = printable(medium, card.caption);
    canvas.text(medium, caption, MARGIN, 226, fitSize(medium, caption, 24, INNER), SECONDARY);
  }

  const width = (INNER - YEAR_GAP) / 2;
  const right = SHARE_CARD_WIDTH - MARGIN;
  (["regional", "mainline"] as const).forEach((side, i) => {
    const lit = card.groups
      .filter((g) => (g.body === "regional") === (side === "regional"))
      .reduce((n, g) => n + g.types.reduce((m, t) => m + t.planes.length, 0), 0);
    const words = `${lit} ${side}`;
    const y = 146 + i * 38;
    const wide = textWidth(medium, words, 26);
    canvas.text(medium, words, right - wide, y, 26, TEXT);
    canvas.roundRect(right - wide - 32, y - 19, 20, 20, 4, YEAR_FILLS[side][1]);
  });
  const columns = [["regional", "widebody"], ["narrowbody"]] as const;
  columns.forEach((bodies, c) => {
    const left = MARGIN + c * (width + YEAR_GAP);
    let y = YEAR_TOP;
    for (const body of bodies) {
      const group = card.groups.find((g) => g.body === body);
      if (!group) continue;
      const across = YEAR_ACROSS[body];
      const side = width / across;
      const [atStart, joined] = YEAR_FILLS[body === "regional" ? "regional" : "mainline"];
      const none = group.none.reduce((n, t) => n + t.total, 0);
      const blocks = [
        ...group.types.map((t) => ({
          name: t.name,
          total: t.total,
          atStart: t.atStart,
          lit: t.planes.length,
        })),
        ...(none > 0 ? [{ name: "Other types", total: none, atStart: 0, lit: 0 }] : []),
      ];
      for (const b of blocks) {
        const tally = `${b.lit} of ${b.total}`;
        canvas.text(medium, printable(medium, b.name), left, y + 13, 15, SECONDARY);
        canvas.text(medium, tally, left + width - textWidth(medium, tally, 15), y + 13, 15, MUTED);
        y += 19;
        const planes: [number[][], number[][], number[][]] = [[], [], []];
        for (let i = 0; i < b.total; i++) {
          const px = left + (i % across) * side;
          const py = y + Math.floor(i / across) * side;
          planes[i < b.atStart ? 0 : i < b.lit ? 1 : 2].push(
            PLANE.map((v, k) => (k % 2 ? py : px) + (v * side) / STAND)
          );
        }
        [atStart, joined, YEAR_FILLS.none].forEach((color, i) => {
          const polygons = planes[i] as number[][];
          if (polygons.length) canvas.fill(polygons, color);
        });
        y += Math.ceil(b.total / across) * side + 3;
      }
    }
  });

  canvas.text(medium, printable(medium, card.domain), MARGIN, 612, 18, MUTED, 0.04);
  const stamp = `AS OF ${card.asOf}`;
  canvas.text(
    medium,
    stamp,
    SHARE_CARD_WIDTH - MARGIN - textWidth(medium, stamp, 18, 0.12),
    612,
    18,
    MUTED,
    0.12
  );

  return canvas.png();
}
