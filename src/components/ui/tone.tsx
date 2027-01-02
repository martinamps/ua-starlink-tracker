import type React from "react";
import { PILL_BOX, type Tone, pillColors, toneColor } from "./tone-classes";

export { TONE_TEXT, type Tone } from "./tone-classes";

const PILL = "shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium";

// One line while it fits its row, then it wraps: a long label at a large text
// size is wider than a phone, and a pill that cannot wrap widens the page.
const PILL_WRAP = "max-w-full shrink-0 rounded-2xl px-2 py-0.5 text-xs font-medium";

export function Pill({
  tone,
  wrap = false,
  children,
}: {
  tone: Tone;
  /** true: wraps like text. "box": wraps inside one rounded box. */
  wrap?: boolean | "box";
  children: React.ReactNode;
}) {
  return (
    <span
      className={wrap === "box" ? PILL_BOX : wrap ? PILL_WRAP : PILL}
      style={pillColors(toneColor(tone)) as React.CSSProperties}
    >
      {children}
    </span>
  );
}
