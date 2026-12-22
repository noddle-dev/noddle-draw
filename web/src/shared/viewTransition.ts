/**
 * shared/viewTransition — "morph this element into the editor".
 *
 * Wraps the View Transitions API: the source element gets a temporary
 * `view-transition-name`, the editor canvas wears the same name while the
 * `<html>` carries `vt-board-morph` (styles/generate.css), and the browser
 * animates one into the other. Anything missing — no API, reduced motion, an
 * exception mid-flight — degrades to the plain instant switch: `update` ALWAYS
 * runs exactly once.
 */
import { flushSync } from "react-dom";

export const MORPH_NAME = "board-morph";
const HTML_CLASS = "vt-board-morph";

type DocWithVT = Document & {
  startViewTransition?: (cb: () => Promise<void> | void) => {
    finished: Promise<void>;
    ready: Promise<void>;
    updateCallbackDone: Promise<void>;
  };
};

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function canMorph(): boolean {
  return typeof document !== "undefined" && "startViewTransition" in document && !prefersReducedMotion();
}

/** Resolve when `ready()` is true or after `ms` — whichever comes first.
 * Polls with timers, NOT requestAnimationFrame: rendering (and so rAF) is
 * paused while a view transition waits for its update callback — an rAF loop
 * here never ticks and the browser aborts the transition after ~4s. */
function settle(ready: (() => boolean) | undefined, ms: number): Promise<void> {
  if (!ready) return Promise.resolve();
  return new Promise((resolve) => {
    const t0 = Date.now();
    const tick = () => {
      if (ready() || Date.now() - t0 >= ms) resolve();
      else window.setTimeout(tick, 16);
    };
    tick();
  });
}

let running = false;

/**
 * Morph `source` into the editor while `update` switches the view.
 * `ready` (optional) lets the new snapshot wait — briefly, capped by
 * `waitMs` — until the board has content, so the morph lands on a drawing
 * instead of an empty canvas.
 */
export function morphIntoEditor(
  source: HTMLElement | null,
  update: () => void,
  opts: { ready?: () => boolean; waitMs?: number } = {},
): void {
  const doc = document as DocWithVT;
  if (!source || running || !canMorph() || !doc.startViewTransition) {
    update();
    return;
  }
  running = true;
  const root = document.documentElement;
  source.style.setProperty("view-transition-name", MORPH_NAME);
  // Card chrome (hover pills, ⋯, chips) must not be scaled up into the morph.
  source.classList.add("vt-morph-src");
  root.classList.add(HTML_CLASS);
  let done = false;
  const cleanup = () => {
    running = false;
    root.classList.remove(HTML_CLASS);
    source.classList.remove("vt-morph-src");
    source.style.removeProperty("view-transition-name");
  };
  try {
    const vt = doc.startViewTransition(async () => {
      // The old snapshot is taken; the source must not ALSO be in the new one.
      source.style.removeProperty("view-transition-name");
      flushSync(update);
      done = true;
      await settle(opts.ready, opts.waitMs ?? 260);
    });
    vt.finished.then(cleanup, cleanup);
    // A skipped/aborted transition rejects these — the DOM update still ran,
    // so it's not an error worth surfacing as an unhandled rejection.
    vt.ready.catch(() => {});
    vt.updateCallbackDone.catch(() => {});
  } catch {
    cleanup();
    if (!done) update();
  }
}
