/**
 * features/editor/ContextMenu — right-click menu on diagram objects.
 *
 * Right-click a node/edge (or a multi-selection) →
 *   ✦ Enrich with AI   — inline prompt applied ONLY to the selected ids
 *   ✦ Smart group      — semantic auto-grouping of the whole board
 *   ⬆/⬇ Front / Back   — z-order among diagram nodes
 *   ✕ Delete           — delete the selection
 * All AI actions ride the same non-blocking chat queue (per-board session).
 */
import { groupSelected, groupState, ungroupSelected } from "../../state/grouping";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useEditorStore } from "../../state/editorStore";
import { useAppStore } from "../../state/appStore";
import { useDiagramStore } from "../../state/diagramStore";
import { askClaudeEditSelection, askClaudeGroupBy } from "./claudeEdit";
import { useExport } from "../toolbar/useExport";

export interface CtxMenuState {
  x: number;
  y: number;
  ids: string[];
}

export function ContextMenu({
  menu,
  onClose,
}: {
  menu: CtxMenuState;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const viewer = useEditorStore((s) => s.myRole === "viewer");
  const popRef = useRef<HTMLDivElement>(null);
  // Opened at the raw pointer position, a 280px menu used to hang off the
  // right/bottom edge (and off a 390px phone almost always). Measure, then
  // flip/clamp into the viewport before paint.
  const [pos, setPos] = useState({ left: menu.x, top: menu.y, maxHeight: undefined as number | undefined });
  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const m = 8;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = menu.x, top = menu.y;
    if (left + r.width > vw - m) left = Math.max(m, menu.x - r.width);
    if (left + r.width > vw - m) left = Math.max(m, vw - m - r.width);
    if (top + r.height > vh - m) top = Math.max(m, menu.y - r.height);
    if (top + r.height > vh - m) top = Math.max(m, vh - m - r.height);
    setPos({ left, top, maxHeight: vh - m * 2 });
    // viewers have no prompt input — give the first row focus for keyboard use
    if (viewer) el.querySelector<HTMLElement>(".menu-row")?.focus();
  }, [menu.x, menu.y, viewer]);

  /** Esc closes; ↑/↓ walk the rows (the AI prompt keeps its own keys). */
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); return; }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = [...(popRef.current?.querySelectorAll<HTMLElement>(".menu-row") ?? [])];
    if (!rows.length) return;
    e.preventDefault();
    const i = rows.indexOf(document.activeElement as HTMLElement);
    const next = e.key === "ArrowDown" ? (i + 1) % rows.length : i <= 0 ? rows.length - 1 : i - 1;
    rows[next].focus();
  };
  const { exportPng, exportSvg } = useExport();
  const nodes = useDiagramStore((s) => s.nodes);
  const edges = useDiagramStore((s) => s.edges);
  const nodeIds = menu.ids.filter((id) => nodes[id]);
  const grp = groupState(nodes, menu.ids);
  // Exactly one edge selected → offer "add a connected shape" at either end.
  const soleEdgeId = menu.ids.length === 1 && edges[menu.ids[0]] ? menu.ids[0] : null;

  const addShape = (which: "source" | "target") => {
    if (!soleEdgeId) return;
    const id = useDiagramStore.getState().addNodeFromEdge(soleEdgeId, which);
    if (id) useDiagramStore.getState().setDiagramSelection([id]);
    onClose();
  };

  const enrich = () => {
    if (!prompt.trim()) return;
    useAppStore.getState().setRightTab("claude");
    askClaudeEditSelection(prompt, menu.ids);
    onClose();
  };
  const groupBy = () => {
    useAppStore.getState().setRightTab("claude");
    askClaudeGroupBy();
    onClose();
  };
  const front = () => {
    useDiagramStore.getState().bringNodesToFront(nodeIds);
    onClose();
  };
  const back = () => {
    useDiagramStore.getState().sendNodesToBack(nodeIds);
    onClose();
  };
  const copy = () => {
    const ds = useDiagramStore.getState();
    ds.setDiagramSelection(menu.ids);
    ds.copySelection();
    onClose();
  };
  const duplicate = () => {
    const ds = useDiagramStore.getState();
    ds.setDiagramSelection(menu.ids);
    ds.duplicateSelection();
    onClose();
  };
  const remove = () => {
    useDiagramStore.getState().setDiagramSelection(menu.ids);
    useDiagramStore.getState().deleteSelectedDiagram();
    onClose();
  };

  return (
    <>
      <div className="menu-backdrop" style={{ zIndex: 95 }} onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
      <div
        ref={popRef}
        className="menu-pop ctx-menu"
        role="group"
        aria-label="Selection actions"
        style={{ left: pos.left, top: pos.top, right: "auto", position: "fixed", zIndex: 96, width: 280, maxWidth: "calc(100vw - 16px)", maxHeight: pos.maxHeight, overflowY: "auto" }}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={onKeyDown}
      >
        <div className="menu-body">
          {/* Viewers only get the read-only actions (copy, export) — every
              edit here would be refused on save anyway. */}
          {!viewer && (
            <div style={{ padding: "6px 8px 8px" }}>
              <div className="props-label" style={{ marginBottom: 6 }}>
                ✦ Enrich {menu.ids.length} object(s) with AI
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="text-input"
                  style={{ flex: 1, fontSize: 12 }}
                  autoFocus
                  aria-label="Describe the change for the AI"
                  placeholder="e.g.: change color to orange, add an icon, rename it…"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") enrich(); }}
                />
                <button className="chat-send" style={{ width: 32, height: 32 }} aria-label="Send to AI" onClick={enrich}>↑</button>
              </div>
            </div>
          )}
          {!viewer && <Row icon="✦" label="Smart group (whole board)" onClick={groupBy} />}
          {!viewer && soleEdgeId && (
            <>
              <Row icon={<Dd d="M12 5 V19 M5 12 H19" />} label="Add shape at arrow tip" onClick={() => addShape("target")} />
              <Row icon={<Dd d="M12 5 V19 M5 12 H19" />} label="Add shape at arrow start" onClick={() => addShape("source")} />
            </>
          )}
          {!viewer && grp.canGroup && <Row icon={<Dd d="M4.4 4.6 H8 M16 4.6 H19.6 V8 M19.6 16 V19.4 H16 M8 19.4 H4.4 V16 M4.4 8 V4.6 M8 8 H16 V16 H8 Z" />} label="Group" kbd="⌘G" onClick={() => { groupSelected(); onClose(); }} />}
          {!viewer && grp.canUngroup && <Row icon={<Dd d="M4.4 4.6 H10 V10 H4.4 Z M14 14 H19.6 V19.4 H14 Z" />} label="Ungroup" kbd="⌘⇧G" onClick={() => { ungroupSelected(); onClose(); }} />}
          <Row icon={<Dd d="M9 9 H18.6 V18.9 H9.1 Z M15 8.8 V5.2 H5.3 V15 H8.9" />} label="Copy" kbd="⌘C" onClick={copy} />
          {!viewer && <Row icon={<Dd d="M9 9 H18.6 V18.9 H9.1 Z M15 8.8 V5.2 H5.3 V15 H8.9 M13.8 11.6 V16.4 M11.4 14 H16.2" />} label="Duplicate" kbd="⌘D" onClick={duplicate} />}
          {!viewer && nodeIds.length > 0 && (
            <>
              <Row icon={<Dd d="M12 19 V6 M7 10.6 L12 5.4 L17 10.6" />} label="Bring to front" onClick={front} />
              <Row icon={<Dd d="M12 5 V18 M7 13.4 L12 18.6 L17 13.4" />} label="Send to back" onClick={back} />
            </>
          )}
          {/* Export just the selection — rare enough to live here (and in the
              ☰ Export menu's "Selection" scope), not as canvas chips. */}
          <Row icon={<Dd d="M12 4.8 V15 M8 11.3 L12 15.2 L16 11.2 M5 15 V18.7 H19 V14.9" />} label="Export selection PNG" onClick={() => { exportPng("selection"); onClose(); }} />
          <Row icon={<Dd d="M12 4.8 V15 M8 11.3 L12 15.2 L16 11.2 M5 15 V18.7 H19 V14.9" />} label="Export selection SVG" onClick={() => { exportSvg("selection"); onClose(); }} />
          <Row icon={<Dd d="M12 4.8 V15 M8 11.3 L12 15.2 L16 11.2 M5 15 V18.7 H19 V14.9" />} label="Export selection GIF…" onClick={() => { useAppStore.getState().setGifExportScope("selection"); onClose(); }} />
          {!viewer && <Row danger icon={<Dd d="M6 6 L18 18 M18 6 L6 18" />} label="Delete" kbd="Del" onClick={remove} />}
        </div>
      </div>
    </>
  );
}

/** Tiny doodle line icon (repo rule: no emoji pictograms in product UI). */
function Dd({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function Row({ icon, label, kbd, onClick, danger }: { icon: ReactNode; label: string; kbd?: string; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" className={`menu-row${danger ? " danger" : ""}`} onClick={onClick}>
      <span className="ico">{icon}</span><span style={{ flex: 1 }}>{label}</span>
      {kbd && <span className="muted" style={{ fontSize: 11 }}>{kbd}</span>}
    </button>
  );
}
