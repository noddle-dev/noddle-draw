/**
 * features/editor/Minimap — the page at a glance, bottom-right above the AI
 * chat launcher (the left edge is the style panel's; it steps aside while the
 * Properties/AI panel or the Library is open on the right): every shape in its own colours, connectors as hairlines and the
 * viewport as a hand-drawn violet frame. Click to glide there, drag to pan
 * (grab the frame to keep its offset), arrows/±/Enter from the keyboard.
 *
 * Cheap on big boards: shapes are painted ONCE into an offscreen bitmap
 * (rebuilt only when nodes/edges change, rAF-coalesced and throttled past
 * ~1500 objects); a camera move only blits that bitmap and redraws the frame.
 * Mounted by SimpleChrome, so it is never in Present, Zen or embeds; CSS hides
 * it on small screens. Collapses to a single button (persisted per browser).
 */
import { useEffect, useRef } from "react";
import type { DiagramEdge, DiagramNode } from "../../editor-core/diagram";
import { useAppStore } from "../../state/appStore";
import { useDiagramStore } from "../../state/diagramStore";
import { useEditorStore } from "../../state/editorStore";
import { ZOOM_BUTTON_STEP } from "../../editor-core";
import { cameraCentredOn, cameraForBox, glideCamera, cancelGlide } from "./cameraGlide";

const W = 208;
const H = 136;
const PAD = 10; // px inside the map
const CACHE_MAX = 900; // offscreen bitmap long side (device px)
const ACCENT = "#6965db";
const INK = "#2d3142";

interface Box { x: number; y: number; w: number; h: number }

const visible = (c?: string) => !!c && c !== "none" && c !== "transparent";

/** Content bbox of the diagram (nodes + free edge ends + waypoints). */
function contentBox(nodes: DiagramNode[], edges: DiagramEdge[]): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const take = (x: number, y: number) => {
    if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
  };
  for (const n of nodes) { take(n.x, n.y); take(n.x + n.w, n.y + n.h); }
  for (const e of edges) {
    if (e.source.kind === "free") take(e.source.point.x, e.source.point.y);
    if (e.target.kind === "free") take(e.target.point.x, e.target.point.y);
    e.waypoints?.forEach((p) => take(p.x, p.y));
  }
  return x0 === Infinity ? null : { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

function endPoint(a: DiagramEdge["source"], nodes: Record<string, DiagramNode>) {
  if (a.kind === "free") return a.point;
  const n = nodes[a.nodeId];
  if (!n) return null;
  if (a.kind === "port") return { x: n.x + a.rel.x * n.w, y: n.y + a.rel.y * n.h };
  return { x: n.x + n.w / 2, y: n.y + n.h / 2 };
}

/** Paint the whole diagram into `cv`, mapping `box` onto it. */
function paintCache(cv: HTMLCanvasElement, box: Box, nodeMap: Record<string, DiagramNode>, edges: DiagramEdge[]) {
  const s = Math.min(CACHE_MAX / box.w, CACHE_MAX / box.h, 1.5);
  cv.width = Math.max(1, Math.ceil(box.w * s));
  cv.height = Math.max(1, Math.ceil(box.h * s));
  const g = cv.getContext("2d");
  if (!g) return;
  g.setTransform(s, 0, 0, s, -box.x * s, -box.y * s);
  // Thinnest line, in content units: one bitmap pixel, or a map pixel when the
  // bitmap is shrunk onto the map (else outlines of white shapes drop out).
  const px = Math.max(1 / s, 0.8 / Math.min(W / box.w, H / box.h));
  const nodes = Object.values(nodeMap).sort((a, b) => (a.z ?? 0) - (b.z ?? 0));
  g.lineCap = "round";
  g.lineJoin = "round";
  // connectors under the shapes, as hairlines
  g.globalAlpha = 0.55;
  for (const e of edges) {
    const a = endPoint(e.source, nodeMap), b = endPoint(e.target, nodeMap);
    if (!a || !b) continue;
    g.strokeStyle = visible(e.stroke) ? e.stroke : INK;
    g.lineWidth = Math.max(px * 1.2, (e.strokeWidth ?? 1.5) * 0.8);
    g.beginPath();
    g.moveTo(a.x, a.y);
    e.waypoints?.forEach((p) => g.lineTo(p.x, p.y));
    g.lineTo(b.x, b.y);
    g.stroke();
  }
  for (const n of nodes) {
    const fill = visible(n.fill) ? n.fill : null;
    const bare = !fill && !visible(n.stroke);
    const stroke = visible(n.stroke) ? n.stroke : fill ? null : INK;
    g.globalAlpha = Math.max(0.25, Math.min(1, n.opacity ?? 1));
    g.lineWidth = Math.max(px * 1.4, Math.min(n.strokeWidth ?? 1.5, 6));
    if (n.kind === "freedraw" && n.points && n.points.length >= 4) {
      g.strokeStyle = stroke ?? INK;
      g.lineWidth = Math.max(px * 1.4, n.strokeWidth ?? 2);
      g.beginPath();
      for (let i = 0; i + 1 < n.points.length; i += 2) {
        const x = n.x + n.points[i] * n.w, y = n.y + n.points[i + 1] * n.h;
        if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
      }
      g.stroke();
      continue;
    }
    if (bare && n.text) {
      // a label: two ink bars, not an empty outline
      g.fillStyle = visible(n.textColor) ? n.textColor! : INK;
      g.globalAlpha = 0.45;
      const bh = Math.min(n.h * 0.22, 14);
      g.fillRect(n.x, n.y + n.h * 0.3, n.w * 0.9, bh);
      g.fillRect(n.x, n.y + n.h * 0.62, n.w * 0.6, bh);
      continue;
    }
    g.save();
    if (n.rotation) {
      const cx = n.x + n.w / 2, cy = n.y + n.h / 2;
      g.translate(cx, cy);
      g.rotate((n.rotation * Math.PI) / 180);
      g.translate(-cx, -cy);
    }
    g.beginPath();
    if (/ellipse|circle/.test(n.kind)) {
      g.ellipse(n.x + n.w / 2, n.y + n.h / 2, n.w / 2, n.h / 2, 0, 0, Math.PI * 2);
    } else if (n.kind === "diamond") {
      g.moveTo(n.x + n.w / 2, n.y); g.lineTo(n.x + n.w, n.y + n.h / 2);
      g.lineTo(n.x + n.w / 2, n.y + n.h); g.lineTo(n.x, n.y + n.h / 2); g.closePath();
    } else {
      const r = Math.min(n.cornerRadius ?? 4, n.w / 2, n.h / 2);
      if (g.roundRect) g.roundRect(n.x, n.y, n.w, n.h, r); else g.rect(n.x, n.y, n.w, n.h);
    }
    if (fill) { g.fillStyle = fill; g.fill(); }
    if (stroke) { g.strokeStyle = stroke; g.stroke(); }
    g.restore();
  }
  g.globalAlpha = 1;
}

export function Minimap() {
  const pref = useAppStore((s) => s.minimapOpen);
  const setOpen = useAppStore((s) => s.setMinimapOpen);
  const rightBusy = useAppStore((s) => s.simplePanelOpen || s.libraryOpen);
  const open = pref && !rightBusy;
  const cvRef = useRef<HTMLCanvasElement>(null);
  // Mapping of the last frame (content → map px), for pointer hit-testing.
  const map = useRef({ s: 1, ox: 0, oy: 0, view: { x: 0, y: 0, w: 1, h: 1 } as Box });

  useEffect(() => {
    if (!open) return;
    const cv = cvRef.current;
    if (!cv) return;
    const cache = document.createElement("canvas");
    let cacheBox: Box | null = null;
    let dirty = true;
    let raf = 0;
    let lastBuild = 0;
    let buildTimer = 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    cv.width = W * dpr;
    cv.height = H * dpr;

    const rebuild = () => {
      const ds = useDiagramStore.getState();
      const nodes = Object.values(ds.nodes), edges = Object.values(ds.edges);
      cacheBox = contentBox(nodes, edges);
      if (cacheBox) paintCache(cache, cacheBox, ds.nodes, edges);
      lastBuild = performance.now();
    };

    // Host size, cached: reading it per frame forced a full layout of the
    // (possibly huge) SVG right after every camera change.
    const hr = { width: 0, height: 0 };
    let observed: HTMLElement | null = null;
    const ro = new ResizeObserver(([entry]) => {
      hr.width = entry.contentRect.width;
      hr.height = entry.contentRect.height;
      schedule();
    });
    const watchHost = (host: HTMLElement | null | undefined) => {
      if (!host || host === observed) return;
      if (observed) ro.unobserve(observed);
      observed = host;
      const r = host.getBoundingClientRect();
      hr.width = r.width;
      hr.height = r.height;
      ro.observe(host);
    };

    const draw = () => {
      raf = 0;
      if (dirty) { dirty = false; rebuild(); }
      const ed = useEditorStore.getState();
      const host = ed.refs?.host;
      const g = cv.getContext("2d");
      if (!g || !host) return;
      watchHost(host);
      const { x, y, z } = ed.cam;
      const view: Box = { x: -x / z, y: -y / z, w: hr.width / z, h: hr.height / z };
      // World = content ∪ viewport, fitted (aspect kept) into the map.
      const b = cacheBox ?? view;
      const wx0 = Math.min(b.x, view.x), wy0 = Math.min(b.y, view.y);
      const wx1 = Math.max(b.x + b.w, view.x + view.w), wy1 = Math.max(b.y + b.h, view.y + view.h);
      const s = Math.min((W - PAD * 2) / Math.max(1, wx1 - wx0), (H - PAD * 2) / Math.max(1, wy1 - wy0));
      const ox = (W - (wx1 - wx0) * s) / 2 - wx0 * s;
      const oy = (H - (wy1 - wy0) * s) / 2 - wy0 * s;
      map.current = { s, ox, oy, view };
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      if (cacheBox && cache.width > 1) {
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = "high";
        g.drawImage(cache, ox + cacheBox.x * s, oy + cacheBox.y * s, cacheBox.w * s, cacheBox.h * s);
      }
      // the viewport — a soft wash + a double, slightly-off pencil frame
      const vx = ox + view.x * s, vy = oy + view.y * s, vw = view.w * s, vh = view.h * s;
      g.fillStyle = "rgba(105, 101, 219, 0.08)";
      g.fillRect(vx, vy, vw, vh);
      g.strokeStyle = ACCENT;
      g.lineWidth = 1.5;
      g.lineJoin = "round";
      g.strokeRect(vx, vy, vw, vh);
      g.globalAlpha = 0.35;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(vx - 1.2, vy + 0.8); g.lineTo(vx + vw + 0.6, vy - 0.6);
      g.lineTo(vx + vw + 1, vy + vh + 1.1); g.lineTo(vx + 0.7, vy + vh - 0.5); g.closePath();
      g.stroke();
      g.globalAlpha = 1;
    };
    const schedule = () => { if (!raf) raf = requestAnimationFrame(draw); };
    const markDirty = () => {
      // Huge boards: at most ~7 rebuilds/s while dragging; the frame still tracks.
      const n = Object.keys(useDiagramStore.getState().nodes).length;
      const wait = n > 1500 ? 150 - (performance.now() - lastBuild) : 0;
      if (wait > 0) {
        if (!buildTimer) buildTimer = window.setTimeout(() => { buildTimer = 0; dirty = true; schedule(); }, wait);
        return;
      }
      dirty = true;
      schedule();
    };
    const unDia = useDiagramStore.subscribe((s, p) => { if (s.nodes !== p.nodes || s.edges !== p.edges) markDirty(); });
    const unEd = useEditorStore.subscribe((s, p) => { if (s.cam !== p.cam || s.refs !== p.refs) schedule(); });
    schedule();
    return () => {
      unDia(); unEd();
      ro.disconnect();
      cancelAnimationFrame(raf);
      clearTimeout(buildTimer);
    };
  }, [open]);

  /** Map px (relative to the canvas) → content point. */
  const toContent = (mx: number, my: number) => {
    const { s, ox, oy } = map.current;
    return { x: (mx - ox) / s, y: (my - oy) / s };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const cv = e.currentTarget;
    const r = cv.getBoundingClientRect();
    const p = toContent(e.clientX - r.left, e.clientY - r.top);
    const v = map.current.view;
    const inside = p.x >= v.x && p.x <= v.x + v.w && p.y >= v.y && p.y <= v.y + v.h;
    // A click glides the view's centre there; a drag that starts on the frame
    // keeps the grab offset, elsewhere the centre follows the pointer.
    const grab = inside ? { dx: p.x - (v.x + v.w / 2), dy: p.y - (v.y + v.h / 2) } : { dx: 0, dy: 0 };
    let moved = false;
    cv.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const q = toContent(ev.clientX - r.left, ev.clientY - r.top);
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 3) return;
      if (!moved) cancelGlide();
      moved = true;
      const cam = cameraCentredOn({ x: q.x - grab.dx, y: q.y - grab.dy });
      if (cam) useEditorStore.getState().setCam(cam);
    };
    const up = () => {
      cv.removeEventListener("pointermove", move);
      cv.removeEventListener("pointerup", up);
      cv.removeEventListener("pointercancel", up);
      if (!moved) {
        const cam = cameraCentredOn(p);
        if (cam) void glideCamera(cam, { duration: 380 });
      }
    };
    cv.addEventListener("pointermove", move);
    cv.addEventListener("pointerup", up);
    cv.addEventListener("pointercancel", up);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const ed = useEditorStore.getState();
    const host = ed.refs?.host;
    if (!host) return;
    const r = host.getBoundingClientRect();
    const step = (e.shiftKey ? 0.6 : 0.2);
    const pan = (fx: number, fy: number) => {
      const { x, y, z } = ed.cam;
      void glideCamera({ z, x: x - fx * r.width * step, y: y - fy * r.height * step }, { duration: 220 });
    };
    let handled = true;
    if (e.key === "ArrowLeft") pan(-1, 0);
    else if (e.key === "ArrowRight") pan(1, 0);
    else if (e.key === "ArrowUp") pan(0, -1);
    else if (e.key === "ArrowDown") pan(0, 1);
    else if (e.key === "+" || e.key === "=") ed.zoomBy(ZOOM_BUTTON_STEP);
    else if (e.key === "-" || e.key === "_") ed.zoomBy(1 / ZOOM_BUTTON_STEP);
    else if (e.key === "Enter" || e.key === " " || e.key === "0") {
      const ds = useDiagramStore.getState();
      const b = contentBox(Object.values(ds.nodes), Object.values(ds.edges));
      const cam = b ? cameraForBox({ x: b.x, y: b.y, width: b.w, height: b.h }, { pad: 64, maxZ: 1 }) : null;
      if (cam) void glideCamera(cam); else ed.fitToView();
    } else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };

  const MapGlyph = (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 6.4 L9 4.6 L15 6.6 L20 4.8 V17.6 L15 19.4 L9 17.4 L4 19.2 Z M9 4.8 V17.2 M15 6.8 V19.2" />
    </svg>
  );

  if (rightBusy) return null;
  if (!open) {
    return (
      <button type="button" className="simple-island simple-sq minimap-launch" title="Show minimap (⌥M)"
        aria-label="Show minimap" aria-expanded={false} onClick={() => setOpen(true)}>
        {MapGlyph}
      </button>
    );
  }
  return (
    <section className="simple-island minimap" aria-label="Minimap">
      <canvas
        ref={cvRef}
        className="minimap-canvas"
        style={{ width: W, height: H }}
        tabIndex={0}
        aria-roledescription="minimap"
        aria-label="Minimap. Click or drag to move the view; arrow keys pan, plus and minus zoom, Enter fits the board."
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
      />
      <button type="button" className="minimap-hide" title="Hide minimap (⌥M)" aria-label="Hide minimap"
        aria-expanded={true} onClick={() => setOpen(false)}>
        <svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m5 8 5 5 5-5" /></svg>
      </button>
    </section>
  );
}
