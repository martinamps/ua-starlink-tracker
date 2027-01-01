/**
 * What a hub /airlines/{slug} page says when its link is pasted into a chat,
 * forum or post, or shown as a search snippet: og:title, the meta, og and
 * twitter descriptions, and the share picture.
 *
 * All three copy the page's own lead: its H1, the airline's dated summary
 * under it, and the rollout-status pill. Nothing is worded here; the only
 * text added is the page's own source stamp, where the part of the summary
 * that fits a preview carries no date of its own.
 */

import type { AirlineConfig } from "../airlines/registry";
import { type AirlineFactsEntry, factsStamp, formatFactDate } from "../airlines/rollout-facts";
import { factsHeadline, trackedHeadline } from "../components/airlines-page";
import { factsPageStage, stageTone, trackedPageLabel, trackedPageStage } from "../components/atoms";
import { sentenceLines } from "../share/card";
import type { PerAirlineStat } from "../types";
import type { ShareAnswer } from "./share-picture";

/** The same ceiling every other page's og:description is clamped to. */
const PREVIEW_DESCRIPTION_MAX = 158;

/** The longest airline name the picture prints at a readable size. */
const PICTURE_NAME_MAX = 28;

const YEAR = /\b(?:19|20)\d{2}\b/;

// A full stop after a lower-case letter, digit or closing mark, before a
// capital: "U.S. carrier" and "united.com" stay whole.
const SENTENCE_BREAK = /(?<=[a-z0-9%)”"][.!?])\s+(?=[A-Z0-9“"])/;

/** Where a "; " or ", " ends a clause: never inside parentheses, where a
 * comma only separates a list ("(Frontier, Wizz Air, …)"). */
function lastClauseEnd(room: string): number {
  let depth = 0;
  let at = -1;
  for (let i = 0; i < room.length - 1; i++) {
    const ch = room[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if ((ch === ";" || ch === ",") && room[i + 1] === " " && depth === 0) at = i;
  }
  return at;
}

/**
 * Where a sentence may stop early and still be a whole, true one: before a new
 * clause or a loose modifier. Not at any comma: "every aircraft, including the
 * older 737-700s, by fall 2027" or "November 18, 2026" says something else, or
 * nothing, when cut there. In "on all its A350-900s, A330-900s and …" the first
 * type alone is as true as the list. Each stop is where the match begins.
 */
const WHOLE_UP_TO = new RegExp(
  [
    "[;:] ",
    ",? and (?:that|said|was) ",
    ", (?:when|whose|with|free|to start|starting|installed|investing) ",
    ", including [^,]+$",
    "(?<= on all its [^ ,]+), ",
  ].join("|"),
  "g"
);

/** `sentence` where it fits `max`, else the longest whole sentence it opens
 * with, a full stop put after it, past a quarter of `max`; null for none. */
function wholeHead(sentence: string, max: number): string | null {
  if (sentence.length <= max) return sentence;
  // A stop inside parentheses only separates a list ("(Frontier, Wizz Air, …)").
  const open = sentence.replace(/\([^()]*\)/g, (list) => "_".repeat(list.length));
  const at = [...open.matchAll(WHOLE_UP_TO)]
    .map((m) => m.index)
    .filter((i) => i < max && i > max / 4)
    .pop();
  return at === undefined ? null : `${sentence.slice(0, at)}.`;
}

/**
 * The longest clean head of `text` within `max`: whole sentences where any
 * fit, else the part of the first that is a sentence by itself, with what it
 * says in parentheses left out if only that fits. A first sentence with no
 * such part is cut at its last clause (past a third of the room, so the head
 * still says something), else at a word, and ends in an ellipsis.
 */
export function cutClean(text: string, max: number): string {
  if (text.length <= max) return text;
  const [first, ...rest] = text.split(SENTENCE_BREAK);
  let kept = wholeHead(first, max) ?? wholeHead(first.replace(/ \([^()]*\)/g, ""), max);
  if (kept) {
    for (const s of rest) {
      if (kept.length + 1 + s.length > max) break;
      kept += ` ${s}`;
    }
    return kept;
  }
  const room = text.slice(0, max - 1);
  const clause = lastClauseEnd(room);
  const word = room.lastIndexOf(" ");
  const at = clause > max / 3 ? clause : word > max / 2 ? word : room.length;
  return `${room.slice(0, at).replace(/[\s,;:.—–-]+$/, "")}…`;
}

/** The summary as a preview shows it: cut clean, and dated by the page's own
 * source stamp where the part that fits names no year. A whole sentence without
 * the stamp beats a broken one with it. */
export function previewDescription(
  summary: string,
  stamp: { label: string; date: string },
  max = PREVIEW_DESCRIPTION_MAX
): string {
  const whole = cutClean(summary, max);
  if (YEAR.test(whole)) return whole;
  const label = stamp.label.charAt(0).toUpperCase() + stamp.label.slice(1);
  const dated = ` ${label} ${formatFactDate(stamp.date)}.`;
  const head = cutClean(summary, max - dated.length);
  return head.endsWith("…") && !whole.endsWith("…") ? whole : `${head}${dated}`;
}

/** The pill's words past its stage, for the picture's caption under that
 * stage: "Announced, installs from 2027" stays whole, "Complete (Airbus fleet)" →
 * "Airbus fleet", "Installing; British Airways gives no count" → "British
 * Airways gives no count". */
export function stageDetail({ stage, label }: { stage: string; label: string }): string {
  if (!label.startsWith(stage)) return label;
  // "Announced, installs from early 2027" without its first word would say
  // the installs, not that they were announced: the date stays the airline's.
  if (stage === "Announced" && label !== stage) return label;
  return label
    .slice(stage.length)
    .replace(/^[\s·(;:,—–-]+/, "")
    .replace(/\)$/, "")
    .trim();
}

/** Under a no, the caption names a status, not a rollout. */
const NO_ROLLOUT: readonly string[] = ["Not Starlink", "No deal announced"];

export function pictureCaption(stage: { stage: string; label: string }): string {
  const no = NO_ROLLOUT.includes(stage.stage);
  const detail = stageDetail(stage);
  if (!detail) return no ? "Starlink status" : "Starlink rollout status";
  return `${no ? "Starlink status" : "Starlink rollout"} · ${detail}`;
}

/**
 * The summary as the picture can print it whole: where the card's own wrap
 * would cut a word, the summary is cut clean first, at the longest head
 * the card's lines hold.
 */
export function pictureSentence(summary: string): string {
  const fits = (text: string) => sentenceLines(text).join(" ") === text;
  if (fits(summary)) return summary;
  for (let max = summary.length - 1; max > 20; max--) {
    const head = cutClean(summary, max);
    if (fits(head)) return head;
  }
  return cutClean(summary, 20);
}

export interface AirlinePreview {
  title: string;
  /** The page's lead in full, for JSON-LD. */
  summary: string;
  /** The same, cut clean and dated, for the meta, og and twitter tags. */
  description: string;
  answer: ShareAnswer;
}

function preview(
  title: string,
  name: string,
  summary: string,
  entry: AirlineFactsEntry | null | undefined,
  stage: { stage: Parameters<typeof stageTone>[0]; label: string }
): AirlinePreview {
  return {
    title,
    summary,
    description: entry
      ? previewDescription(summary, factsStamp(entry))
      : cutClean(summary, PREVIEW_DESCRIPTION_MAX),
    answer: {
      subject: name,
      context: null,
      figure: stage.stage,
      tone: stageTone(stage.stage),
      caption: pictureCaption(stage),
      sentence: pictureSentence(summary),
    },
  };
}

/** A tracked airline's hub page: its H1, its dek and its status pill. */
export function trackedAirlinePreview(
  cfg: AirlineConfig,
  stat: PerAirlineStat | undefined,
  entry: AirlineFactsEntry | null | undefined
): AirlinePreview {
  const title = (stat ? trackedHeadline(cfg, stat, entry) : null) ?? `${cfg.name} Starlink Wi-Fi`;
  const label = stat ? trackedPageLabel(cfg, stat) : cfg.rollout.statusLabel;
  return preview(title, cfg.name, entry?.summary ?? cfg.rollout.phaseNote, entry, {
    stage: trackedPageStage(cfg, stat),
    label,
  });
}

/** A dated-facts airline page: its H1, its summary and its status pill. */
export function factsAirlinePreview(entry: AirlineFactsEntry): AirlinePreview {
  // A group's full roll of brands would print too small to read.
  const name =
    entry.name.length <= PICTURE_NAME_MAX ? entry.name : (entry.titleName ?? entry.shortName);
  return preview(factsHeadline(entry), name, entry.summary, entry, factsPageStage(entry));
}
