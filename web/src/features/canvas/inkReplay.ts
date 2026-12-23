/**
 * features/canvas/inkReplay — "Ink replay": the active page draws itself.
 *
 *   playInkReplay({ speed? }) → boolean   start (restarts if already playing)
 *   stopInkReplay()                       skip to the finished board
 *   useInkReplay                          zustand store: { playing }
 *   inkReplayProgress()                   0..1 (HUD progress, polled per frame)
 *
 * Outlines stroke on in flow order, fills wash in, arrows travel source →
 * target (their heads land with the line), then the labels bleed in — the
 * timeline is the pure editor-core `inkTimeline`; this module only maps it
 * onto the rendered SVG with Web Animations.
 *
 * VIEW-ONLY by construction: every effect is a WAAPI animation (fill:
 * "backwards", so it hides an element only until its turn and leaves no
 * trace when cancelled) or a temporary <mask> referenced via an attribute
 * React never renders. Nothing reaches the diagram store, history, autosave
 * or the collab room; exports clone attributes, never running animations,
 * and `#ink-fx` is data-editor-only.
 *
 * Skips: Esc, any press on the canvas (swallowed so it doesn't also select),
 * or Shift+R again. Stops itself on page/board switch, entering/leaving
 * Present, or leaving diagram mode. prefers-reduced-motion → a short
 * sequential fade with no travelling strokes or pen tip.
 */
import { create } from "zustand";
import { freedrawPath, inkTimeline } from "../../editor-core/diagram";
import { useDiagramStore } from "../../state/diagramStore";
import { useEditorStore } from "../../state/editorStore";
import { usePagesStore } from "../../state/pagesStore";
import { useAppStore } from "../../state/appStore";
import { reducedMotion } from "../diagram/tactile";

export interface InkReplayOptions {
  /** 1 = default pace, 2 = twice as fast (clamped 0.25..4). */
  speed?: number;
}

export const useInkReplay = create<{ playing: boolean }>(() => ({ playing: false }));

const NS = "http://www.w3.org/2000/svg";
const STROKE_EASE = "cubic-bezier(.45,.05,.3,1)";
const WASH_EASE = "cubic-bezier(.2,.7,.3,1)";
const SHAPES = "path, rect, ellipse, circle, polygon, polyline, line";

/** A stroke being drawn: the pen tip follows it while its animation runs. */
interface Track {
  el: SVGGeometryElement;
  len: number;
  anim: Animation;
}

interface Run {
  anims: Animation[];
  tracks: Track[];
  undo: (() => void)[];
  start: number;
  total: number;
  raf: number;
  timer: number;
  nib: HTMLDivElement | null;
}

let run: Run | null = null;

export function isInkReplayPlaying(): boolean {
  return run !== null;
}

/** 0..1 through the current replay (0 when idle). */
export function inkReplayProgress(): number {
  if (!run) return 0;
  return Math.min(1, (performance.now() - run.start) / Math.max(1, run.total));
}

// ---------------------------------------------------------------------------

function visible(color: string, opacity: string): boolean {
  if (!color || color === "none" || color === "transparent") return false;
  if (/rgba\([^)]*,\s*0\)$/.test(color)) return false;
  return parseFloat(opacity || "1") > 0;
}

function excluded(el: Element, root: Element): boolean {
  for (let p: Element | null = el; p && p !== root; p = p.parentElement) {
    if (p.hasAttribute("data-editor-only")) return true;
    const t = p.tagName.toLowerCase();
    if (t === "text" || t === "defs" || t === "mask" || t === "clippath" || t === "marker" ||
        t === "pattern" || t === "filter" || t === "lineargradient" || t === "radialgradient") return true;
  }
  return false;
}

function safeLength(el: SVGGeometryElement): number {
  try {
    const l = el.getTotalLength();
    return Number.isFinite(l) && l > 0 ? l : 0;
  } catch {
    return 0;
  }
}

let maskSeq = 0;

/** Reveal `target` along a stroked path (`d`, in target's user space): a
 * temporary <mask> holding a thick white copy of the path whose dash offset
 * travels from start to end. Used for arrows (so the arrowhead lands with the
 * line, dashed/animated styles included) and pen strokes (handwriting). */
function maskReveal(
  r: Run, defs: SVGDefsElement, target: SVGGraphicsElement, d: string, width: number,
  box: DOMRect, at: number, dur: number,
): Track | null {
  const id = `ink-mask-${++maskSeq}`;
  const mask = document.createElementNS(NS, "mask");
  mask.setAttribute("id", id);
  mask.setAttribute("maskUnits", "userSpaceOnUse");
  const pad = width + 40;
  mask.setAttribute("x", String(box.x - pad));
  mask.setAttribute("y", String(box.y - pad));
  mask.setAttribute("width", String(box.width + pad * 2));
  mask.setAttribute("height", String(box.height + pad * 2));
  const path = document.createElementNS(NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "#fff");
  path.setAttribute("stroke-width", String(width));
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  mask.append(path);
  defs.append(mask);
  const len = safeLength(path);
  if (!len) {
    mask.remove();
    return null;
  }
  const L = len + width; // round caps poke out — hide them too
  const prev = target.getAttribute("mask");
  target.setAttribute("mask", `url(#${id})`);
  const anim = path.animate(
    [
      { strokeDasharray: `${L} ${L}`, strokeDashoffset: L },
      { strokeDasharray: `${L} ${L}`, strokeDashoffset: 0 },
    ],
    { delay: at, duration: dur, easing: STROKE_EASE, fill: "both" },
  );
  r.anims.push(anim);
  const release = () => {
    if (target.getAttribute("mask") === `url(#${id})`) {
      if (prev) target.setAttribute("mask", prev);
      else target.removeAttribute("mask");
    }
    mask.remove();
  };
  // Unmask the moment the reveal completes — a re-route mid-replay must
  // never stay clipped by the old geometry.
  anim.finished.then(release, release);
  r.undo.push(release);
  return { el: path, len, anim };
}

/** Hide-until-its-turn helper (fill: backwards = first keyframe during delay). */
function animate(r: Run, el: Element, frames: Keyframe[], at: number, dur: number, easing: string): Animation {
  const a = el.animate(frames, { delay: at, duration: dur, easing, fill: "backwards" });
  r.anims.push(a);
  return a;
}

function labelIn(r: Run, el: Element, at: number, dur: number) {
  animate(
    r, el,
    [
      { opacity: 0, filter: "blur(3px)", transform: "translateY(3px)" },
      { opacity: 1, filter: "blur(0px)", transform: "translateY(0px)" },
    ],
    at, dur, WASH_EASE,
  );
}

// ---------------------------------------------------------------------------

function nibElement(): HTMLDivElement {
  // A hand-drawn fountain-pen nib (inline doodle SVG, never an emoji). The
  // tip sits at the element's top-left corner, the pen leans up-right.
  const div = document.createElement("div");
  div.className = "ink-nib";
  div.setAttribute("aria-hidden", "true");
  div.innerHTML =
    '<svg viewBox="0 0 40 40" width="34" height="34">' +
    '<path class="ink-nib-body" d="M3.2 36.6 L8.6 21.4 C 13.8 15.4 20.6 9.4 27.4 4.6 L35.2 12.4 C 30.4 19.2 24.4 26 18.4 31.2 Z"/>' +
    '<path class="ink-nib-slit" d="M3.6 36.2 L 15.6 24.4"/>' +
    '<circle class="ink-nib-hole" cx="17.2" cy="22.8" r="2.1"/>' +
    '<path class="ink-nib-band" d="M24.6 7.2 L 32.6 15.2"/>' +
    "</svg>" +
    '<span class="ink-nib-drop"></span>';
  return div;
}

function frame() {
  const r = run;
  if (!r) return;
  const host = useEditorStore.getState().refs?.host;
  if (r.nib && host) {
    // The pen tip rides the most recently started stroke that is still drawing.
    let best: Track | null = null;
    let bestStart = -Infinity;
    for (const t of r.tracks) {
      const ct = t.anim.effect?.getComputedTiming();
      if (!ct || ct.progress == null || ct.activeDuration == null) continue;
      const local = ct.localTime == null ? null : Number(ct.localTime);
      const delay = Number(ct.delay ?? 0);
      if (local == null || local < delay || local > delay + Number(ct.activeDuration)) continue;
      if (delay > bestStart) {
        bestStart = delay;
        best = t;
      }
    }
    if (best) {
      const p = best.anim.effect!.getComputedTiming().progress ?? 0;
      const ctm = best.el.getScreenCTM();
      if (ctm) {
        const pt = best.el.getPointAtLength(best.len * p).matrixTransform(ctm);
        const hr = host.getBoundingClientRect();
        r.nib.style.transform = `translate3d(${(pt.x - hr.left).toFixed(1)}px, ${(pt.y - hr.top).toFixed(1)}px, 0)`;
        r.nib.classList.add("on");
      }
    } else {
      r.nib.classList.remove("on");
    }
  }
  r.raf = requestAnimationFrame(frame);
}

// ---------------------------------------------------------------------------

function onKey(e: KeyboardEvent) {
  if (!run) return;
  if (e.key === "Escape" || (e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.code === "KeyR")) {
    e.preventDefault();
    e.stopPropagation(); // the canvas' own Esc (clear selection / disarm) stays put
    stopInkReplay();
  }
}

function onPress(e: PointerEvent) {
  if (!run) return;
  const host = useEditorStore.getState().refs?.host;
  const t = e.target as Element | null;
  if (t?.closest?.(".ink-replay-hud")) return; // the HUD's own buttons
  if (host && t && host.contains(t)) {
    // A click on the board only skips — it must not also select / marquee.
    e.preventDefault();
    e.stopPropagation();
  }
  stopInkReplay();
}

let unsubs: (() => void)[] = [];

/** Start replaying the active page. Returns false when there is nothing to draw. */
export function playInkReplay(opts: InkReplayOptions = {}): boolean {
  stopInkReplay();
  const refs = useEditorStore.getState().refs;
  const host = refs?.host;
  const layer = host?.querySelector("#diagram-layer") as SVGGElement | null;
  const fx = host?.querySelector("#ink-fx") as SVGGElement | null;
  const ds = useDiagramStore.getState();
  if (!host || !layer || !fx || (!Object.keys(ds.nodes).length && !Object.keys(ds.edges).length)) {
    useEditorStore.getState().setStatus("Nothing to replay on this page yet.");
    return false;
  }

  const reduced = reducedMotion();
  const tl = inkTimeline(ds.nodes, ds.edges, { speed: opts.speed, reduced });
  const defs = document.createElementNS(NS, "defs");
  fx.append(defs);
  const r: Run = {
    anims: [], tracks: [], undo: [() => defs.remove()],
    start: performance.now(), total: tl.total, raf: 0, timer: 0, nib: null,
  };
  run = r;

  const q = (attr: string, id: string) => layer.querySelector(`[${attr}="${CSS.escape(id)}"]`);

  for (const slot of tl.nodes) {
    const g = q("data-diagram-node", slot.id);
    const node = ds.nodes[slot.id];
    if (!g || !node) continue;
    const body = [...g.children].find((c) => c.tagName === "g" && !c.hasAttribute("data-editor-only"));
    if (!body) continue;
    const texts = [...body.querySelectorAll("text")];

    if (reduced) {
      // fade to the node's OWN opacity (a 50% shape must not flash to 100%)
      const to = getComputedStyle(body).opacity || "1";
      animate(r, body, [{ opacity: 0 }, { opacity: to }], slot.outlineAt, slot.outlineDur, "ease-out");
      continue;
    }

    if (node.kind === "freedraw") {
      // Handwriting: reveal the ink along its own centreline.
      const d = freedrawPath(node.points, node.x, node.y, node.w, node.h);
      const shape = body.querySelector("g") as SVGGraphicsElement | null;
      if (d && shape) {
        const w = (node.pen?.type === "highlighter" ? node.strokeWidth * 3 : node.strokeWidth) * 2.4 + 10;
        const box = new DOMRect(node.x, node.y, node.w, node.h);
        const tr = maskReveal(r, defs, shape, d, w, box, slot.outlineAt, slot.outlineDur * 1.3);
        if (tr) r.tracks.push(tr);
      }
      continue;
    }

    for (const el of body.querySelectorAll<SVGGraphicsElement>(SHAPES)) {
      if (excluded(el, body)) continue;
      const cs = getComputedStyle(el);
      const stroke = visible(cs.stroke, cs.strokeOpacity) && parseFloat(cs.strokeWidth) > 0;
      const fill = visible(cs.fill, cs.fillOpacity);
      if (!stroke && !fill) continue;
      if (stroke) {
        const len = cs.strokeDasharray === "none" && el instanceof SVGGeometryElement ? safeLength(el) : 0;
        if (len) {
          const L = len + 2;
          const anim = animate(
            r, el,
            [
              { strokeDasharray: `${L} ${L}`, strokeDashoffset: L },
              { strokeDasharray: `${L} ${L}`, strokeDashoffset: 0 },
            ],
            slot.outlineAt, slot.outlineDur, STROKE_EASE,
          );
          r.tracks.push({ el: el as SVGGeometryElement, len, anim });
        } else {
          // dashed outline: let it fade on rather than fight its own dashes
          animate(r, el, [{ strokeOpacity: 0 }, { strokeOpacity: cs.strokeOpacity || "1" }],
            slot.outlineAt, slot.outlineDur, "ease-out");
        }
      }
      if (fill) {
        // the wash: fill soaks in as the outline closes
        animate(r, el, [{ fillOpacity: 0 }, { fillOpacity: cs.fillOpacity || "1" }],
          stroke ? slot.fillAt : slot.outlineAt, slot.fillDur, WASH_EASE);
      }
    }
    for (const img of body.querySelectorAll("image")) {
      animate(r, img, [{ opacity: 0 }, { opacity: 1 }], slot.fillAt, slot.fillDur, WASH_EASE);
    }
    for (const t of texts) labelIn(r, t, slot.labelAt, slot.labelDur);
  }

  for (const slot of tl.edges) {
    const g = q("data-diagram-edge", slot.id) as SVGGElement | null;
    const edge = ds.edges[slot.id];
    if (!g || !edge) continue;
    const chips = [...g.children].filter((c) => c.tagName === "g" && c.querySelector(":scope > text"));
    if (reduced) {
      const to = getComputedStyle(g).opacity || "1";
      animate(r, g, [{ opacity: 0 }, { opacity: to }], slot.at, slot.dur, "ease-out");
      continue;
    }
    const vis = g.querySelector(`path[id="edge-vis-${CSS.escape(slot.id)}"]`) as SVGPathElement | null;
    const d = vis?.getAttribute("d");
    if (vis && d) {
      const w = Math.max(26, (edge.strokeWidth || 2) * 4 + 18);
      const tr = maskReveal(r, defs, g, d, w, vis.getBBox(), slot.at, slot.dur);
      if (tr) r.tracks.push(tr);
    }
    for (const c of chips) labelIn(r, c, slot.labelAt, slot.labelDur);
  }

  // Hide the editor chrome (selection, badges) while the page draws itself.
  host.setAttribute("data-ink-replay", reduced ? "reduced" : "on");
  r.undo.push(() => host.removeAttribute("data-ink-replay"));

  if (!reduced) {
    r.nib = nibElement();
    host.append(r.nib);
    const nib = r.nib;
    r.undo.push(() => nib.remove());
    r.raf = requestAnimationFrame(frame);
  }

  r.timer = window.setTimeout(() => stopInkReplay(), tl.total + 120);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", onPress, true);

  // Anything that swaps what's on the canvas ends the show.
  const page0 = usePagesStore.getState().activeId;
  const doc0 = useEditorStore.getState().docId;
  const pres0 = useAppStore.getState().presenting;
  unsubs = [
    usePagesStore.subscribe((s) => { if (s.activeId !== page0) stopInkReplay(); }),
    useEditorStore.subscribe((s) => { if (s.docId !== doc0) stopInkReplay(); }),
    useAppStore.subscribe((s) => { if (s.presenting !== pres0) stopInkReplay(); }),
    useDiagramStore.subscribe((s) => { if (!s.diagramMode) stopInkReplay(); }),
  ];
  useInkReplay.setState({ playing: true });
  return true;
}

/** Skip to the end: everything appears exactly as it is on the board. */
export function stopInkReplay(): void {
  const r = run;
  if (!r) return;
  run = null;
  cancelAnimationFrame(r.raf);
  window.clearTimeout(r.timer);
  window.removeEventListener("keydown", onKey, true);
  window.removeEventListener("pointerdown", onPress, true);
  for (const u of unsubs) u();
  unsubs = [];
  for (const a of r.anims) {
    try { a.cancel(); } catch { /* element gone */ }
  }
  for (const u of r.undo) {
    try { u(); } catch { /* best-effort */ }
  }
  useInkReplay.setState({ playing: false });
}
