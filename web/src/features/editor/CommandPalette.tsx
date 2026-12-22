/**
 * features/editor/CommandPalette — ⌘K / Ctrl+K (also ☰ → Command palette).
 *
 * One fuzzy search over everything the editor can do or reach:
 *   tools · actions · pages · shapes on the board (jump + select, any page) ·
 *   library items (insert) · recent boards (open).
 * Prefixes scope the search: `>` commands, `@` shapes, `#` pages, `+` library.
 *
 * Accessibility: an ARIA 1.2 combobox (input) driving a listbox through
 * aria-activedescendant — focus never leaves the input, so ↑/↓/PgUp/PgDn/Enter/Esc
 * all work without roving tabindex; Tab is held inside the dialog; focus goes
 * back where it was on close. Viewers never see commands that would edit.
 *
 * Plain K stays the laser; ⌘K is claimed in the CAPTURE phase because the
 * canvas's key handler reads e.key === "k" without checking modifiers.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { findFreeSpot, type DiagramNode, type Fragment } from "../../editor-core/diagram";
import { recentBoards, useAppStore } from "../../state/appStore";
import { useEditorStore } from "../../state/editorStore";
import { useDiagramStore } from "../../state/diagramStore";
import { usePagesStore } from "../../state/pagesStore";
import { useCommentsStore } from "../../state/commentsStore";
import { useMyShapesStore } from "../../state/myShapesStore";
import { canvasCenterPoint } from "../../state/canvasDrop";
import { groupSelected, groupState, ungroupSelected } from "../../state/grouping";
import { MiniGlyph } from "../diagram";
import { playInkReplay } from "../canvas/inkReplay";
import { openXray } from "../xray";
import { BUILTIN_PACKS } from "../library/builtins";
import { LibraryThumb } from "../library/LibraryThumb";
import { copyPngToClipboard, useExport } from "../toolbar/useExport";
import { exportBoardJson, exportMermaid } from "./boardExports";
import { entryInit } from "./LeftPanel";
import { ISLAND, ModeGlyph, keyHint } from "./toolIsland";
import { fuzzyMatch, highlightRuns } from "./fuzzy";
import { cameraCentredOn, cameraForBox, glideCamera, prefersReducedMotion } from "./cameraGlide";
import { ZOOM_BUTTON_STEP } from "../../editor-core";

type Group = "Recent" | "Actions" | "Tools" | "Pages" | "Shapes" | "Library" | "Boards";
const GROUP_ORDER: Group[] = ["Recent", "Actions", "Tools", "Pages", "Shapes", "Library", "Boards"];

interface Command {
  id: string;
  group: Exclude<Group, "Recent">;
  label: string;
  /** Secondary line (where it lives, what it does). */
  detail?: string;
  /** Shortcut hint, space-separated keycaps ("⌘ Z"). */
  keys?: string;
  keywords?: string;
  icon: ReactNode;
  run: () => void;
}

export interface PaletteChrome {
  openHistory: () => void;
  openShare: () => void;
  openOverview: () => void;
  rename: () => void;
}

const RECENT_KEY = "noddle-cmdk-recent";
const MAX_RESULTS = 60;

function loadRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 6) : [];
  } catch {
    return [];
  }
}
function pushRecent(id: string) {
  // Board-specific ids (shapes/pages/boards) don't make sense on another board.
  if (/^(shape|page|board):/.test(id)) return;
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([id, ...loadRecent().filter((x) => x !== id)].slice(0, 6)));
  } catch { /* private mode */ }
}

const twoFrames = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

/** A brief hand-drawn ring around a box after the camera lands on it. */
export function pulseBox(box: { x: number; y: number; width: number; height: number }) {
  const ed = useEditorStore.getState();
  const host = ed.refs?.host;
  if (!host) return;
  const r = host.getBoundingClientRect();
  const { x, y, z } = ed.cam;
  const el = document.createElement("div");
  el.className = "cmdk-pulse" + (prefersReducedMotion() ? " still" : "");
  el.setAttribute("aria-hidden", "true");
  const pad = 10;
  Object.assign(el.style, {
    left: `${r.left + x + box.x * z - pad}px`,
    top: `${r.top + y + box.y * z - pad}px`,
    width: `${box.width * z + pad * 2}px`,
    height: `${box.height * z + pad * 2}px`,
  });
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 1100);
}

/** Switch page if needed, select the node and glide the camera onto it. */
async function jumpToNode(pageId: string | null, id: string) {
  const ps = usePagesStore.getState();
  if (pageId && ps.activeId !== pageId) {
    ps.switchPage(pageId);
    await twoFrames();
  }
  const ds = useDiagramStore.getState();
  const n = ds.nodes[id];
  const host = useEditorStore.getState().refs?.host;
  if (!n || !host) return;
  ds.setDiagramSelection([id]);
  const r = host.getBoundingClientRect();
  const z0 = useEditorStore.getState().cam.z;
  const fitZ = Math.min((r.width * 0.5) / Math.max(1, n.w), (r.height * 0.5) / Math.max(1, n.h));
  const z = Math.min(fitZ, Math.max(z0, 0.8), 2);
  const cam = cameraCentredOn({ x: n.x + n.w / 2, y: n.y + n.h / 2 }, z);
  if (!cam) return;
  await glideCamera(cam, { duration: 560 });
  pulseBox({ x: n.x, y: n.y, width: n.w, height: n.h });
}

/** Content-space bbox of the selected diagram nodes, or null. */
function selectionBox() {
  const ds = useDiagramStore.getState();
  const ns = ds.diagramSelection.map((id) => ds.nodes[id]).filter(Boolean);
  if (!ns.length) return null;
  const x = Math.min(...ns.map((n) => n.x)), y = Math.min(...ns.map((n) => n.y));
  return {
    x, y,
    width: Math.max(...ns.map((n) => n.x + n.w)) - x,
    height: Math.max(...ns.map((n) => n.y + n.h)) - y,
  };
}

const nodeLabel = (n: DiagramNode): string => {
  const t = (n.text ?? "").replace(/\s+/g, " ").trim();
  if (t) return t.length > 60 ? t.slice(0, 57) + "…" : t;
  return n.kind === "freedraw" ? "Pen stroke" : `Untitled ${n.kind}`;
};

// --- doodle icons (hand-drawn strokes; repo rule: never emoji pictograms) ---
type Act =
  | "undo" | "redo" | "save" | "zoomin" | "zoomout" | "fit" | "grid" | "magnet" | "page" | "eye"
  | "comment" | "chat" | "map" | "zen" | "play" | "history" | "share" | "overview" | "pencil"
  | "keys" | "panel" | "export" | "copy" | "plus" | "trash" | "group" | "board" | "next" | "prev"
  | "target" | "all" | "replay";
const ACT: Record<Act, ReactNode> = {
  undo: <path d="M9 7 L4.8 11 L9 15 M5 11 C9 10.8, 15.5 10.6, 17.6 12.6 C19.6 14.6, 18.9 18, 15.6 18.6" />,
  redo: <path d="M15 7 L19.2 11 L15 15 M19 11 C15 10.8, 8.5 10.6, 6.4 12.6 C4.4 14.6, 5.1 18, 8.4 18.6" />,
  save: <path d="M5.4 5 H16.2 L19 7.9 V18.8 C19 19.3, 5.1 19.2, 5.2 18.7 Z M8.3 5.2 V9.4 H15 V5.3 M8.2 19 V13.6 H15.8 V19" />,
  zoomin: <path d="M10.6 4.6 C14 4.5, 16.6 7.1, 16.5 10.5 C16.4 13.9, 13.9 16.4, 10.5 16.4 C7.1 16.3, 4.6 13.8, 4.7 10.4 C4.8 7.1, 7.3 4.7, 10.6 4.6 Z M15 15 L19.6 19.6 M10.5 7.8 V13.2 M7.8 10.5 H13.2" />,
  zoomout: <path d="M10.6 4.6 C14 4.5, 16.6 7.1, 16.5 10.5 C16.4 13.9, 13.9 16.4, 10.5 16.4 C7.1 16.3, 4.6 13.8, 4.7 10.4 C4.8 7.1, 7.3 4.7, 10.6 4.6 Z M15 15 L19.6 19.6 M7.8 10.5 H13.2" />,
  fit: <path d="M8 4 H4 V8 M16 4 H20 V8 M20 16 V20 H16 M8 20 H4 V16 M8.4 8.6 C10.8 8.4, 13.4 8.5, 15.6 8.6 L15.5 15.4 C13.2 15.6, 10.6 15.5, 8.5 15.4 Z" />,
  grid: <path d="M5 5 H10.6 V10.6 H5 Z M13.4 5 H19 V10.6 H13.4 Z M5 13.4 H10.6 V19 H5 Z M13.4 13.4 H19 V19 H13.4 Z" />,
  magnet: <path d="M6 5 V12 C6 16, 9 18.6, 12 18.6 C15 18.6, 18 16, 18 12 V5 H14.4 V12 C14.4 13.6, 13.3 14.8, 12 14.8 C10.7 14.8, 9.6 13.6, 9.6 12 V5 Z M6 8.2 H9.6 M14.4 8.2 H18" />,
  page: <path d="M7 3.6 H15.4 L18.6 6.8 V20.2 H7 Z M15.2 3.8 V7 H18.4 M9.6 11 H16 M9.6 14 H16 M9.6 17 H13.4" />,
  eye: <path d="M3.8 12.2 C6.2 8.4, 9 6.6, 12.1 6.6 C15.3 6.7, 17.9 8.5, 20.2 12 C17.9 15.6, 15.2 17.4, 12 17.4 C8.9 17.3, 6.1 15.6, 3.8 12.2 Z M12 9.6 C13.5 9.5, 14.5 10.6, 14.4 12.1 C14.3 13.5, 13.3 14.5, 11.9 14.4 C10.5 14.3, 9.5 13.3, 9.6 11.9 C9.7 10.6, 10.6 9.6, 12 9.6 Z" />,
  comment: <path d="M4.8 6 C4.9 4.9, 19 4.8, 19.2 6.1 L19.1 14.8 C19 15.9, 12.6 15.8, 10.8 15.9 L6.9 19.2 L7.4 15.8 C5.6 15.8, 4.8 15.5, 4.8 14.7 Z M12 7.6 V13 M9.1 10.4 H14.9" />,
  chat: <path d="M4.6 7 C4.7 5.6, 19.3 5.5, 19.4 7 L19.3 14.4 C19.2 15.6, 13 15.5, 11.2 15.6 L7.6 18.8 L8 15.5 C5.8 15.5, 4.7 15.2, 4.7 14.3 Z M8.4 10.6 H8.6 M12 10.6 H12.2 M15.4 10.6 H15.6" />,
  map: <path d="M4 6.4 L9 4.6 L15 6.6 L20 4.8 V17.6 L15 19.4 L9 17.4 L4 19.2 Z M9 4.8 V17.2 M15 6.8 V19.2" />,
  zen: <path d="M4.4 15.6 C7.6 13.6, 10 13.8, 12 15.6 C14 17.4, 16.6 17.6, 19.6 15.6 M6.4 10.4 C8.6 9, 10.4 9.2, 12 10.4 C13.6 11.6, 15.6 11.8, 17.6 10.4" />,
  play: <path d="M8 5.6 C8.1 5.3, 18.3 11.6, 18.3 12 C18.2 12.4, 8.2 18.7, 8 18.4 Z" />,
  history: <path d="M5.2 12 C5.2 8, 8.4 4.9, 12.2 5 C16 5.1, 19 8.2, 18.9 12.1 C18.8 16, 15.8 19, 12 18.9 C9.6 18.9, 7.4 17.6, 6.3 15.6 M5 7.2 V11.9 H9.6 M12 8.6 V12.3 L14.6 13.8" />,
  share: <path d="M16.8 8.3 C18.3 8.3, 18.4 5.4, 16.9 5.4 C15.3 5.3, 15.3 8.3, 16.8 8.3 Z M7.2 13.4 C8.8 13.5, 8.8 10.5, 7.2 10.5 C5.6 10.5, 5.6 13.4, 7.2 13.4 Z M16.9 18.6 C18.4 18.6, 18.4 15.7, 16.9 15.7 C15.3 15.6, 15.3 18.6, 16.9 18.6 Z M8.6 11.2 L15.4 7.4 M8.6 12.8 L15.5 16.6" />,
  overview: <path d="M4.6 4.8 C7 4.7, 9.6 4.7, 10.6 4.9 L10.5 12.4 C9.4 12.6, 6.9 12.5, 4.7 12.4 Z M13.4 4.8 C15.5 4.7, 18.1 4.8, 19.3 4.9 L19.2 8.8 C17.9 9, 15.4 8.9, 13.5 8.8 Z M13.4 11.6 C15.5 11.5, 18.1 11.6, 19.3 11.7 L19.2 19.1 C17.9 19.3, 15.4 19.2, 13.5 19.1 Z M4.6 15.4 C7 15.3, 9.6 15.3, 10.6 15.5 L10.5 19.1 C9.4 19.3, 6.9 19.2, 4.7 19.1 Z" />,
  pencil: <path d="M5 19 L6 14.8 L15.6 5.3 C16.3 4.6, 18.7 7, 18.6 7.6 L9.1 17.9 Z M13.9 7 L16.9 10" />,
  keys: <path d="M4 7.2 C4 6.6, 20 6.5, 20 7.2 L19.9 16.9 C19.9 17.5, 4.1 17.5, 4.1 16.9 Z M7 10.2 H8 M10.5 10.2 H11.5 M14 10.2 H15 M17 10.2 H17.2 M7.6 14 C10.4 13.9, 13.6 14.1, 16.4 14" />,
  panel: <path d="M4.6 5.2 C9 5, 15 5.1, 19.4 5.2 L19.3 18.8 C15 19, 9 18.9, 4.7 18.8 Z M13.6 5.4 V18.6 M15.6 8.6 H17.6 M15.6 11.4 H17.6" />,
  export: <path d="M12 4.8 V15 M8 11.3 L12 15.2 L16 11.2 M5 15 V18.7 C5.1 19.2, 18.9 19.2, 19 18.7 V14.9" />,
  copy: <path d="M9 9 H18.6 V18.9 H9.1 Z M15 8.8 V5.2 H5.3 V15 H8.9" />,
  plus: <path d="M12 5.2 C12.1 9, 11.9 15, 12 18.8 M5.2 12.1 C9 11.9, 15 12.1, 18.8 11.9" />,
  trash: <path d="M4 6.5 C8.5 5.9, 15 5.9, 20 6.5 M6.5 6.5 C6.7 11.5, 6.8 15.5, 7.1 18 C7.3 19.6, 8.5 19.8, 12 19.8 C15.5 19.8, 16.7 19.6, 16.9 18 C17.2 15.5, 17.3 11.5, 17.5 6.5 M9 6 C9 4.2, 9.4 3.5, 12 3.5 C14.6 3.5, 15 4.2, 15 6" />,
  group: <path d="M4.4 4.6 H8 M16 4.6 H19.6 V8 M19.6 16 V19.4 H16 M8 19.4 H4.4 V16 M4.4 8 V4.6 M7.6 7.8 H13 V13 H7.6 Z M11 11 H16.4 V16.4 H11 Z" />,
  board: <path d="M4.4 5.4 C9 5.2, 15 5.3, 19.6 5.4 L19.5 16.6 C15 16.8, 9 16.7, 4.5 16.6 Z M12 16.8 V20 M8.6 20 H15.4 M7.6 12.4 L10.4 9.6 L12.8 12 L16.4 8.6" />,
  next: <path d="M5 12 C9 11.9, 14 12.1, 18.6 12 M13.6 7 L18.8 12 L13.6 17" />,
  prev: <path d="M19 12 C15 11.9, 10 12.1, 5.4 12 M10.4 7 L5.2 12 L10.4 17" />,
  target: <path d="M12 4.4 C16.3 4.3, 19.7 7.7, 19.6 12 C19.5 16.3, 16.2 19.6, 11.9 19.6 C7.7 19.5, 4.4 16.2, 4.5 11.9 C4.6 7.7, 7.8 4.5, 12 4.4 Z M12 8.6 C13.9 8.5, 15.4 10, 15.4 12 C15.3 13.9, 13.9 15.4, 12 15.4 C10 15.3, 8.6 13.9, 8.6 12 C8.7 10, 10.1 8.6, 12 8.6 Z M12 2.6 V5.4 M12 18.6 V21.4 M2.6 12 H5.4 M18.6 12 H21.4" />,
  all: <path d="M4.6 4.6 L4.6 8 M4.6 4.6 H8 M19.4 4.6 V8 M19.4 4.6 H16 M4.6 19.4 V16 M4.6 19.4 H8 M19.4 19.4 V16 M19.4 19.4 H16 M8.6 8.6 H15.4 V15.4 H8.6 Z" />,
  replay: <path d="M5.4 13 C5.2 9, 8.4 5.6, 12.2 5.6 C15.8 5.7, 18.6 8.6, 18.6 12.2 C18.5 15.8, 15.6 18.6, 12 18.6 M5.4 13 L3.4 10.6 M5.4 13 L7.8 11 M10.4 9.6 L14.8 12.2 L10.4 14.8 Z" />,
};
function Ico({ name }: { name: Act }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ACT[name]}</svg>
  );
}

/** A tiny swatch in the shape's own colours (fill, stroke, rough silhouette). */
function ShapeSwatch({ n }: { n: DiagramNode }) {
  const fill = !n.fill || n.fill === "none" || n.fill === "transparent" ? "#ffffff" : n.fill;
  const stroke = !n.stroke || n.stroke === "none" ? "#2d3142" : n.stroke;
  const round = /ellipse|circle|actor|cloud/.test(n.kind);
  const diamond = n.kind === "diamond";
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
      {diamond ? (
        <path d="M12 3.6 L20.4 12 L12 20.4 L3.6 12 Z" fill={fill} stroke={stroke} strokeWidth="1.6" strokeLinejoin="round" />
      ) : round ? (
        <ellipse cx="12" cy="12" rx="8.6" ry="7" fill={fill} stroke={stroke} strokeWidth="1.6" />
      ) : (
        <rect x="3.6" y="5.6" width="16.8" height="12.8" rx={n.kind === "rect" ? 1.5 : 4} fill={fill} stroke={stroke} strokeWidth="1.6" />
      )}
    </svg>
  );
}

/** Builds every command for the current board + role (snapshot at open). */
function useCommands(chrome: PaletteChrome): Command[] {
  const { exportPng, exportSvg, exportDeckPng } = useExport();
  return useMemo(() => {
    const app = useAppStore.getState();
    const ed = useEditorStore.getState();
    const ds = useDiagramStore.getState();
    const ps = usePagesStore.getState();
    const viewer = ed.myRole === "viewer";
    const docId = ed.docId;
    const title = ed.docName.replace(/^·\s*/, "") || "Untitled board";
    const sel = ds.diagramSelection.filter((id) => ds.nodes[id] || ds.edges[id]);
    const grp = groupState(ds.nodes, sel);
    const out: Command[] = [];
    const add = (c: Command & { edit?: boolean; when?: boolean }) => {
      if (c.when === false) return;
      if (c.edit && viewer) return; // viewers never see editing commands
      out.push(c);
    };

    // ---- Actions ----
    const A = (id: string, label: string, icon: Act, run: () => void,
      o: { keys?: string; detail?: string; keywords?: string; edit?: boolean; when?: boolean } = {}) =>
      add({ id: `act:${id}`, group: "Actions", label, icon: <Ico name={icon} />, run, ...o });

    A("undo", "Undo", "undo", () => useEditorStore.getState().undo(), { keys: "⌘ Z", edit: true });
    A("redo", "Redo", "redo", () => useEditorStore.getState().redo(), { keys: "⌘ ⇧ Z", edit: true });
    A("save", "Save now", "save", () => void useEditorStore.getState().save(), { keys: "⌘ S", edit: true, when: !!docId });
    A("select-all", "Select everything", "all", () => {
      const d = useDiagramStore.getState();
      d.setDiagramSelection([...Object.keys(d.nodes), ...Object.keys(d.edges)]);
    }, { keys: "⌘ A", keywords: "select all" });
    A("zoom-sel", "Zoom to selection", "target", () => {
      const b = selectionBox();
      const cam = b && cameraForBox(b, { pad: 80, maxZ: 2 });
      if (cam) void glideCamera(cam);
    }, { when: !!selectionBox(), keywords: "focus frame" });
    A("dup", "Duplicate selection", "copy", () => useDiagramStore.getState().duplicateSelection(), { keys: "⌘ D", edit: true, when: sel.length > 0 });
    A("group", "Group selection", "group", groupSelected, { keys: "⌘ G", edit: true, when: grp.canGroup });
    A("ungroup", "Ungroup", "group", ungroupSelected, { keys: "⌘ ⇧ G", edit: true, when: grp.canUngroup });
    A("delete", "Delete selection", "trash", () => useDiagramStore.getState().deleteSelectedDiagram(), { keys: "Del", edit: true, when: sel.length > 0, keywords: "remove" });
    A("zoom-in", "Zoom in", "zoomin", () => useEditorStore.getState().zoomBy(ZOOM_BUTTON_STEP), { keys: "⌘ +" });
    A("zoom-out", "Zoom out", "zoomout", () => useEditorStore.getState().zoomBy(1 / ZOOM_BUTTON_STEP), { keys: "⌘ −" });
    A("fit", "Fit board to view", "fit", () => useEditorStore.getState().fitToView(), { keys: "⇧ 1", keywords: "zoom fit reset" });
    A("zoom-100", "Zoom to 100%", "zoomin", () => {
      const host = useEditorStore.getState().refs?.host;
      if (!host) return;
      const r = host.getBoundingClientRect();
      useEditorStore.getState().zoomBy(1 / useEditorStore.getState().cam.z, r.left + r.width / 2, r.top + r.height / 2);
    }, { keywords: "actual size" });
    A("grid", app.gridOn ? "Hide grid" : "Show grid", "grid", () => useAppStore.getState().toggleGrid(), { keywords: "toggle view dots" });
    A("snap", app.snapOn ? "Turn off snap to grid" : "Turn on snap to grid", "magnet", () => useAppStore.getState().toggleSnap(), { keywords: "toggle", edit: true });
    A("backdrop", app.pageBackdrop ? "Hide page backdrop" : "Show page backdrop", "page", () => useAppStore.getState().togglePageBackdrop(), { keywords: "infinite canvas artboard" });
    A("comments", useCommentsStore.getState().commentsVisible ? "Hide comments" : "Show comments", "eye", () => useCommentsStore.getState().toggleCommentsVisible(), { keywords: "toggle pins" });
    A("comment", "Add a comment", "comment", () => useCommentsStore.getState().setCommentMode(true), { when: !!docId, keywords: "pin note" });
    A("chatbar", app.canvasChatCollapsed ? "Show AI chat bar" : "Hide AI chat bar", "chat", () => useAppStore.getState().setCanvasChatCollapsed(!useAppStore.getState().canvasChatCollapsed), { keywords: "ai noddle claude composer" });
    A("panel", "Properties & AI panel", "panel", () => useAppStore.getState().setSimplePanelOpen(!useAppStore.getState().simplePanelOpen), { keywords: "inspector" });
    A("minimap", app.minimapOpen ? "Hide minimap" : "Show minimap", "map", () => useAppStore.getState().setMinimapOpen(!useAppStore.getState().minimapOpen), { keys: "⌥ M", keywords: "overview navigator" });
    A("zen", app.zenMode ? "Exit zen mode" : "Zen mode", "zen", () => useAppStore.getState().toggleZen(), { keys: "⌥ Z", keywords: "focus hide toolbars" });
    A("present", "Present", "play", () => useAppStore.getState().setPresenting(true), { when: !!docId, keywords: "slides slideshow fullscreen" });
    A("present-first", "Present from the first slide", "play", () => {
      const p = usePagesStore.getState();
      const first = p.pages.find((x) => !x.hidden);
      if (first && first.id !== p.activeId) p.switchPage(first.id);
      useAppStore.getState().setPresenting(true);
    }, { when: !!docId && ps.pages.length > 1, keywords: "slides start beginning" });
    A("xray", "X-ray: what breaks if this goes down?", "eye", () => openXray("impact"), { keys: "⇧ X", keywords: "impact blast radius outage failure dependency what if" });
    A("xray-lens", "X-ray: colour by owner, tech or role", "eye", () => openXray("lens"), { keywords: "lens team ownership filter legend highlight" });
    A("replay", "Replay drawing", "replay", () => void playInkReplay(), { keys: "⇧ R", keywords: "ink timelapse animate strokes" });
    A("history", "Version history", "history", chrome.openHistory, { when: !!docId, keywords: "versions restore snapshots" });
    A("share", "Share…", "share", chrome.openShare, { when: !!docId, keywords: "invite link collaborate embed" });
    A("overview", "Board overview & semantics", "overview", chrome.openOverview, { when: !!docId, keywords: "metadata tags summary" });
    A("rename", "Rename board", "pencil", chrome.rename, { when: !!docId, edit: true, keywords: "title" });
    A("library", "Open library", "board", () => useAppStore.getState().setLibraryOpen(true), { keys: "L", edit: true, keywords: "shapes packs icons stencils" });
    A("shortcuts", "Keyboard shortcuts", "keys", () => useAppStore.getState().setShortcutsOpen(true), { keys: "?", keywords: "help keys" });
    A("page-add", "Add page", "plus", () => usePagesStore.getState().addPage(), { edit: true, when: ps.pages.length > 0, keywords: "new slide" });
    A("page-dup", "Duplicate this page", "copy", () => { const p = usePagesStore.getState(); if (p.activeId) p.duplicatePage(p.activeId); }, { edit: true, when: !!ps.activeId });
    const pageIdx = ps.pages.findIndex((p) => p.id === ps.activeId);
    A("page-next", "Next page", "next", () => { const p = usePagesStore.getState(); const n = p.pages[pageIdx + 1]; if (n) p.switchPage(n.id); }, { when: pageIdx >= 0 && pageIdx < ps.pages.length - 1 });
    A("page-prev", "Previous page", "prev", () => { const p = usePagesStore.getState(); const n = p.pages[pageIdx - 1]; if (n) p.switchPage(n.id); }, { when: pageIdx > 0 });
    A("png", "Export PNG", "export", () => void exportPng("page"), { keywords: "download image raster" });
    A("svg", "Export SVG", "export", () => void exportSvg("page"), { keywords: "download vector" });
    A("gif", "Export animated GIF…", "export", () => useAppStore.getState().setGifExportScope("page"), { keywords: "download animation" });
    A("copy-png", "Copy board as PNG", "copy", () => copyPngToClipboard(), { keys: "⌘ ⇧ C", keywords: "clipboard image" });
    A("deck", "Export deck PNG (one per page)", "export", () => void exportDeckPng(), { when: ps.pages.length > 1, keywords: "slides download" });
    A("json", "Export board file (.json)", "export", () => exportBoardJson(title), { keywords: "download backup" });
    A("mmd", "Export Mermaid (.mmd)", "export", () => exportMermaid(title), { keywords: "download diagram code" });
    A("new-board", "New board", "plus", () => useAppStore.getState().setTplModal(true), { keywords: "create template blank" });
    A("ai-board", "New board with AI", "chat", () => useAppStore.getState().startNewWithAI(), { keywords: "generate describe sketch mermaid" });

    // ---- Tools (the island, same keys) ----
    ISLAND.forEach((t, i) => {
      const editTool = !(t.kind === "mode" && (t.mode === "select" || t.mode === "pan" || t.mode === "laser"));
      if (t.kind === "mode") {
        add({
          id: `tool:${t.mode}`, group: "Tools", label: t.label, keys: keyHint(i).replace(" · ", " "),
          icon: <ModeGlyph mode={t.mode} />, edit: editTool, keywords: "tool",
          run: () => useEditorStore.getState().setTool(t.mode),
        });
      } else {
        add({
          id: `tool:${t.entry.kind}`, group: "Tools", label: t.entry.label, keys: keyHint(i).replace(" · ", " "),
          icon: <MiniGlyph entry={t.entry} mono />, edit: true, keywords: "tool shape draw",
          detail: "Drag on the canvas to draw it",
          run: () => useEditorStore.getState().armDrawTool({ kind: t.entry.kind, init: entryInit(t.entry) }),
        });
      }
    });

    // ---- Pages ----
    ps.pages.forEach((p, i) =>
      add({
        id: `page:${p.id}`, group: "Pages", label: p.name || `Page ${i + 1}`,
        detail: p.id === ps.activeId ? "Current page" : p.hidden ? "Hidden from Present" : `Page ${i + 1}`,
        icon: <Ico name="page" />, keywords: "page slide tab",
        run: () => usePagesStore.getState().switchPage(p.id),
      }),
    );

    // ---- Shapes on the board (every page) ----
    const pageName = new Map(ps.pages.map((p, i) => [p.id, p.name || `Page ${i + 1}`]));
    const seen = new Set<string>();
    const shapeCmd = (n: DiagramNode, pageId: string | null) => {
      if (seen.has(n.id)) return;
      seen.add(n.id);
      add({
        id: `shape:${n.id}`, group: "Shapes", label: nodeLabel(n),
        detail: `${n.kind}${pageId && ps.pages.length > 1 ? ` · ${pageName.get(pageId) ?? ""}` : ""}`,
        icon: <ShapeSwatch n={n} />, keywords: `${n.kind} ${n.meta ? Object.values(n.meta).flat().join(" ") : ""}`,
        run: () => void jumpToNode(pageId, n.id),
      });
    };
    Object.values(ds.nodes).forEach((n) => shapeCmd(n, ps.activeId));
    ps.pages.forEach((p) => {
      if (p.id === ps.activeId) return;
      ps.cache[p.id]?.nodes.forEach((n) => shapeCmd(n, p.id));
    });

    // ---- Library (insert at the centre's nearest free spot) ----
    const insert = (frag: Fragment & { w: number; h: number }) => {
      const d = useDiagramStore.getState();
      const at = findFreeSpot(Object.values(d.nodes), frag.w, frag.h, canvasCenterPoint());
      const { nodeIds } = d.insertFragment(frag, at);
      if (nodeIds.length) d.setDiagramSelection(nodeIds);
    };
    if (!viewer) {
      BUILTIN_PACKS.forEach((pack) =>
        pack.items.forEach((it) =>
          add({
            id: `lib:${pack.id}:${it.id}`, group: "Library", label: it.name, detail: pack.name,
            keywords: `${it.tags.join(" ")} ${pack.name} library`,
            icon: <span className="cmdk-thumb"><LibraryThumb nodes={it.nodes} edges={it.edges} /></span>,
            run: () => insert(it),
          }),
        ),
      );
      useMyShapesStore.getState().shapes.forEach((s) =>
        add({
          id: `lib:mine:${s.id}`, group: "Library", label: s.name, detail: "My library",
          keywords: "my library saved",
          icon: <span className="cmdk-thumb"><LibraryThumb nodes={s.nodes} edges={s.edges} /></span>,
          run: () => insert(s),
        }),
      );
    }

    // ---- Recent boards ----
    recentBoards()
      .filter((b) => b.id !== docId)
      .slice(0, 12)
      .forEach((b) =>
        add({
          id: `board:${b.id}`, group: "Boards", label: b.name || "Untitled board",
          detail: `Opened ${new Date(b.at).toLocaleDateString()}`,
          icon: <Ico name="board" />, keywords: "board open recent",
          run: async () => {
            const e = useEditorStore.getState();
            if (e.docId && e.myRole !== "viewer" && e.dirty) await e.save({ quiet: true });
            useAppStore.getState().openInEditor(b.id);
          },
        }),
      );
    return out;
    // Snapshot per opening: the palette remounts each time it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

const PREFIX: Record<string, { groups: Group[]; label: string }> = {
  ">": { groups: ["Actions", "Tools"], label: "Commands" },
  "@": { groups: ["Shapes"], label: "Shapes on this board" },
  "#": { groups: ["Pages"], label: "Pages" },
  "+": { groups: ["Library"], label: "Library" },
};

interface Row { cmd: Command; group: Group; hits: number[]; score: number }

function search(commands: Command[], raw: string, recent: string[]): Row[] {
  const pre = PREFIX[raw[0]];
  const q = pre ? raw.slice(1) : raw;
  const pool = pre ? commands.filter((c) => pre.groups.includes(c.group)) : commands;
  if (!q.trim()) {
    if (pre) return pool.slice(0, MAX_RESULTS).map((cmd) => ({ cmd, group: cmd.group, hits: [], score: 0 }));
    // Empty query: recents, then a curated start — never the whole library.
    const byId = new Map(commands.map((c) => [c.id, c]));
    const rows: Row[] = recent.flatMap((id) => {
      const c = byId.get(id);
      return c ? [{ cmd: c, group: "Recent" as Group, hits: [], score: 0 }] : [];
    });
    const shown = new Set(rows.map((r) => r.cmd.id));
    const take = (g: Group, n: number) =>
      commands.filter((c) => c.group === g && !shown.has(c.id)).slice(0, n)
        .forEach((cmd) => rows.push({ cmd, group: g, hits: [], score: 0 }));
    take("Actions", 8);
    take("Tools", 12);
    take("Pages", 8);
    take("Boards", 5);
    return rows;
  }
  const rows: Row[] = [];
  for (const cmd of pool) {
    const m = fuzzyMatch(q, cmd.label, `${cmd.keywords ?? ""} ${cmd.detail ?? ""}`);
    if (m) rows.push({ cmd, group: cmd.group, hits: m.hits, score: m.score + (recent.includes(cmd.id) ? 6 : 0) });
  }
  rows.sort((a, b) => b.score - a.score);
  const top = rows.slice(0, MAX_RESULTS);
  // Group, ordering groups by their best hit (the top result stays first).
  const best = new Map<Group, number>();
  top.forEach((r) => best.set(r.group, Math.max(best.get(r.group) ?? -Infinity, r.score)));
  return top.sort((a, b) =>
    a.group === b.group ? b.score - a.score : (best.get(b.group)! - best.get(a.group)!) || GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group),
  );
}

function PaletteDialog({ chrome }: { chrome: PaletteChrome }) {
  const close = () => useAppStore.getState().setPaletteOpen(false);
  const commands = useCommands(chrome);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const recent = useMemo(loadRecent, []);
  const rows = useMemo(() => search(commands, query, recent), [commands, query, recent]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    returnFocus.current = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    if (!useEditorStore.getState().docs.length) void useEditorStore.getState().refreshDocs();
    return () => {
      // Back to whatever had focus (the ☰ button, the canvas…) unless the
      // command already moved focus somewhere meaningful.
      const r = returnFocus.current;
      if (r && r.isConnected && (document.activeElement === document.body || !document.activeElement)) r.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-idx="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, rows]);

  const runRow = (r: Row | undefined) => {
    if (!r) return;
    pushRecent(r.cmd.id);
    close();
    // Next frame: dialogs a command opens (share, history…) take focus cleanly
    // once the palette — and its focus restore — are gone.
    requestAnimationFrame(() => r.cmd.run());
  };

  const onKey = (e: React.KeyboardEvent) => {
    const n = rows.length;
    if (e.key === "ArrowDown") { e.preventDefault(); if (n) setActive((a) => (a + 1) % n); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (n) setActive((a) => (a - 1 + n) % n); }
    else if (e.key === "PageDown") { e.preventDefault(); if (n) setActive((a) => Math.min(n - 1, a + 8)); }
    else if (e.key === "PageUp") { e.preventDefault(); if (n) setActive((a) => Math.max(0, a - 8)); }
    else if ((e.metaKey || e.ctrlKey) && (e.key === "Home" || e.key === "End")) { e.preventDefault(); if (n) setActive(e.key === "Home" ? 0 : n - 1); }
    else if (e.key === "Enter") { e.preventDefault(); if (!e.nativeEvent.isComposing) runRow(rows[active]); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === "Tab") e.preventDefault(); // the input is the dialog's only stop
  };

  const pre = PREFIX[query[0]];
  const activeId = rows[active] ? `cmdk-opt-${active}` : undefined;
  let lastGroup: Group | null = null;
  return (
    <div className="cmdk-backdrop" onPointerDown={close}>
      <div className="cmdk" role="dialog" aria-modal="true" aria-label="Command palette" onPointerDown={(e) => e.stopPropagation()}>
        <div className="cmdk-head">
          <svg className="cmdk-search-ico" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            <path d="M10.6 4.6 C14 4.5, 16.6 7.1, 16.5 10.5 C16.4 13.9, 13.9 16.4, 10.5 16.4 C7.1 16.3, 4.6 13.8, 4.7 10.4 C4.8 7.1, 7.3 4.7, 10.6 4.6 Z M15 15 L19.6 19.6" />
          </svg>
          {pre && <span className="cmdk-scope">{pre.label}</span>}
          <input
            ref={inputRef}
            className="cmdk-input"
            role="combobox"
            aria-expanded="true"
            aria-controls="cmdk-list"
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            aria-label="Search commands, shapes, pages, library and boards"
            placeholder="Search actions, tools, shapes, pages…"
            spellCheck={false}
            autoComplete="off"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
          />
          <kbd className="cmdk-esc" aria-hidden="true">esc</kbd>
        </div>
        <svg className="cmdk-rule" viewBox="0 0 600 6" preserveAspectRatio="none" aria-hidden="true">
          <path d="M2 3.4 C90 1.6, 180 4.6, 300 3 C420 1.6, 510 4.4, 598 2.6" />
        </svg>
        <div ref={listRef} id="cmdk-list" className="cmdk-list" role="listbox" aria-label="Results">
          {rows.length === 0 && (
            <div className="cmdk-empty" role="presentation">
              <svg viewBox="0 0 64 40" width="64" height="40" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
                <path d="M6 30 C14 22, 20 34, 30 24 C38 16, 44 30, 58 12" strokeDasharray="3 5" />
                <path d="M52 8 C55 7.6, 58 9, 58.4 12 C55 12.4, 53 11, 52 8 Z" />
              </svg>
              Nothing matches “{query.replace(/^[>@#+]/, "")}”
            </div>
          )}
          {rows.map((r, i) => {
            const head = r.group !== lastGroup ? r.group : null;
            lastGroup = r.group;
            return (
              <div key={`${r.group}:${r.cmd.id}`} role="presentation">
                {head && <div className="cmdk-group" role="presentation">{head}</div>}
                <div
                  id={`cmdk-opt-${i}`}
                  data-idx={i}
                  role="option"
                  aria-selected={i === active}
                  className={`cmdk-row${i === active ? " active" : ""}`}
                  onPointerMove={() => i !== active && setActive(i)}
                  onClick={() => runRow(r)}
                >
                  <span className="cmdk-ico">{r.cmd.icon}</span>
                  <span className="cmdk-text">
                    <span className="cmdk-label">
                      {highlightRuns(r.cmd.label, r.hits).map((run, k) =>
                        run.on ? <mark key={k}>{run.text}</mark> : <span key={k}>{run.text}</span>,
                      )}
                    </span>
                    {r.cmd.detail && <span className="cmdk-detail">{r.cmd.detail}</span>}
                  </span>
                  {r.cmd.keys && (
                    <span className="cmdk-keys" aria-label={`Shortcut ${r.cmd.keys}`}>
                      {r.cmd.keys.split(" ").map((k, j) => <kbd key={j}>{k}</kbd>)}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="cmdk-foot" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
          <span><kbd>↵</kbd> run</span>
          <span className="cmdk-prefixes"><b>&gt;</b> commands <b>@</b> shapes <b>#</b> pages <b>+</b> library</span>
        </div>
        <div className="cmdk-sr" aria-live="polite">{rows.length} {rows.length === 1 ? "result" : "results"}</div>
      </div>
    </div>
  );
}

/**
 * Mount once inside the editor chrome. Owns the ⌘K / Ctrl+K listener (capture
 * phase — see the header) and renders the dialog while open.
 */
export function CommandPalette(chrome: PaletteChrome) {
  const open = useAppStore((s) => s.paletteOpen);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.code !== "KeyK") return;
      const app = useAppStore.getState();
      if (app.presenting || app.embedMode) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      app.setPaletteOpen(!app.paletteOpen);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return open ? <PaletteDialog chrome={chrome} /> : null;
}
