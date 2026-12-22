/**
 * Presentation controls: navigation, content/page framing and transient pointer.
 *
 * Cinematic (2026-12): every slide change is a little camera move — the old
 * slide drifts out in the travel direction, the page switches while it is
 * invisible, then the new slide eases in from a slight dolly while the camera
 * glides onto its frame; a handwritten lower-third names the slide. Entering
 * glides from the editor view onto slide 1, leaving glides back to where you
 * were. Fit/Focus/zoom glide too. prefers-reduced-motion ⇒ instant cuts.
 */
import { useEffect, useRef, useState } from "react";
import { ZOOM_KEY_STEP, type Camera } from "../../editor-core";
import { useAppStore } from "../../state/appStore";
import { useEditorStore } from "../../state/editorStore";
import { useDiagramStore } from "../../state/diagramStore";
import { ensurePages, usePagesStore } from "../../state/pagesStore";
import { cameraForBox, cancelGlide, glideCamera, prefersReducedMotion } from "./cameraGlide";

type Framing = "page" | "content";

const twoFrames = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

/** The camera that keeps the slide above the control bar (fullscreen/resize-safe). */
function slideCamera(mode: Framing): Camera | null {
  const ed = useEditorStore.getState();
  if (!ed.refs) return null;
  const { host, content } = ed.refs;
  const view = host.getBoundingClientRect();
  const hud = document.querySelector(".present-hud:not([hidden]), .present-restore")?.getBoundingClientRect();
  const bottom = hud ? Math.max(0, view.bottom - hud.top) + 20 : 24;
  let box = { x: ed.artboard.ox ?? 0, y: ed.artboard.oy ?? 0, width: ed.artboard.w, height: ed.artboard.h };
  if (mode === "content") {
    const layers = [content, host.querySelector<SVGGElement>("#diagram-layer")];
    const boxes = layers.flatMap((layer) => {
      if (!layer) return [];
      const b = layer.getBBox();
      return b.width > 0 && b.height > 0 ? [b] : [];
    });
    if (boxes.length) {
      const x = Math.min(...boxes.map((b) => b.x)), y = Math.min(...boxes.map((b) => b.y));
      box = { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
        height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
    }
  }
  // ≈ the pre-cinematic margins (32px a side, the HUD band kept clear)
  return cameraForBox(box, { pad: 32, minZ: 0.02, maxZ: mode === "page" ? 1 : 4, inset: { bottom: bottom } });
}

/** Frame the slide — gliding unless `instant` (or reduced motion). */
function frameSlide(mode: Framing, opts?: { instant?: boolean; duration?: number }) {
  const cam = slideCamera(mode);
  if (!cam) return;
  if (opts?.instant) { cancelGlide(); useEditorStore.getState().setCam(cam); }
  else void glideCamera(cam, { duration: opts?.duration ?? 460 });
}

function ToolIcon({ kind }: { kind: "hand" | "laser" | "fit" | "focus" }) {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {kind === "hand" ? <path d="M8 12 V5 a1.5 1.5 0 0 1 3 0 v6 -7 a1.5 1.5 0 0 1 3 0 v7 -5 a1.5 1.5 0 0 1 3 0 v7 -3 a1.5 1.5 0 0 1 3 0 v5 c0 5-3 7-6 7 h-2 c-2 0-3-1-4-3 l-4-5 a1.5 1.5 0 0 1 2-2 l2 2" />
      : kind === "laser" ? <><path d="m4 20 9-9 3 3-9 9 Z M15 5 V2 M20 9 h3 M19 5 l2-2" /><circle cx="16" cy="8" r="2" /></>
      : kind === "fit" ? <><path d="M8 3 H3 v5 M16 3 h5 v5 M21 16 v5 h-5 M8 21 H3 v-5" /><rect x="7" y="7" width="10" height="10" rx="1" /></>
      : <><circle cx="11" cy="11" r="7" /><path d="m16 16 5 5 M8 11 h6 M11 8 v6" /></>}
  </svg>;
}

export function PresentHud() {
  const pages = usePagesStore((s) => s.pages);
  const activeId = usePagesStore((s) => s.activeId);
  const tool = useEditorStore((s) => s.tool);
  const zoom = useEditorStore((s) => s.cam.z);
  const [controlsHidden, setControlsHidden] = useState(false);
  const restoreRef = useRef<HTMLButtonElement>(null);
  const hideRef = useRef<HTMLButtonElement>(null);
  const [framing, setFraming] = useState<Framing | null>("page");
  const framingRef = useRef<Framing | null>("page");
  const toggleControls = () => {
    setControlsHidden((hidden) => !hidden);
    requestAnimationFrame(() => {
      (restoreRef.current ?? hideRef.current)?.focus();
      // the HUD band came or went — re-frame into the space it left
      if (framingRef.current) frameSlide(framingRef.current, { duration: 320 });
    });
  };
  const fit = (mode: Framing) => {
    framingRef.current = mode;
    setFraming(mode);
    frameSlide(mode);
  };
  const slides = pages.filter((p) => !p.hidden);
  const index = slides.findIndex((p) => p.id === activeId);
  const exit = () => useAppStore.getState().setPresenting(false);

  // ---- cinematic slide transitions ----
  // token: a newer transition supersedes a running one (rapid →→→ skips ahead);
  // internal: the activeId change came from us, so the plain re-frame effect stays out.
  const nav = useRef({ token: 0, internal: false, anims: [] as Animation[] });
  const transitionTo = async (id: string) => {
    const ps = usePagesStore.getState();
    if (!id || id === ps.activeId) return;
    const order = ps.pages.filter((p) => !p.hidden).map((p) => p.id);
    const dir = order.indexOf(id) >= order.indexOf(ps.activeId ?? "") ? 1 : -1;
    const token = ++nav.current.token;
    const busy = nav.current.anims.length > 0;
    nav.current.anims.forEach((a) => a.cancel());
    nav.current.anims = [];
    cancelGlide();
    framingRef.current = "page";
    setFraming("page");
    const host = useEditorStore.getState().refs?.host;
    const animate = !!host?.animate && !prefersReducedMotion();
    if (animate && host) {
      // 1 — the old slide drifts out the way we're travelling
      const out = host.animate(
        [{ opacity: 1, transform: "none" }, { opacity: 0, transform: `translateX(${-dir * 56}px) scale(0.985)` }],
        { duration: busy ? 110 : 210, easing: "cubic-bezier(.5,0,.9,.4)", fill: "forwards" },
      );
      nav.current.anims = [out];
      await out.finished.catch(() => {});
      if (token !== nav.current.token) return;
    }
    nav.current.internal = true;
    usePagesStore.getState().switchPage(id);
    await twoFrames(); // let the new page's diagram render before measuring
    if (token !== nav.current.token) return;
    if (!animate || !host) {
      frameSlide("page", { instant: true });
      return;
    }
    // 2 — the new slide eases in from a slight dolly while the camera settles
    const fade = host.animate(
      [{ opacity: 0, transform: `translateX(${dir * 28}px)` }, { opacity: 1, transform: "none" }],
      { duration: 420, easing: "cubic-bezier(.2,.7,.2,1)" },
    );
    nav.current.anims.forEach((a) => a.cancel()); // drop the held fade-out under it
    nav.current.anims = [fade];
    fade.finished.then(() => { if (nav.current.anims[0] === fade) nav.current.anims = []; }, () => {});
    const target = slideCamera("page");
    if (!target) return;
    const ed = useEditorStore.getState();
    const r = host.getBoundingClientRect();
    const h = r.height;
    // start a touch wider, offset along the travel direction, then glide home
    const z0 = target.z * 0.93;
    const cx = (r.width / 2 - target.x) / target.z + (dir * 90) / target.z;
    const cy = (h / 2 - target.y) / target.z;
    ed.setCam({ z: z0, x: r.width / 2 - cx * z0, y: h / 2 - cy * z0 });
    void glideCamera(target, { duration: 640 });
  };
  const goto = (i: number) => {
    if (i >= 0 && i < slides.length) void transitionTo(slides[i].id);
  };
  const setZoom = (percent: number) => {
    framingRef.current = null;
    setFraming(null);
    cancelGlide();
    const ed = useEditorStore.getState();
    ed.zoomBy(Math.min(400, Math.max(2, percent)) / 100 / ed.cam.z);
  };

  useEffect(() => {
    const ed = useEditorStore.getState();
    ensurePages(); // a brand-new board has no page list yet — it is one slide
    if (!usePagesStore.getState().pages.some((p) => !p.hidden)) {
      ed.setStatus("No visible slides to present.");
      exit();
      return;
    }
    const previousTool = ed.tool;
    const previousCam = ed.cam;
    const startDoc = ed.docId;
    const initialPage = usePagesStore.getState().activeId;
    const previousSelection = useDiagramStore.getState().diagramSelection;
    ed.setTool("pan");
    ed.setSelection([]);
    useDiagramStore.getState().setDiagramSelection([]);
    let alive = true, ownsFullscreen = false;
    const fullscreenChange = () => {
      if (ownsFullscreen && !document.fullscreenElement) exit();
    };
    document.addEventListener("fullscreenchange", fullscreenChange);
    if (!document.fullscreenElement) {
      void document.documentElement.requestFullscreen?.().then(() => {
        ownsFullscreen = true;
        if (!alive && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      }).catch(() => {});
    }
    const ps = usePagesStore.getState();
    if (ps.pages.find((p) => p.id === ps.activeId)?.hidden) {
      const first = ps.pages.find((p) => !p.hidden);
      if (first) ps.switchPage(first.id);
    }
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (e.key === "Escape") {
        e.preventDefault(); e.stopImmediatePropagation(); exit(); return;
      }
      if (e.key.toLowerCase() === "c" && !e.ctrlKey && !e.metaKey && !e.altKey && !target.matches("select")) {
        e.preventDefault(); e.stopImmediatePropagation(); toggleControls(); return;
      }
      // Range/select controls keep their own arrows, Home/End and Space.
      if (target.closest(".present-hud, .present-restore") &&
          (target.matches("input, select") || (target.closest("button") && (e.key === "Enter" || e.code === "Space")))) return;
      if ((e.metaKey || e.ctrlKey) && !["0", "+", "=", "-", "_"].includes(e.key)) return;
      const ps = usePagesStore.getState(), visible = ps.pages.filter((p) => !p.hidden);
      const i = visible.findIndex((p) => p.id === ps.activeId);
      const move = (at: number) => { if (visible[at]) void transitionTo(visible[at].id); };
      let handled = true;
      if (e.key === "ArrowRight" || e.key === "PageDown" || e.code === "Space") move(i + 1);
      else if (e.key === "ArrowLeft" || e.key === "PageUp") move(i - 1);
      else if (e.key === "Home") move(0);
      else if (e.key === "End") move(visible.length - 1);
      else if (e.key.toLowerCase() === "k") useEditorStore.getState().setTool("laser");
      else if (e.key.toLowerCase() === "h" || e.key.toLowerCase() === "v") useEditorStore.getState().setTool("pan");
      else if (e.key.toLowerCase() === "f") fit("content");
      else if ((e.shiftKey && e.code === "Digit1") || ((e.ctrlKey || e.metaKey) && e.key === "0")) fit("page");
      else if (e.key === "+" || e.key === "=") setZoom(useEditorStore.getState().cam.z * 100 * ZOOM_KEY_STEP);
      else if (e.key === "-" || e.key === "_") setZoom(useEditorStore.getState().cam.z * 100 / ZOOM_KEY_STEP);
      else handled = false;
      if (handled) { e.preventDefault(); e.stopImmediatePropagation(); }
    };
    window.addEventListener("keydown", onKey, true);
    // fullscreen enter/exit and window resizes re-aim the (possibly running) glide
    const resize = () => { if (framingRef.current) frameSlide(framingRef.current, { duration: 300 }); };
    window.addEventListener("resize", resize);
    return () => {
      alive = false;
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", resize);
      document.removeEventListener("fullscreenchange", fullscreenChange);
      if (ownsFullscreen && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      nav.current.token++;
      nav.current.anims.forEach((a) => a.cancel());
      nav.current.anims = [];
      useEditorStore.getState().setTool(previousTool);
      if (usePagesStore.getState().activeId === initialPage && useEditorStore.getState().docId === startDoc) {
        useDiagramStore.getState().setDiagramSelection(previousSelection);
        // back on the page you started from: glide back to your editing view
        void glideCamera(previousCam, { duration: 420 });
      } else {
        cancelGlide();
      }
    };
  }, []);

  // Page changes we didn't animate (entering, the slide picker's first paint)
  // just frame — gliding on entry, so the deck "opens" from the editor view.
  const entered = useRef(false);
  useEffect(() => {
    if (nav.current.internal) { nav.current.internal = false; return; }
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => {
        framingRef.current = "page";
        setFraming("page");
        frameSlide("page", entered.current ? { instant: true } : { duration: 700 });
        entered.current = true;
      });
    });
    return () => { cancelAnimationFrame(first); cancelAnimationFrame(second); };
  }, [activeId]);

  return <>
    <div id="present-controls" className="present-hud" role="region" aria-label="Presentation controls" hidden={controlsHidden}>
    <div className="present-slides">
      <button aria-label="Previous slide" title="Previous slide (←)" disabled={index <= 0} onClick={() => goto(index - 1)}>‹</button>
      <select aria-label="Choose slide" value={index < 0 ? "" : activeId ?? ""} disabled={!slides.length}
        onChange={(e) => void transitionTo(e.target.value)}>
        {!slides.length && <option value="">No visible slides</option>}
        {slides.map((p, i) => <option value={p.id} key={p.id}>{i + 1}. {p.name}</option>)}
      </select>
      <span className="present-count" aria-live="polite">{index < 0 ? 0 : index + 1} / {slides.length}</span>
      <button aria-label="Next slide" title="Next slide (→)" disabled={index < 0 || index >= slides.length - 1} onClick={() => goto(index + 1)}>›</button>
      <input className="present-progress" type="range" min="1" max={Math.max(1, slides.length)} value={Math.max(1, index + 1)}
        aria-label="Slide progress" aria-valuetext={index < 0 ? "No visible slides" : `${index + 1} of ${slides.length}: ${slides[index].name}`}
        disabled={slides.length < 2} onChange={(e) => goto(Number(e.target.value) - 1)} />
    </div>
    <div className="present-tools" role="group" aria-label="Presentation tools">
      <button aria-label="Pan" title="Pan (H)" aria-pressed={tool === "pan"} onClick={() => useEditorStore.getState().setTool("pan")}><ToolIcon kind="hand" /></button>
      <button aria-label="Laser pointer" title="Laser pointer — hold and drag (K)" aria-pressed={tool === "laser"} onClick={() => useEditorStore.getState().setTool("laser")}><ToolIcon kind="laser" /></button>
      <span className="present-sep" />
      <button aria-label="Focus content" title="Focus content (F)" aria-pressed={framing === "content"} onClick={() => fit("content")}><ToolIcon kind="focus" /><span>Focus</span></button>
      <button aria-label="Fit slide" title="Fit slide (⇧1)" aria-pressed={framing === "page"} onClick={() => fit("page")}><ToolIcon kind="fit" /><span>Fit</span></button>
    </div>
    <div className="present-zoom" role="group" aria-label="Presentation zoom">
      <button aria-label="Zoom out" onClick={() => setZoom(zoom * 100 / ZOOM_KEY_STEP)}>−</button>
      <input type="range" min="2" max="400" step="1" value={Math.min(400, Math.max(2, Math.round(zoom * 100)))}
        aria-label="Presentation zoom" aria-valuetext={`${Math.round(zoom * 100)} percent`} onChange={(e) => setZoom(Number(e.target.value))} />
      <button aria-label="Zoom in" onClick={() => setZoom(zoom * 100 * ZOOM_KEY_STEP)}>+</button>
      <output>{Math.round(zoom * 100)}%</output>
    </div>
    <button ref={hideRef} className="present-hide" aria-label="Hide presentation controls" aria-controls="present-controls"
      aria-expanded={true} title="Hide controls (C)" onClick={toggleControls}>
      <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 7 5 5 5-5" /></svg>
    </button>
    <button className="present-exit" aria-label="Exit presentation" title="Exit presentation (Esc)" onClick={exit}>Exit <span aria-hidden="true">×</span></button>
    </div>
    {index >= 0 && slides.length > 0 && (
      <div key={activeId} className="present-caption" aria-hidden="true">
        <span className="present-caption-n">{index + 1}<i>/</i>{slides.length}</span>
        <span className="present-caption-name">{slides[index].name}</span>
        <svg className="present-caption-rule" viewBox="0 0 200 8" preserveAspectRatio="none"><path d="M2 5 C40 2.6, 90 6.4, 130 4 C160 2.4, 182 5.2, 198 3.6" /></svg>
      </div>
    )}
    {controlsHidden && <button ref={restoreRef} className="present-restore" aria-label="Show presentation controls"
      aria-controls="present-controls" aria-expanded={false} title="Show controls (C)" onClick={toggleControls}>
      <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 5-5 5 5" /></svg>
      Controls
    </button>}
  </>;
}
