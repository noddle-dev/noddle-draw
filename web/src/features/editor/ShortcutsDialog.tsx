/**
 * features/editor/ShortcutsDialog — the "?" keyboard-shortcuts sheet
 * (Excalidraw help dialog). Pure presentation. The rows must agree with the
 * key handlers. The handlers are in features/canvas/Canvas.tsx,
 * features/editor/SimpleMode.tsx, features/editor/PresentHud.tsx (present
 * mode), and the label editors features/diagram/nodeTextEdit.ts and
 * features/diagram/edgeLabelEdit.ts.
 */
import { useEffect, useRef } from "react";
import { useAppStore } from "../../state/appStore";

const GROUPS: { title: string; rows: [string, string][] }[] = [
  {
    title: "Tools",
    rows: [
      ["H", "Hand (pan)"], ["1 · V", "Select"], ["2 · R", "Rectangle"], ["3 · T", "Text"],
      ["4 · O", "Ellipse"], ["5 · A", "Arrow"], ["6 · D", "Diamond"], ["P", "Pen"],
      ["E", "Eraser"], ["K", "Laser pointer"], ["L", "Library"], ["Q", "Keep tool active"],
    ],
  },
  {
    title: "Edit",
    rows: [
      ["⌘ Z", "Undo"], ["⌘ ⇧ Z", "Redo"], ["⌘ C / ⌘ V", "Copy / paste"], ["⌘ D", "Duplicate"],
      ["⌘ ⌥ C", "Copy styles"], ["⌘ ⌥ V", "Paste styles"], ["⌘ A", "Select all"],
      ["⌘ G / ⌘ ⇧ G", "Group / ungroup"], ["Del / ⌫", "Delete"], ["Enter / type", "Edit label"],
    ],
  },
  {
    title: "Arrange",
    rows: [
      ["⌘ ]", "Bring forward"], ["⌘ [", "Send backward"], ["⌘ ⇧ ]", "Bring to front"],
      ["⌘ ⇧ [", "Send to back"], ["⇧ H", "Flip horizontal"], ["⇧ V", "Flip vertical"],
      ["⌘ B / I / U", "Bold / italic / underline"], ["⌘ ⇧ . / ,", "Bigger / smaller text"],
    ],
  },
  {
    title: "View",
    rows: [
      ["Space drag", "Pan the canvas"], ["⌘ + / ⌘ −", "Zoom"], ["⌘ 0 · ⇧ 1", "Fit to view"],
      ["⌥ Z", "Zen mode"], ["⌥ M", "Minimap"], ["⌘ ⇧ C", "Copy as PNG"], ["⌘ S", "Save now"],
      ["⌘ K", "Command palette"], ["⇧ R", "Replay drawing"], ["⇧ X", "X-ray: what breaks?"], ["?", "This sheet"],
    ],
  },
  {
    title: "Present",
    rows: [
      ["→ / Space", "Next slide"], ["←", "Previous slide"], ["Home / End", "First / last slide"],
      ["F", "Focus content"], ["⇧ 1", "Fit slide"], ["K", "Laser pointer"], ["H", "Pan"],
      ["C", "Hide / show controls"], ["Esc", "End the presentation"],
    ],
  },
  // The label editors own these keys, not Canvas.tsx. A shape label and a text
  // element keep plain Enter for a new line, so they need the modifier to
  // finish. A connector label has one line only. Esc saves the edit too.
  {
    title: "Editing text",
    rows: [
      ["⌘ Enter", "Finish a shape or text label"], ["Enter", "Finish a connector label"],
      ["Esc", "Save and close the edit"],
    ],
  },
  // PresentHud.tsx runs its own handler. Hidden pages are not slides, so the
  // arrows move through the visible pages only.
  {
    title: "Presentation",
    rows: [
      ["→ · Space", "Next slide"], ["←", "Previous slide"], ["Home / End", "First / last slide"],
      ["C", "Show / hide controls"], ["Esc", "Exit presentation"],
    ],
  },
];

export function ShortcutsDialog() {
  const open = useAppStore((s) => s.shortcutsOpen);
  const close = () => useAppStore.getState().setShortcutsOpen(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    // A real modal: focus moves in (and back out on close), Tab stays inside,
    // and the editor's tool keys don't fire behind it (pressing R with the
    // sheet open used to arm the rectangle tool underneath).
    const back = document.activeElement as HTMLElement | null;
    dialogRef.current?.querySelector<HTMLElement>(".kbd-dialog-x")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" || (e.key === "?" && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        close();
        return;
      }
      if (e.key === "Tab") {
        // The close button is the sheet's only control — hold focus on it.
        e.preventDefault();
        dialogRef.current?.querySelector<HTMLElement>(".kbd-dialog-x")?.focus();
        return;
      }
      e.stopImmediatePropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (back?.isConnected) back.focus({ preventScroll: true });
    };
  }, [open]);
  if (!open) return null;
  return (
    <div className="kbd-dialog-backdrop" onPointerDown={close}>
      <div
        ref={dialogRef}
        className="kbd-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="kbd-dialog-head">
          <span>Keyboard shortcuts</span>
          <button type="button" className="kbd-dialog-x" aria-label="Close" onClick={close}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="M4 4 L12 12 M12 4 L4 12" /></svg>
          </button>
        </div>
        <div className="kbd-dialog-grid">
          {GROUPS.map((g) => (
            <section key={g.title}>
              <h4>{g.title}</h4>
              {g.rows.map(([k, label]) => (
                <div className="kbd-dialog-row" key={k + label}>
                  <span>{label}</span>
                  <span className="kbd-dialog-keys">
                    {k.split(" ").map((part, i) =>
                      part === "/" || part === "·" ? <i key={i}>{part}</i> : <kbd key={i}>{part}</kbd>,
                    )}
                  </span>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
