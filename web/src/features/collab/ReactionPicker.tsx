/**
 * features/collab/ReactionPicker — top-right doodle button that opens a row
 * of eight live reactions. A pick floats up from YOUR cursor on everyone's
 * screen (viewers and guests included — it never touches the board).
 *
 * Keyboard: the trigger is a normal button; in the open row ←/→ move, 1–8
 * send directly, Esc closes and returns focus to the trigger.
 */
import { useEffect, useRef, useState } from "react";
import { screenToContent } from "../../editor-core";
import {
  REACTIONS, lastCursorPoint, sendReaction, useCollabStore, type ReactionKind,
} from "../../state/collabStore";
import { useEditorStore } from "../../state/editorStore";
import { REACTION_LABELS, ReactTriggerGlyph, ReactionGlyph } from "./ReactionDoodles";

/** Where a reaction starts: my last board pointer if it is on screen, else
 * the middle of my viewport (keyboard users never moved a pointer). */
function origin(): { x: number; y: number } | undefined {
  const refs = useEditorStore.getState().refs;
  if (!refs) return undefined;
  const r = refs.host.getBoundingClientRect();
  const tl = screenToContent(refs.content, r.left, r.top);
  const br = screenToContent(refs.content, r.right, r.bottom);
  const c = lastCursorPoint();
  if (c && c.x >= tl.x && c.x <= br.x && c.y >= tl.y && c.y <= br.y) return c;
  return { x: (tl.x + br.x) / 2, y: (tl.y + br.y) / 2 };
}

export function ReactionPicker() {
  const connected = useCollabStore((s) => s.connected);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [pulse, setPulse] = useState<ReactionKind | null>(null);

  const send = (kind: ReactionKind) => {
    if (sendReaction(kind, origin())) {
      setPulse(kind);
      setTimeout(() => setPulse((p) => (p === kind ? null : p)), 260);
    }
  };

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => itemRefs.current[0]?.focus());
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);

  useEffect(() => {
    if (!connected) setOpen(false);
  }, [connected]);

  const onKey = (e: React.KeyboardEvent) => {
    const idx = itemRefs.current.findIndex((b) => b === document.activeElement);
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const n = REACTIONS.length;
      const next = (Math.max(0, idx) + (e.key === "ArrowRight" ? 1 : n - 1)) % n;
      itemRefs.current[next]?.focus();
    } else if (/^[1-8]$/.test(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      send(REACTIONS[Number(e.key) - 1]);
    }
    // Keep tool shortcuts (digits, letters) from reaching the canvas.
    e.stopPropagation();
  };

  return (
    <div className="react-picker" ref={rootRef}>
      <button
        ref={triggerRef}
        className={`simple-island simple-sq react-trigger${open ? " active" : ""}`}
        disabled={!connected}
        title={connected ? "Send a reaction to everyone on this board" : "Reactions need a live connection"}
        aria-label="Send a reaction"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ReactTriggerGlyph />
      </button>
      {open && (
        <div className="react-pop" role="toolbar" aria-label="Reactions (keys 1–8)" onKeyDown={onKey}>
          {REACTIONS.map((kind, i) => (
            <button
              key={kind}
              ref={(el) => { itemRefs.current[i] = el; }}
              className={`react-item${pulse === kind ? " sent" : ""}`}
              title={`${REACTION_LABELS[kind]} · ${i + 1}`}
              aria-label={`React: ${REACTION_LABELS[kind]}`}
              tabIndex={i === 0 ? 0 : -1}
              onClick={() => send(kind)}
            >
              <ReactionGlyph kind={kind} size={26} />
              <span className="react-key" aria-hidden="true">{i + 1}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
