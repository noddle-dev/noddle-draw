/**
 * features/diagram/tactile — tiny, view-only flourishes that make the board
 * feel like ink on paper:
 *
 *   • inkIn(ids)   — a freshly drawn/dropped/pasted shape blooms in (a quick
 *                    ink-soak fade + a 4% settle). Wired to diagramStore's
 *                    LOCAL "born" signal, so collab/undo/page loads never play it.
 *   • snapPulse(p) — a ring + two ink specks where an arrow end binds to a
 *                    shape (magnet engage, and a stronger one on release).
 *
 * Everything is Web Animations on transient elements inside DiagramLayer's
 * `#ink-fx` group (data-editor-only → stripped from every export/capture) or
 * on the node's own shape group (an animation never touches an attribute, so
 * nothing is saved, broadcast or recorded in history). Off for
 * prefers-reduced-motion. Cost per call: one or two short animations — never
 * per pointermove work.
 */
import type { Vec } from "../../editor-core/diagram";
import { edgePath } from "../../editor-core/diagram";
import { onNodesBorn, useDiagramStore } from "../../state/diagramStore";
import { useEditorStore } from "../../state/editorStore";

const NS = "http://www.w3.org/2000/svg";
const INK = "#6965db";

export function reducedMotion(): boolean {
  return typeof window !== "undefined" &&
    !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function fxLayer(): SVGGElement | null {
  const host = useEditorStore.getState().refs?.host;
  return (host?.querySelector("#ink-fx") as SVGGElement | null) ?? null;
}

function nodeShapeGroup(id: string): SVGGElement | null {
  const host = useEditorStore.getState().refs?.host;
  const g = host?.querySelector(`[data-diagram-node="${CSS.escape(id)}"]`);
  // the shape+label wrapper (first non-editor-only <g> child)
  return (g ? ([...g.children].find((c) => c.tagName === "g" && !c.hasAttribute("data-editor-only")) as SVGGElement | undefined) : undefined) ?? null;
}

/** Bloom freshly created shapes in (one rAF later, once React mounted them). */
export function inkIn(ids: string[]): void {
  if (reducedMotion() || !ids.length) return;
  requestAnimationFrame(() => {
    for (const id of ids.slice(0, 40)) {
      const g = nodeShapeGroup(id);
      if (!g || typeof g.animate !== "function") continue;
      // Scale about the shape's own centre — set inline only for the 300ms
      // and removed after, so no style ever leaks into a save/bake.
      g.style.transformBox = "fill-box";
      g.style.transformOrigin = "center";
      const a = g.animate(
        [
          { opacity: 0.15, transform: "scale(0.94)", filter: "blur(1.2px)" },
          { opacity: 1, transform: "scale(1.012)", filter: "blur(0px)", offset: 0.65 },
          { opacity: 1, transform: "scale(1)", filter: "blur(0px)" },
        ],
        { duration: 300, easing: "cubic-bezier(.2,.8,.25,1)" },
      );
      const done = () => {
        g.style.removeProperty("transform-box");
        g.style.removeProperty("transform-origin");
      };
      a.addEventListener("finish", done);
      a.addEventListener("cancel", done);
    }
  });
}

/** A bind "snap": ring burst + two specks at content point `p`. */
export function snapPulse(p: Vec, opts: { strong?: boolean; color?: string } = {}): void {
  if (reducedMotion()) return;
  const fx = fxLayer();
  if (!fx) return;
  const z = useEditorStore.getState().cam.z || 1;
  const color = opts.color ?? INK;
  const strong = !!opts.strong;
  const g = document.createElementNS(NS, "g");
  g.setAttribute("transform", `translate(${p.x} ${p.y}) scale(${1 / z})`); // constant screen size
  const ring = document.createElementNS(NS, "circle");
  ring.setAttribute("r", strong ? "15" : "11");
  ring.setAttribute("fill", "none");
  ring.setAttribute("stroke", color);
  ring.setAttribute("stroke-width", strong ? "2.2" : "1.6");
  const dot = document.createElementNS(NS, "circle");
  dot.setAttribute("r", strong ? "4" : "3");
  dot.setAttribute("fill", color);
  g.append(ring, dot);
  const specks: SVGCircleElement[] = [];
  if (strong) {
    for (const [dx, dy] of [[-1, -0.7], [0.9, -0.85]]) {
      const s = document.createElementNS(NS, "circle");
      s.setAttribute("r", "1.6");
      s.setAttribute("fill", color);
      s.dataset.dx = String(dx);
      s.dataset.dy = String(dy);
      specks.push(s);
      g.append(s);
    }
  }
  fx.append(g);
  const ease = "cubic-bezier(.2,.9,.3,1)";
  const dur = strong ? 520 : 380;
  ring.animate(
    [
      { transform: "scale(0.25)", opacity: 0.9 },
      { transform: "scale(1)", opacity: 0 },
    ],
    { duration: dur, easing: ease, fill: "forwards" },
  );
  dot.animate(
    [
      { transform: "scale(0.4)", opacity: 1 },
      { transform: "scale(1.25)", opacity: 0.9, offset: 0.35 },
      { transform: "scale(1)", opacity: 0 },
    ],
    { duration: dur, easing: ease, fill: "forwards" },
  );
  for (const s of specks) {
    const dx = Number(s.dataset.dx) * 18;
    const dy = Number(s.dataset.dy) * 18;
    s.animate(
      [
        { transform: "translate(0px,0px)", opacity: 0.9 },
        { transform: `translate(${dx}px,${dy}px)`, opacity: 0 },
      ],
      { duration: dur, easing: ease, fill: "forwards" },
    );
  }
  for (const el of [ring, dot, ...specks]) {
    el.style.transformBox = "fill-box";
    el.style.transformOrigin = "center";
  }
  window.setTimeout(() => g.remove(), dur + 40);
}

/** Pulse at where an edge's `which` end actually lands (after a bind). */
export function pulseEdgeEnd(edgeId: string, which: "source" | "target", strong = true): void {
  const ds = useDiagramStore.getState();
  const e = ds.edges[edgeId];
  if (!e) return;
  const att = which === "source" ? e.source : e.target;
  if (att.kind === "free") return;
  const g = edgePath(e, ds.nodes);
  if (!g) return;
  snapPulse(which === "source" ? { x: g.sx, y: g.sy } : { x: g.tx, y: g.ty }, { strong });
}

// Local creations bloom in. Registered once, at module load (DiagramLayer
// imports this module, so it is live whenever a board can be edited).
let wired = false;
export function wireTactile(): void {
  if (wired) return;
  wired = true;
  onNodesBorn(inkIn);
}
wireTactile();
