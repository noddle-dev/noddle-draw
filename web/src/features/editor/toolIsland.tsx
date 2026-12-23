/**
 * features/editor/toolIsland — the tool island's slot table, key map and
 * doodle glyphs, shared by the island (SimpleMode.tsx) and the command
 * palette (CommandPalette.tsx) so both always list the same tools/keys.
 */
import { SHAPE_SECTIONS, type PaletteEntry } from "../diagram";

/** One island slot: a MODE (select cursor / draw-arrow) or a shape to add. */
export type IslandMode = "select" | "arrow" | "text" | "pan" | "pen" | "eraser" | "laser";
export type IslandItem = (
  | { kind: "mode"; mode: IslandMode; label: string; letter?: string }
  | { kind: "shape"; entry: PaletteEntry; letter?: string }
) & {
  /** Digit shortcut (1–9) — only the core tools; extras are letter-only so
   * adding a tool never renumbers the ones people already know. */
  digit?: number;
};

/**
 * The island: H hand, 1 select, 2 rectangle, 3 TEXT (the most-used tool after
 * boxes), 4 ellipse, 5 arrow, 6 diamond, then P pen, E eraser and K laser.
 * Rounded / note / sticky are not on the island — they live in ⋯ (Shapes
 * panel) and the Library.
 */
export const ISLAND: IslandItem[] = (() => {
  const section = (name: string) =>
    SHAPE_SECTIONS.find((s) => s.name === name)?.entries ?? [];
  const basic = section("Basic");
  const byKind = (k: string) => basic.find((e) => e.kind === k);
  const core: (IslandItem | null | undefined)[] = [
    { kind: "mode", mode: "select", label: "Select", letter: "v" },
    byKind("rect") && { kind: "shape", entry: byKind("rect")!, letter: "r" },
    { kind: "mode", mode: "text", label: "Text", letter: "t" },
    byKind("ellipse") && { kind: "shape", entry: byKind("ellipse")!, letter: "o" },
    { kind: "mode", mode: "arrow", label: "Arrow", letter: "a" },
    byKind("diamond") && { kind: "shape", entry: byKind("diamond")!, letter: "d" },
  ];
  const numbered = (core.filter(Boolean) as IslandItem[]).map((t, i) => ({ ...t, digit: i + 1 }));
  return [
    { kind: "mode", mode: "pan", label: "Hand", letter: "h" },
    ...numbered,
    { kind: "mode", mode: "pen", label: "Pen", letter: "p" },
    { kind: "mode", mode: "eraser", label: "Eraser", letter: "e" },
    { kind: "mode", mode: "laser", label: "Laser pointer", letter: "k" },
  ] as IslandItem[];
})();

/** key (digit or letter) → ISLAND index. */
export const TOOL_KEYS: Record<string, number> = (() => {
  const m: Record<string, number> = {};
  ISLAND.forEach((t, i) => {
    if (t.digit) m[String(t.digit)] = i;
    if (t.letter && m[t.letter] === undefined) m[t.letter] = i;
  });
  return m;
})();

/** The keyboard hint for a slot's tooltip ("2 · R"). */
export const keyHint = (i: number): string => {
  const t = ISLAND[i];
  if (!t.digit) return (t.letter ?? "").toUpperCase();
  return t.letter ? `${t.digit} · ${t.letter.toUpperCase()}` : String(t.digit);
};
/** What the corner of the button shows: the digit, else the letter. */
export const cornerKey = (i: number): string => {
  const t = ISLAND[i];
  return t.digit ? String(t.digit) : (t.letter ?? "").toUpperCase();
};

export const MODE_TITLES: Record<IslandMode, string> = {
  select: "the normal cursor",
  text: "click the canvas to type a label",
  arrow: "drag from a shape or empty canvas to draw an arrow",
  pan: "drag to move around the board (or hold Space)",
  pen: "draw freehand",
  eraser: "sweep over objects to erase them",
  laser: "point at things — the trail fades, nothing is saved",
};

/** Doodle-style inline glyphs for the mode slots (no emoji per repo rule). */
export function ModeGlyph({ mode }: { mode: IslandMode }) {
  const P = { viewBox: "0 0 24 24", width: 18, height: 18, fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  if (mode === "pan") {
    return (
      <svg {...P}>
        <path d="M8 12.5 V6.5 C8 5.4, 9.8 5.4, 9.8 6.5 V11.5 M9.8 6 V4.8 C9.8 3.7, 11.6 3.7, 11.6 4.8 V11 M11.6 5.4 C11.6 4.3, 13.4 4.3, 13.4 5.4 V11.2 M13.4 7 C13.4 5.9, 15.2 5.9, 15.2 7 V13.5 C15.2 17.5, 13 19.6, 10.6 19.6 C8.4 19.6, 7.1 18.4, 5.8 16.2 L4.4 13.6 C3.9 12.6, 5.3 11.8, 6 12.6 L8 14.6" />
      </svg>
    );
  }
  if (mode === "pen") {
    return (
      <svg {...P}>
        <path d="M14.8 5.2 L18.8 9.2 L9 19 L4.6 19.4 L5 15 Z M13 7 L17 11" />
      </svg>
    );
  }
  if (mode === "eraser") {
    return (
      <svg {...P}>
        <path d="M13.6 5.4 L19.6 11.4 L11.8 19.2 L7.4 19.2 L4.4 16.2 C3.8 15.6, 3.8 14.6, 4.4 14 Z M8.6 9.4 L14.6 15.4 M11.8 19.2 H19.6" />
      </svg>
    );
  }
  if (mode === "laser") {
    return (
      <svg {...P}>
        <path d="M4.5 19.5 L13.2 10.8" />
        <path d="M16.6 4.2 L16.9 6.4 M20.2 7.4 L18 7.8 M19.5 3.9 L18.1 5.6" />
        <circle cx="15.4" cy="8.6" r="2.1" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (mode === "text") {
    return (
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
        <path d="M5.2 6.4 C9 5.8, 15 5.9, 18.8 6.3" />
        <path d="M12.1 6.2 C11.9 10.5, 12.2 15, 11.9 19.2" />
        <path d="M9.4 19.3 C10.9 19.1, 13.2 19.2, 14.6 19.4" />
      </svg>
    );
  }
  return mode === "select" ? (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 3.5 L18.5 12 L12.5 13.2 L15.5 19.5 L13 20.6 L10.2 14.2 L6 17.5 Z" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 20 C9 17, 14 11, 19 6" />
      <path d="M13.5 5.5 L19 6 L18.5 11.5" />
    </svg>
  );
}

/** Doodle book-of-shapes for the Library slot (hand-drawn, no emoji). */
export function LibraryGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.4 5.2 C7.4 4.6, 10 5, 12 6.4 C14 5, 16.6 4.6, 19.6 5.2 L19.4 18.6 C16.5 18.1, 14 18.4, 12 19.8 C10 18.4, 7.5 18.1, 4.6 18.6 Z" />
      <path d="M12 6.5 C12.1 10.8, 11.9 15.4, 12 19.6" />
      <path d="M6.9 8.6 C7.8 8.5, 8.7 8.5, 9.5 8.7 L9.4 11 C8.6 11.1, 7.7 11.1, 6.9 11 Z" />
      <path d="M15.8 8.4 C16.8 8.6, 17.2 9.5, 16.9 10.4 C16.5 11.3, 15.3 11.4, 14.8 10.7 C14.3 9.9, 14.8 8.4, 15.8 8.4 Z" />
      <path d="M7 14.2 C7.9 14.1, 8.8 14.1, 9.6 14.3" />
      <path d="M14.5 14.2 C15.5 14.1, 16.3 14.1, 17.1 14.3" />
    </svg>
  );
}

/** Doodle speech bubble with a + — the comment-pin tool. */
export function CommentGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.8 6 C4.9 4.9, 19 4.8, 19.2 6.1 L19.1 14.8 C19 15.9, 12.6 15.8, 10.8 15.9 L6.9 19.2 L7.4 15.8 C5.6 15.8, 4.8 15.5, 4.8 14.7 Z" />
      <path d="M12 7.6 C12.1 9.2, 11.9 11.2, 12 13 M9.1 10.4 C10.8 10.3, 13.2 10.4, 14.9 10.3" />
    </svg>
  );
}

/** Doodle padlock for the tool-lock slot (open shackle when unlocked). */
export function LockGlyph({ locked }: { locked: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.5 11.2 C5.4 10.8, 18.7 10.6, 18.6 11.3 L18.4 19.6 C18.3 20.2, 5.8 20.3, 5.7 19.7 Z" />
      <path d={locked ? "M8.3 11 V8 C8.2 4.6, 15.8 4.5, 15.7 8 V11" : "M8.3 11 V8 C8.2 4.6, 15.4 4.4, 15.6 7.2"} />
    </svg>
  );
}

