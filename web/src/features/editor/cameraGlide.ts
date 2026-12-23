/**
 * features/editor/cameraGlide — smooth camera moves for the editor chrome
 * (command-palette jumps, minimap clicks, Present's cinematic transitions).
 *
 * The glide interpolates the content point under the viewport CENTRE and the
 * zoom in LOG space — a straight lerp of (x, y, z) swings wide whenever the
 * zoom changes, which reads as the board lurching sideways. One glide at a
 * time: a new glide (or any wheel / pointerdown on the canvas) cancels the
 * running one where it stands. prefers-reduced-motion ⇒ the camera jumps.
 */
import type { Camera } from "../../editor-core";
import { useEditorStore } from "../../state/editorStore";

export interface Box { x: number; y: number; width: number; height: number }

let running: { raf: number; resolve: () => void; detach: () => void } | null = null;

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** Stop the running glide where it is (its promise resolves). */
export function cancelGlide(): void {
  if (!running) return;
  const r = running;
  running = null;
  cancelAnimationFrame(r.raf);
  r.detach();
  r.resolve();
}

/** Smooth ease-in-out, slightly front-loaded so a jump "leaves" promptly. */
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** Viewport size of the canvas host (px), or null before the canvas mounts. */
function hostSize(): { w: number; h: number } | null {
  const host = useEditorStore.getState().refs?.host;
  if (!host) return null;
  const r = host.getBoundingClientRect();
  return { w: r.width, h: r.height };
}

/** Glide the camera to `target`. Resolves when it lands (or is cancelled). */
export function glideCamera(target: Camera, opts?: { duration?: number }): Promise<void> {
  cancelGlide();
  const ed = useEditorStore.getState();
  const size = hostSize();
  const from = ed.cam;
  const duration = opts?.duration ?? 520;
  if (!size || prefersReducedMotion() || duration <= 0) {
    ed.setCam(target);
    return Promise.resolve();
  }
  // content point at the viewport centre, before and after
  const c0 = { x: (size.w / 2 - from.x) / from.z, y: (size.h / 2 - from.y) / from.z };
  const c1 = { x: (size.w / 2 - target.x) / target.z, y: (size.h / 2 - target.y) / target.z };
  const l0 = Math.log(from.z), l1 = Math.log(target.z);
  return new Promise<void>((resolve) => {
    const host = useEditorStore.getState().refs?.host;
    // The user grabbing the canvas mid-glide wins immediately.
    const interrupt = () => cancelGlide();
    host?.addEventListener("wheel", interrupt, { passive: true });
    host?.addEventListener("pointerdown", interrupt);
    const detach = () => {
      host?.removeEventListener("wheel", interrupt);
      host?.removeEventListener("pointerdown", interrupt);
    };
    const t0 = performance.now();
    const step = (now: number) => {
      if (!running) return;
      const t = Math.min(1, (now - t0) / duration);
      const e = ease(t);
      const z = Math.exp(l0 + (l1 - l0) * e);
      const cx = c0.x + (c1.x - c0.x) * e;
      const cy = c0.y + (c1.y - c0.y) * e;
      useEditorStore.getState().setCam(t >= 1 ? target : { z, x: size.w / 2 - cx * z, y: size.h / 2 - cy * z });
      if (t >= 1) {
        running = null;
        detach();
        resolve();
        return;
      }
      running.raf = requestAnimationFrame(step);
    };
    running = { raf: requestAnimationFrame(step), resolve, detach };
  });
}

/**
 * The camera that frames `box` (content coords) inside the canvas host with
 * `pad` px of margin, zoom clamped to [minZ, maxZ]. `inset` shrinks the
 * usable viewport (e.g. Present's HUD at the bottom).
 */
export function cameraForBox(
  box: Box,
  opts?: { pad?: number; minZ?: number; maxZ?: number; inset?: { bottom?: number } },
): Camera | null {
  const size = hostSize();
  if (!size) return null;
  const pad = opts?.pad ?? 48;
  const h = Math.max(80, size.h - (opts?.inset?.bottom ?? 0));
  const z = Math.max(
    opts?.minZ ?? 0.02,
    Math.min(
      opts?.maxZ ?? 4,
      Math.max(40, size.w - pad * 2) / Math.max(1, box.width),
      Math.max(40, h - pad * 2) / Math.max(1, box.height),
    ),
  );
  return {
    z,
    x: (size.w - box.width * z) / 2 - box.x * z,
    y: (h - box.height * z) / 2 - box.y * z,
  };
}

/** Camera that centres a content point at zoom `z` (keeps the current zoom by default). */
export function cameraCentredOn(p: { x: number; y: number }, z?: number): Camera | null {
  const size = hostSize();
  if (!size) return null;
  const zoom = z ?? useEditorStore.getState().cam.z;
  return { z: zoom, x: size.w / 2 - p.x * zoom, y: size.h / 2 - p.y * zoom };
}
