/**
 * features/generate/DraftingTable — the "AI is working" state of New-with-AI.
 *
 * No invented progress: everything this screen SAYS is true.
 *   drafting → the request is in flight; a real elapsed clock and what was
 *              actually sent. The sketch that assembles itself on the paper is
 *              openly labelled as a placeholder.
 *   result   → the model answered: the REAL node/edge counts, and the REAL
 *              board inks itself onto the paper (MiniDiagram of the response).
 *   saving   → creating the document.
 *   opening  → the paper morphs into the editor canvas (View Transitions;
 *              instant switch when unsupported or under reduced motion).
 * "Stop waiting" detaches honestly: the request can't be recalled, so the
 * board still lands in this browser's recent boards if it finishes.
 *
 * Modal dialog: focus moves to the stop button, Esc = stop waiting, Tab stays
 * inside, status changes are announced politely.
 */
import { forwardRef, useEffect, useRef, useState } from "react";
import type { DiagramEdge, DiagramNode } from "../../editor-core/diagram";
import { MiniDiagram } from "../templates/Thumbnails";

export type DraftPhase = "drafting" | "result" | "saving" | "opening";

export interface DraftingState {
  phase: DraftPhase;
  startedAt: number;
  /** "description" | "Mermaid code" — what was actually sent. */
  source: string;
  /** When the model answered (epoch ms) — the honest "answered in". */
  answeredAt: number | null;
  result: { nodes: DiagramNode[]; edges: DiagramEdge[] } | null;
}

/* ---- the placeholder sketch ------------------------------------------------ */

type Stroke = { d: string; fill?: string; anchor: [number, number] };

const INK = "#2d3142";
const SOFT = ["#e3e2fe", "#ffe3cf", "#d9f3e6", "#fff3b8", "#dbeafe"];

/** Slightly wobbly rounded box path — hand-drawn, deterministic. */
function box(x: number, y: number, w: number, h: number, j: number): string {
  const k = (n: number) => ((Math.sin(n * 12.9898 + j * 78.233) * 43758.5453) % 1) * 2.2;
  return (
    `M${x + 6} ${y + k(1)}` +
    `C${x + w * 0.35} ${y - 1 + k(2)} ${x + w * 0.7} ${y + 1 + k(3)} ${x + w - 6} ${y + k(4)}` +
    `Q${x + w + 1} ${y + 1} ${x + w + k(5)} ${y + 8}` +
    `C${x + w + 1 + k(6)} ${y + h * 0.4} ${x + w - 1} ${y + h * 0.7} ${x + w + k(7)} ${y + h - 7}` +
    `Q${x + w - 1} ${y + h + 1} ${x + w - 8} ${y + h + k(8)}` +
    `C${x + w * 0.65} ${y + h + 1 + k(9)} ${x + w * 0.3} ${y + h - 1} ${x + 7} ${y + h + k(10)}` +
    `Q${x - 1} ${y + h} ${x + k(11)} ${y + h - 8}` +
    `C${x - 1 + k(12)} ${y + h * 0.6} ${x + 1} ${y + h * 0.3} ${x + k(13)} ${y + 7}` +
    `Q${x} ${y} ${x + 6} ${y + k(1)}Z`
  );
}
function arrow(x1: number, y1: number, x2: number, y2: number): string {
  const mx = (x1 + x2) / 2 + (y2 - y1) * 0.06;
  const my = (y1 + y2) / 2 - (x2 - x1) * 0.06;
  const a = Math.atan2(y2 - my, x2 - mx);
  const h1 = [x2 - 9 * Math.cos(a - 0.45), y2 - 9 * Math.sin(a - 0.45)];
  const h2 = [x2 - 9 * Math.cos(a + 0.45), y2 - 9 * Math.sin(a + 0.45)];
  return `M${x1} ${y1}Q${mx} ${my} ${x2} ${y2}M${h1[0]} ${h1[1]}L${x2} ${y2}L${h2[0]} ${h2[1]}`;
}
function scribble(x: number, y: number, w: number): string {
  return `M${x} ${y}c${w * 0.2}-3 ${w * 0.35} 3 ${w * 0.5} 0s${w * 0.32} 3 ${w * 0.5}-1`;
}

/** Three little diagram families the placeholder cycles through. */
const LAYOUTS: Stroke[][] = [
  // left → right flow with a decision
  [
    { d: box(40, 120, 96, 54, 1), fill: SOFT[0], anchor: [88, 120] },
    { d: scribble(58, 148, 60), anchor: [118, 148] },
    { d: arrow(140, 147, 196, 147), anchor: [196, 147] },
    { d: "M250 102l50 46-50 46-50-46z", fill: SOFT[1], anchor: [250, 102] },
    { d: arrow(302, 147, 360, 110), anchor: [360, 110] },
    { d: box(364, 74, 104, 52, 2), fill: SOFT[2], anchor: [416, 74] },
    { d: scribble(382, 101, 68), anchor: [450, 101] },
    { d: arrow(302, 150, 360, 196), anchor: [360, 196] },
    { d: box(364, 172, 104, 52, 3), fill: SOFT[3], anchor: [416, 172] },
    { d: scribble(384, 199, 64), anchor: [448, 199] },
  ],
  // a top-down tree
  [
    { d: box(206, 30, 108, 50, 4), fill: SOFT[0], anchor: [260, 30] },
    { d: scribble(226, 56, 68), anchor: [294, 56] },
    { d: arrow(240, 84, 130, 140), anchor: [130, 140] },
    { d: arrow(260, 84, 260, 140), anchor: [260, 140] },
    { d: arrow(280, 84, 390, 140), anchor: [390, 140] },
    { d: box(76, 144, 108, 50, 5), fill: SOFT[4], anchor: [130, 144] },
    { d: box(206, 144, 108, 50, 6), fill: SOFT[2], anchor: [260, 144] },
    { d: box(336, 144, 108, 50, 7), fill: SOFT[1], anchor: [390, 144] },
    { d: scribble(96, 170, 66) + scribble(226, 170, 66) + scribble(356, 170, 66), anchor: [420, 170] },
    { d: "M110 230h40M240 230h40M370 230h40", anchor: [410, 230] },
  ],
  // a hub with a database and a queue
  [
    { d: box(196, 110, 128, 64, 8), fill: SOFT[0], anchor: [260, 110] },
    { d: scribble(220, 143, 80), anchor: [300, 143] },
    { d: "M60 58c0-8 60-8 60 0v50c0 8-60 8-60 0zM60 58c0 8 60 8 60 0", fill: SOFT[2], anchor: [90, 50] },
    { d: arrow(124, 92, 192, 126), anchor: [192, 126] },
    { d: "M392 52h72v44h-72z", fill: SOFT[3], anchor: [428, 52] },
    { d: "M410 52v44M428 52v44M446 52v44", anchor: [446, 96] },
    { d: arrow(328, 128, 388, 84), anchor: [388, 84] },
    { d: box(376, 196, 96, 48, 9), fill: SOFT[1], anchor: [424, 196] },
    { d: arrow(326, 160, 372, 210), anchor: [372, 210] },
    { d: box(48, 196, 96, 48, 10), fill: SOFT[4], anchor: [96, 196] },
    { d: arrow(192, 160, 148, 210), anchor: [148, 210] },
  ],
];

const STEP_MS = 520;
const HOLD_STEPS = 4;

function reducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** The self-assembling sketch: one stroke at a time, a pencil leading. */
function AssemblingSketch({ seed }: { seed: number }) {
  const still = reducedMotion();
  const [layout, setLayout] = useState(seed % LAYOUTS.length);
  const [step, setStep] = useState(still ? 99 : 0);
  const strokes = LAYOUTS[layout];

  useEffect(() => {
    if (still) return;
    const t = window.setInterval(() => {
      setStep((s) => {
        if (s >= strokes.length + HOLD_STEPS) {
          setLayout((l) => (l + 1) % LAYOUTS.length);
          return 0;
        }
        return s + 1;
      });
    }, STEP_MS);
    return () => window.clearInterval(t);
  }, [still, strokes.length]);

  const fading = !still && step > strokes.length + HOLD_STEPS - 2;
  const at = strokes[Math.min(step, strokes.length - 1)]?.anchor ?? [260, 140];
  return (
    <svg className={`draft-sketch${fading ? " fading" : ""}`} viewBox="0 0 520 270" aria-hidden="true" focusable="false">
      <g key={layout}>
        {strokes.map((s, i) => (
          <path
            key={i}
            d={s.d}
            pathLength={1}
            className={`draft-stroke${i < step ? " on" : ""}`}
            fill={s.fill ?? "none"}
            stroke={INK}
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </g>
      {!still && (
        <g className="draft-pencil" style={{ transform: `translate(${at[0]}px, ${at[1]}px)` }}>
          <g transform="rotate(-140)">
            <path d="M0 0l7-3 40-3v12l-40-3z" fill="#ffd27a" stroke={INK} strokeWidth="1.6" strokeLinejoin="round" />
            <path d="M47-6h9c2 4 2 8 0 12h-9z" fill="#f6a7b0" stroke={INK} strokeWidth="1.6" strokeLinejoin="round" />
            <path d="M0 0l3-1.3v2.6z" fill={INK} />
          </g>
        </g>
      )}
    </svg>
  );
}

/* ---- the dialog ------------------------------------------------------------- */

function useElapsed(startedAt: number, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  return Math.max(0, Math.floor((now - startedAt) / 1000));
}

function clock(s: number): string {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export const DraftingTable = forwardRef<HTMLDivElement, { state: DraftingState; onStop: () => void }>(
  function DraftingTable({ state, onStop }, paperRef) {
    const { phase, result } = state;
    const elapsed = useElapsed(state.startedAt, phase === "drafting");
    const dialogRef = useRef<HTMLDivElement | null>(null);
    const stopRef = useRef<HTMLButtonElement | null>(null);

    useEffect(() => {
      const prev = document.activeElement as HTMLElement | null;
      stopRef.current?.focus();
      return () => { if (prev && document.contains(prev)) prev.focus(); };
    }, []);
    // The stop button leaves with the drafting phase — keep focus in the dialog.
    useEffect(() => {
      if (phase !== "drafting") dialogRef.current?.focus();
    }, [phase]);

    const onKeyDown = (e: React.KeyboardEvent) => {
      if (e.key === "Escape" && phase === "drafting") {
        e.preventDefault();
        onStop();
      } else if (e.key === "Tab") {
        // one focusable control (or none) → keep focus inside the dialog
        e.preventDefault();
        (stopRef.current ?? dialogRef.current)?.focus();
      }
    };

    const shapes = result?.nodes.length ?? 0;
    const arrows = result?.edges.length ?? 0;
    let title = "AI-Noddle is drafting your board";
    let detail: string;
    if (phase === "drafting") {
      detail =
        elapsed < 45
          ? "The sketch above is just keeping you company — your real board replaces it the moment the model answers."
          : "Still working. Big boards and slower models take longer — nothing has failed.";
    } else if (phase === "result") {
      title = `Got ${plural(shapes, "shape")} and ${plural(arrows, "arrow")}`;
      detail = "Here's your board — saving it now.";
    } else if (phase === "saving") {
      title = `Got ${plural(shapes, "shape")} and ${plural(arrows, "arrow")}`;
      detail = "Saving it as a board…";
    } else {
      title = "Opening your board";
      detail = "Handing it over to the canvas…";
    }

    return (
      <div className="gen-overlay draft-overlay" role="presentation">
        <div
          ref={dialogRef}
          className={`draft-card phase-${phase}`}
          role="dialog"
          aria-modal="true"
          aria-labelledby="draft-title"
          aria-describedby="draft-detail"
          tabIndex={-1}
          onKeyDown={onKeyDown}
        >
          <div className="draft-paper" ref={paperRef}>
            {result && shapes > 0 ? (
              <span className="draft-result">
                <MiniDiagram nodes={result.nodes} edges={result.edges} inked className="tpl-mini-svg draft-result-svg" size="92%" />
              </span>
            ) : (
              <AssemblingSketch seed={state.startedAt} />
            )}
            {phase === "drafting" && <span className="draft-tag">placeholder sketch</span>}
          </div>

          <div className="draft-status">
            <div className="draft-title-row">
              <span className={`draft-dot${phase === "drafting" ? " live" : " done"}`} aria-hidden="true" />
              <h2 id="draft-title" aria-live="polite">{title}</h2>
              {phase === "drafting" && (
                <span className="draft-clock" aria-label={`${elapsed} seconds elapsed`}>{clock(elapsed)}</span>
              )}
            </div>
            <p id="draft-detail" className="draft-detail">{detail}</p>
            <ol className="draft-steps" aria-label="Progress">
              <li className="done">Sent your {state.source}</li>
              <li className={phase === "drafting" ? "now" : "done"}>
                {phase === "drafting" || state.answeredAt == null
                  ? "Waiting for the model"
                  : `Model answered in ${clock(Math.max(1, Math.round((state.answeredAt - state.startedAt) / 1000)))}`}
              </li>
              <li className={phase === "saving" || phase === "result" ? "now" : phase === "opening" ? "done" : ""}>Save as a board</li>
              <li className={phase === "opening" ? "now" : ""}>Open on the canvas</li>
            </ol>
            {phase === "drafting" && (
              <div className="draft-foot">
                <span className="draft-note">Stopping won't cancel the request — if it finishes, the board lands under ☰ → Open recent.</span>
                <button ref={stopRef} type="button" className="btn" onClick={onStop}>Stop waiting</button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  },
);
