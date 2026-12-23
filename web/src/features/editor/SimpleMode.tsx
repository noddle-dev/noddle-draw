/**
 * features/editor/SimpleMode — the editor chrome (the only one since the Full
 * docked layout was retired; the name and `.editor.simple` CSS stayed).
 *
 * Excalidraw-style spatial hierarchy over the UNCHANGED canvas engine:
 *   • top-left     — ☰ File menu island (board, export, view, present…)
 *                    + renamable board title (view-only tag)
 *                    + the quiet board-semantics trigger (SemanticPopover);
 *   • top-center   — floating tool island: the essential shapes (click to add,
 *                    drag to place — same startShapeDrag as the full palette)
 *                    plus the Library browser (L) and ⋯ which opens the
 *                    full Shapes/Layers panel floating;
 *   • top-right    — presence avatars, comment tool, Share, and a toggle for
 *                    the floating Properties/AI panel;
 *   • bottom-left  — zoom island (−/%/+, % fits) + undo/redo island. The
 *                    canvas's own bottom-right zoom widget is CSS-hidden.
 * EditorScreen mounts this over the canvas (never in embeds/present mode).
 */
import { ZOOM_BUTTON_STEP } from "../../editor-core";
import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../../state/appStore";
import { useEditorStore } from "../../state/editorStore";
import { useDiagramHistory } from "../../state/diagramHistory";
import { broadcastName, onCollabName } from "../../state/collabStore";
import { api } from "../../shared/api/client";
import { MiniGlyph } from "../diagram";
import { CommentGlyph, ISLAND, LibraryGlyph, LockGlyph, MODE_TITLES, ModeGlyph, TOOL_KEYS, cornerKey, keyHint } from "./toolIsland";
import { Icon } from "../../shared/ui";
import { entryInit, LeftPanel } from "./LeftPanel";
import { useDiagramStore } from "../../state/diagramStore";
import { useCommentsStore } from "../../state/commentsStore";
import { ShareDialog } from "./ShareDialog";
import { TemplatesModal } from "../templates/TemplatesModal";
import { Presence } from "./Presence";
import { DrawStylePanel } from "./DrawStylePanel";
import { SimpleFileMenu } from "./SimpleFileMenu";
import { HistoryPanel } from "./HistoryPanel";
import { RightPanel } from "./RightPanel";
import { LibraryPanel } from "../library";
import { copyPngToClipboard } from "../toolbar/useExport";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { SemanticTrigger } from "./SemanticPopover";
import { CommandPalette } from "./CommandPalette";
import { Minimap } from "./Minimap";

export function SimpleChrome() {
  const zenMode = useAppStore((s) => s.zenMode);
  const docId = useEditorStore((s) => s.docId);
  const docName = useEditorStore((s) => s.docName);
  const myRole = useEditorStore((s) => s.myRole);
  const tplModalOpen = useAppStore((s) => s.tplModalOpen);
  const undo = useEditorStore((s) => s.undo);
  const redo = useEditorStore((s) => s.redo);
  const cam = useEditorStore((s) => s.cam);
  const zoomBy = useEditorStore((s) => s.zoomBy);
  const fitToView = useEditorStore((s) => s.fitToView);
  // Undo/redo availability spans BOTH histories (SVG content + diagram layer).
  const tool = useEditorStore((s) => s.tool);
  const drawSpec = useEditorStore((s) => s.drawSpec);
  const toolLocked = useEditorStore((s) => s.toolLocked);
  const hasDiagramSelection = useDiagramStore((s) =>
    s.diagramSelection.some((id) => s.nodes[id] || s.edges[id]),
  );
  const svgCanUndo = useEditorStore((s) => s.canUndo);
  const svgCanRedo = useEditorStore((s) => s.canRedo);
  const diaCanUndo = useDiagramHistory((s) => s.canUndo);
  const diaCanRedo = useDiagramHistory((s) => s.canRedo);
  const canUndo = svgCanUndo || diaCanUndo;
  const canRedo = svgCanRedo || diaCanRedo;

  const [menuOpen, setMenuOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Board overview & semantics popover — lifted so the ☰ menu can open it too.
  const [semOpen, setSemOpen] = useState(false);
  const [shapesOpen, setShapesOpen] = useState(false);
  const panelOpen = useAppStore((s) => s.simplePanelOpen);
  const setPanelOpen = useAppStore((s) => s.setSimplePanelOpen);
  const libraryOpen = useAppStore((s) => s.libraryOpen);
  const setLibraryOpen = useAppStore((s) => s.setLibraryOpen);
  // Comment tool — armed → the next canvas click drops a pin (Esc cancels).
  const commentMode = useCommentsStore((s) => s.commentMode);
  const openThreads = useCommentsStore(
    (s) => s.comments.filter((c) => !c.parent_id && !c.resolved).length,
  );

  // Excalidraw-style tool shortcuts: 1 = select cursor, 5/A = draw-arrow mode,
  // other digits add that island shape at the canvas center (R/O/D/N/S letter
  // alternates). Yields to (a) typing in any field, (b) modifier chords, and
  // (c) the canvas's type-to-edit — with exactly ONE node selected a printable
  // key renames it (Canvas.tsx), so a digit must NOT spawn another shape then.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const a = document.activeElement as HTMLElement | null;
      if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable)) return;
      const meta = e.metaKey || e.ctrlKey;
      if (meta && e.shiftKey && !e.altKey && e.code === "KeyC") {
        // ⌘⇧C — copy selection (or board) to the clipboard as a PNG.
        e.preventDefault();
        copyPngToClipboard();
        return;
      }
      if (e.altKey && !meta && e.code === "KeyZ") {
        // ⌥Z — Zen mode: chrome away, just the board.
        e.preventDefault();
        useAppStore.getState().toggleZen();
        return;
      }
      if (e.altKey && !meta && !e.shiftKey && e.code === "KeyM") {
        // ⌥M — minimap on/off (e.code: ⌥ remaps e.key on macOS).
        e.preventDefault();
        const app = useAppStore.getState();
        app.setMinimapOpen(!app.minimapOpen);
        return;
      }
      if (meta || e.altKey) return;
      if (e.key === "?") {
        e.preventDefault();
        const app = useAppStore.getState();
        app.setShortcutsOpen(!app.shortcutsOpen);
        return;
      }
      // ⇧+letter belongs to the canvas (⇧H/⇧V flip) — never a tool switch.
      if (e.shiftKey && /^[a-z]$/i.test(e.key)) return;
      if (e.key === "q" || e.key === "Q") {
        // Excalidraw tool lock — like the digits, never yields to type-to-edit.
        e.preventDefault();
        const ed = useEditorStore.getState();
        const locked = !ed.toolLocked;
        ed.setToolLocked(locked);
        ed.setStatus(locked ? "Tool locked — stays armed after each draw (Q)." : "Tool unlocked.", "ok");
        return;
      }
      if (e.key === "l" || e.key === "L") {
        // Library browser — a tool key like Q, so it never yields to
        // type-to-edit (Canvas.tsx excludes it too).
        e.preventDefault();
        const app = useAppStore.getState();
        app.setLibraryOpen(!app.libraryOpen);
        return;
      }
      const ds = useDiagramStore.getState();
      // Letters yield to type-to-edit on a selected node (renaming). DIGITS
      // never do — they are the advertised tool keys and must keep working
      // right after an add leaves the new shape selected (Canvas.tsx skips
      // its type-to-edit for simple-mode digits for the same reason).
      const isDigit = /^[0-9]$/.test(e.key);
      if (!isDigit && ds.diagramSelection.length === 1 && ds.nodes[ds.diagramSelection[0]]) return;
      const idx = TOOL_KEYS[e.key.toLowerCase()];
      if (idx === undefined) return;
      e.preventDefault();
      const t = ISLAND[idx];
      if (t.kind === "mode") useEditorStore.getState().setTool(t.mode);
      // Shape keys ARM the draw tool (Excalidraw): next drag on the canvas
      // sizes the shape A→B, a click draws nothing. A finished draw drops
      // back to Select unless the tool lock (Q) is on — same contract as the
      // arrow tool; Esc / Select disarms either way.
      else useEditorStore.getState().armDrawTool({ kind: t.entry.kind, init: entryInit(t.entry) });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Esc closes the floating Properties/AI panel — unless focus is in a field
  // (the chat composer / inspector inputs own their Esc).
  useEffect(() => {
    if (!panelOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const a = document.activeElement as HTMLElement | null;
      if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable)) return;
      setPanelOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panelOpen, setPanelOpen]);

  // Same Esc rule for the Library (its search field handles its own Esc:
  // first clears the query, second closes).
  useEffect(() => {
    if (!libraryOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const a = document.activeElement as HTMLElement | null;
      if (a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable)) return;
      setLibraryOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [libraryOpen, setLibraryOpen]);

  // Leaving the editor (or entering Present) with a draw/arrow tool armed
  // would strand a crosshair cursor with no visible mode button — reset to
  // select on unmount.
  useEffect(
    () => () => {
      const t = useEditorStore.getState().tool;
      if (t !== "select" && t !== "pan") useEditorStore.getState().setTool("select");
    },
    [],
  );

  // Live renames from collaborators — update the local title only (no PATCH:
  // the peer who renamed already persisted it).
  useEffect(() => {
    onCollabName((name) => {
      useEditorStore.setState({ docName: "· " + name });
      void useEditorStore.getState().refreshDocs();
    });
    return () => onCollabName(null);
  }, [docId]);

  const title = docName.replace(/^·\s*/, "") || "Untitled board";
  // Browser tab: just the board, then the product — short enough to read in
  // a crowded tab strip (it used to be the long marketing tagline).
  useEffect(() => {
    document.title = `${title} · Noddle`;
    return () => {
      document.title = "noddle draw";
    };
  }, [title]);
  const canSave = !!docId && myRole !== "viewer";

  // Inline rename: click → input, Enter or blur commits via PATCH (+ live
  // broadcast), Esc cancels; viewers can't.
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(title);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const beginRename = () => {
    if (!canSave) return;
    setDraftName(title);
    setEditingName(true);
  };
  useEffect(() => {
    if (editingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [editingName]);
  const commitRename = async () => {
    if (!editingName) return; // Enter already committed; this is the blur
    setEditingName(false);
    const name = draftName.trim();
    if (!docId || !name || name === title) return;
    try {
      await api.patchDoc(docId, { name });
      useEditorStore.setState({ docName: "· " + name });
      broadcastName(name);
      await useEditorStore.getState().refreshDocs();
    } catch {
      useEditorStore.getState().setStatus("Couldn't rename the board.", "error");
    }
  };

  // The palette's chrome hooks: zen hides the panels these open, so leave it.
  const leaveZen = () => { if (useAppStore.getState().zenMode) useAppStore.getState().toggleZen(); };
  const palette = (
    <CommandPalette
      openHistory={() => { leaveZen(); setHistoryOpen(true); }}
      openShare={() => { leaveZen(); setShareOpen(true); }}
      openOverview={() => { leaveZen(); setSemOpen(true); }}
      rename={() => { leaveZen(); beginRename(); }}
    />
  );

  if (zenMode) {
    return (
      <>
        <button
          type="button"
          className="simple-island simple-zen-exit"
          title="Exit zen mode (⌥Z)"
          onClick={() => useAppStore.getState().toggleZen()}
        >
          Exit zen mode
        </button>
        <ShortcutsDialog />
        {palette}
      </>
    );
  }

  return (
    <>
      <ShortcutsDialog />
      {palette}
      {/* ---- top-left: menu + title ---- */}
      <div className="simple-top-left">
        <div className="simple-menu-anchor" style={{ position: "relative" }}>
          {/* version history pops from the same corner as the menu it came from */}
          {historyOpen && docId && <HistoryPanel docId={docId} onClose={() => setHistoryOpen(false)} />}
          <button
            className="simple-island simple-sq"
            title="Menu"
            aria-label="Menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
          >
            ☰
          </button>
          {menuOpen && (
            <>
              <div className="menu-backdrop" onClick={() => setMenuOpen(false)} />
              {/* Disclosure pattern (not an ARIA menu): a plain list of native
                  buttons — Tab/Enter/Space work without arrow-key management,
                  so no role="menu"/menuitem and no aria-haspopup. */}
              <div
                className="menu-pop simple-menu"
                onKeyDown={(e) => {
                  if (e.key === "Escape") setMenuOpen(false);
                }}
              >
                <SimpleFileMenu
                  title={title}
                  canSave={canSave}
                  onClose={() => setMenuOpen(false)}
                  onRename={beginRename}
                  onShare={() => setShareOpen(true)}
                  onGif={(scope) => useAppStore.getState().setGifExportScope(scope)}
                  onHistory={() => setHistoryOpen(true)}
                  onOverview={() => setSemOpen(true)}
                />
              </div>
            </>
          )}
        </div>
        {editingName ? (
          <input
            ref={nameInputRef}
            className="simple-island simple-title simple-title-input"
            value={draftName}
            aria-label="Board name"
            onChange={(e) => setDraftName(e.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitRename();
              else if (e.key === "Escape") setEditingName(false);
            }}
          />
        ) : (
          <button
            type="button"
            className={`simple-island simple-title${canSave ? " renamable" : ""}`}
            title={canSave ? "Click to rename" : title}
            onClick={beginRename}
          >
            {title}
            {myRole === "viewer" && <span className="simple-viewer"> · view only</span>}
          </button>
        )}
        {/* Quiet board semantics (summary/category/tags) — metadata only,
            never drawn on the canvas. */}
        {docId && <SemanticTrigger readOnly={myRole === "viewer"} open={semOpen} onOpenChange={setSemOpen} />}
      </div>

      {/* Excalidraw-style tool hint under the island (eraser only) */}
      {tool === "eraser" && (
        <div className="simple-tool-hint" aria-live="polite">
          Hold <kbd>⌥ Option</kbd> to revert the elements marked for deletion
        </div>
      )}

      {/* ---- top-center: tool island ---- */}
      <div className="simple-island simple-tools">
        <button
          className={`simple-tool${toolLocked ? " active" : ""}`}
          title={toolLocked ? "Tool locked — stays armed after each draw (Q)" : "Keep the tool armed after drawing (Q)"}
          aria-label="Lock tool — keyboard Q"
          aria-pressed={toolLocked}
          onClick={() => useEditorStore.getState().setToolLocked(!toolLocked)}
        >
          <LockGlyph locked={toolLocked} />
        </button>
        <span className="simple-sep" />
        {ISLAND.map((t, i) =>
          t.kind === "mode" ? (
            <button
              key={`mode:${t.mode}`}
              className={`simple-tool${tool === t.mode ? " active" : ""}`}
              title={`${t.label} (${keyHint(i)}) — ${MODE_TITLES[t.mode]}`}
              aria-label={`${t.label} — keyboard ${keyHint(i)}`}
              aria-pressed={tool === t.mode}
              onClick={() => useEditorStore.getState().setTool(t.mode)}
            >
              <ModeGlyph mode={t.mode} />
              <span className="simple-tool-key" aria-hidden="true">{cornerKey(i)}</span>
            </button>
          ) : (
            <button
              key={`${t.entry.kind}:${t.entry.label}`}
              className={`simple-tool${tool === "draw" && drawSpec?.kind === t.entry.kind ? " active" : ""}`}
              title={`${t.entry.label} (${keyHint(i)}) — then drag on the canvas to draw it at that size`}
              aria-label={`${t.entry.label} — keyboard ${keyHint(i)}`}
              aria-pressed={tool === "draw" && drawSpec?.kind === t.entry.kind}
              onClick={() =>
                useEditorStore.getState().armDrawTool({ kind: t.entry.kind, init: entryInit(t.entry) })
              }
            >
              <span className="simple-tool-glyph">
                <MiniGlyph entry={t.entry} mono />
              </span>
              <span className="simple-tool-key" aria-hidden="true">{cornerKey(i)}</span>
            </button>
          ),
        )}
        <span className="simple-sep" />
        <button
          className={`simple-tool${libraryOpen ? " active" : ""}`}
          title="Library (L)"
          aria-label="Library — keyboard L"
          aria-expanded={libraryOpen}
          onClick={() => setLibraryOpen(!libraryOpen)}
        >
          <LibraryGlyph />
        </button>
        <button
          className={`simple-tool simple-more${shapesOpen ? " active" : ""}`}
          title="All shapes & layers"
          aria-label="All shapes and layers"
          aria-expanded={shapesOpen}
          onClick={() => setShapesOpen((v) => !v)}
        >
          ⋯
        </button>
      </div>

      {/* ---- top-right: presence + comment tool + share + panel toggle ---- */}
      <div className="simple-top-right">
        <Presence />
        <button
          className={`simple-island simple-sq simple-comment${commentMode ? " active" : ""}`}
          disabled={!docId}
          title={
            commentMode
              ? "Picking a spot — click the board to pin the comment (Esc to cancel)"
              : "Add a comment (show/hide comments in ☰ → View)"
          }
          aria-label="Add a comment"
          aria-pressed={commentMode}
          onClick={() => useCommentsStore.getState().setCommentMode(!commentMode)}
        >
          <CommentGlyph />
          {openThreads > 0 && <span className="count">{openThreads}</span>}
        </button>
        <button
          className="btn btn-primary"
          disabled={!docId}
          title={docId ? "Share to co-edit" : "Board isn't attached to a document"}
          onClick={() => setShareOpen(true)}
        >
          <Icon name="share" size={15} /> Share
        </button>
        <button
          className={`simple-island simple-sq${panelOpen ? " active" : ""}`}
          title="Properties & AI-Noddle panel"
          aria-label="Properties and AI panel"
          aria-expanded={panelOpen}
          onClick={() => setPanelOpen(!panelOpen)}
        >
          ◧
        </button>
      </div>

      {/* ---- bottom-left, above the zoom row: the minimap (CSS hides it on small screens) ---- */}
      <Minimap />

      {/* ---- bottom-left: zoom + undo/redo islands ---- */}
      <div className="simple-bottom-left">
        <div className="simple-island simple-zoom">
          <button title="Zoom out" aria-label="Zoom out" onClick={() => zoomBy(1 / ZOOM_BUTTON_STEP)}>−</button>
          <button className="pct" title="Fit to view" aria-label="Fit to view" onClick={fitToView}>
            {Math.round(cam.z * 100)}%
          </button>
          <button title="Zoom in" aria-label="Zoom in" onClick={() => zoomBy(ZOOM_BUTTON_STEP)}>+</button>
        </div>
        <div className="simple-island simple-zoom">
          <button title="Undo (⌘Z)" aria-label="Undo" disabled={!canUndo} onClick={undo}>↶</button>
          <button title="Redo (⌘⇧Z)" aria-label="Redo" disabled={!canRedo} onClick={redo}>↷</button>
        </div>
      </div>

      {/* ---- Excalidraw-style style panel: LEFT, while the draw tool is armed
           OR a shape is selected — the simple stand-in for full Properties
           (the full Shapes/Layers panel wins the slot when it's open) ---- */}
      {(tool === "draw" || tool === "pen" || hasDiagramSelection) && !shapesOpen && <DrawStylePanel />}

      {/* ---- floating panels (CSS repositions .ed-panel under .editor.simple) ---- */}
      {shapesOpen && <LeftPanel />}
      {panelOpen && <RightPanel />}
      {libraryOpen && <LibraryPanel />}

      {shareOpen && docId && (
        <ShareDialog docId={docId} title={title} onClose={() => setShareOpen(false)} />
      )}
      {/* ☰ → Board → Templates… opens the picker */}
      {tplModalOpen && <TemplatesModal />}
    </>
  );
}
