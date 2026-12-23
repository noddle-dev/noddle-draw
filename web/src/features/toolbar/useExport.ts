/**
 * features/toolbar/useExport — export the current document as SVG or PNG, and
 * trigger a file download. Ported from the export/download section of
 * `frontend/editor.js`.
 */
import { useCallback } from "react";
import { embedFonts } from "../../shared/fonts";
import { useEditorStore } from "../../state/editorStore";
import { usePagesStore } from "../../state/pagesStore";

function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Allowed PNG export scale factors — device-independent multipliers of the
 * artboard size (1× = artboard pixels). Higher = larger, sharper PNGs for
 * docs/slides. The source is vector SVG, so a bigger canvas re-rasterizes it
 * crisply rather than upscaling. */
export const PNG_SCALES = [1, 2, 4] as const;
export type PngScale = (typeof PNG_SCALES)[number];

/** Default when nothing is stored. 2× gives crisp exports for docs/slides out
 * of the box (and roughly matches the old devicePixelRatio behavior on HiDPI). */
const DEFAULT_PNG_SCALE: PngScale = 2;

const EXPORT_SCALE_KEY = "noddle.exportScale";

/** Coerce an arbitrary value to a valid PNG scale, defaulting to 2×. Also
 * guards callers that bind `onClick={exportPng}` (which would pass an event). */
function normalizePngScale(scale?: number): PngScale {
  return (PNG_SCALES as readonly number[]).includes(scale as number)
    ? (scale as PngScale)
    : DEFAULT_PNG_SCALE;
}

/** Remembered export scale (persists across reloads; storage may be blocked). */
export function loadPngScale(): PngScale {
  try {
    return normalizePngScale(Number(localStorage.getItem(EXPORT_SCALE_KEY)));
  } catch {
    return DEFAULT_PNG_SCALE;
  }
}

export function savePngScale(scale: number): void {
  try {
    localStorage.setItem(EXPORT_SCALE_KEY, String(normalizePngScale(scale)));
  } catch {
    /* storage blocked */
  }
}

// Browser canvas limits. Desktop Chrome/Edge/Firefox allow ~16384 px per side
// and ~268M px total area. Safari (iOS above all) refuses anything past ~16.7M
// pixels, so an export that comes back empty is retried once at SAFE_AREA.
const MAX_CANVAS_SIDE = 16_000;
const MAX_CANVAS_AREA = 268_000_000;
const SAFE_CANVAS_AREA = 16_000_000;

/** Largest scale ≤ requested whose canvas stays within the limits. It may drop
 * below 1×: a smaller picture of a huge board beats no picture at all. */
export function fitPngScale(w: number, h: number, requested: number, maxArea = MAX_CANVAS_AREA): number {
  const maxBySide = MAX_CANVAS_SIDE / Math.max(w, h, 1);
  const maxByArea = Math.sqrt(maxArea / Math.max(w * h, 1));
  return Math.min(requested, maxBySide, maxByArea);
}

/** Rasterize at the requested scale, stepping down to what every browser can
 * allocate. `scale` in the result is the one actually used. */
async function boardToPng(
  svg: string,
  w: number,
  h: number,
  requested: number,
): Promise<{ blob: Blob | null; scale: number }> {
  const scale = fitPngScale(w, h, requested);
  const blob = await svgToPngBlob(svg, w, h, scale);
  const safe = fitPngScale(w, h, requested, SAFE_CANVAS_AREA);
  if (blob || safe >= scale) return { blob, scale };
  return { blob: await svgToPngBlob(svg, w, h, safe), scale: safe };
}

/** Rasterize a board SVG string to a PNG blob at `scale`. Resolves null on any
 * failure — a blocked/failed SVG load, no 2D context, a tainted canvas
 * (external image refs), or a canvas that exceeds the browser's size limit
 * (`toBlob` yields null in that case). */
function svgToPngBlob(
  svg: string,
  w: number,
  h: number,
  scale: number,
): Promise<Blob | null> {
  // Embed the bundled fonts first: an SVG drawn into <img> can't reach the
  // page's @font-face rules, so labels would otherwise fall back to a system face.
  return withFonts(svg).then((svg) => new Promise<Blob | null>((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(w * scale));
        c.height = Math.max(1, Math.round(h * scale));
        const ctx = c.getContext("2d");
        if (!ctx) return resolve(null);
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, w, h);
        c.toBlob(resolve, "image/png");
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  }));
}

/** `embedFonts`, but never fails an export because a font couldn't load. */
function withFonts(svg: string): Promise<string> {
  return embedFonts(svg).catch(() => svg);
}

/** draw.io-style export framing: whole page, cropped to content, or selection. */
export type ExportScope = "page" | "fit" | "selection";
const SUFFIX: Record<ExportScope, string> = { page: "", fit: "-fit", selection: "-selection" };

/** Width/height of an exported SVG string's viewBox — the source of truth for
 * the raster size (scope changes the box, not the artboard). */
function boxOf(svg: string, fallbackW: number, fallbackH: number): { w: number; h: number } {
  const m = /viewBox="[^"]*?\s([\d.]+)\s([\d.]+)"/.exec(svg);
  return m ? { w: parseFloat(m[1]), h: parseFloat(m[2]) } : { w: fallbackW, h: fallbackH };
}

/**
 * ⌘⇧C — copy the selection (or the whole board's content when nothing is
 * selected) to the system clipboard as a PNG, Excalidraw-style. The blob is
 * handed to ClipboardItem as a PROMISE so Safari keeps the user gesture.
 */
export function copyPngToClipboard(): void {
  const st = useEditorStore.getState();
  const svg = st.currentBoardSvg({ scope: "selection" });
  if (!svg) return;
  const { w, h } = boxOf(svg, st.artboard.w, st.artboard.h);
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
    st.setStatus("This browser can't copy images — use Export → PNG.", "error");
    return;
  }
  const blob = boardToPng(svg, w, h, loadPngScale()).then(({ blob: b }) => {
    if (!b) throw new Error("rasterize failed");
    return b;
  });
  navigator.clipboard
    .write([new ClipboardItem({ "image/png": blob })])
    .then(() => useEditorStore.getState().setStatus("Copied as PNG — paste it anywhere.", "ok"))
    .catch(() =>
      useEditorStore.getState().setStatus("Couldn't copy the image (clipboard blocked).", "error"),
    );
}

export function useExport() {
  const exportSvg = useCallback(async (scope: ExportScope = "page") => {
    const st = useEditorStore.getState();
    const svg = st.currentBoardSvg({ scope });
    if (!svg) return;
    download(
      new Blob([await withFonts(svg)], { type: "image/svg+xml" }),
      (st.docId || "drawing") + SUFFIX[scope] + ".svg",
    );
  }, []);

  /** PNG at the chosen scale (1×/2×/4× of the framed box — defaults to the
   * remembered export scale). */
  const exportPng = useCallback(async (scope: ExportScope = "page", scale?: number) => {
    const st = useEditorStore.getState();
    const svg = st.currentBoardSvg({ scope });
    if (!svg) return;
    const { w, h } = boxOf(svg, st.artboard.w, st.artboard.h);
    const requested = normalizePngScale(scale ?? loadPngScale());
    const { blob, scale: s } = await boardToPng(svg, w, h, requested);
    if (!blob) {
      useEditorStore
        .getState()
        .setStatus(
          "PNG export failed — board too large for this browser, or it references external images.",
          "error",
        );
      return;
    }
    download(blob, (st.docId || "drawing") + SUFFIX[scope] + ".png");
    if (s < requested) {
      useEditorStore
        .getState()
        .setStatus(
          `Exported PNG at ${s.toFixed(s < 1 ? 2 : 1)}× — ${requested}× exceeds this browser's canvas limit.`,
          "ok",
        );
    }
  }, []);

  /** Deck export (#17): every page as a numbered PNG. Pages render through
   * the live canvas, so we switch → wait two frames → rasterize → restore. */
  const exportDeckPng = useCallback(
    async (scale?: number) => {
      const requested = normalizePngScale(scale ?? loadPngScale());
      // Hidden pages are excluded from the deck export.
      const pages = usePagesStore.getState().pages.filter((p) => !p.hidden);
      if (pages.length <= 1) {
        await exportPng("page", requested);
        return;
      }
      const original = usePagesStore.getState().activeId;
      const twoFrames = () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );

      let n = 0;
      let failed = 0;
      let clamped = false;
      try {
        for (const p of pages) {
          usePagesStore.getState().switchPage(p.id);
          await twoFrames();
          const st = useEditorStore.getState();
          const svg = st.currentBoardSvg();
          if (!svg) continue;
          const { w, h } = boxOf(svg, st.artboard.w, st.artboard.h);
          const { blob, scale: s } = await boardToPng(svg, w, h, requested);
          if (!blob) {
            failed += 1;
            continue;
          }
          if (s < requested) clamped = true;
          n += 1;
          download(blob, `${st.docId || "board"}-${String(n).padStart(2, "0")}.png`);
        }
      } finally {
        // never strand the user on the last exported page
        if (original) usePagesStore.getState().switchPage(original);
      }
      let msg = `Exported ${n} page(s) as PNG`;
      if (failed) msg += `; ${failed} skipped (too large or external refs)`;
      else if (clamped) msg += " (some capped to fit the canvas limit)";
      useEditorStore.getState().setStatus(msg + ".", failed ? "error" : "ok");
    },
    [exportPng],
  );

  return { exportSvg, exportPng, exportDeckPng };
}
