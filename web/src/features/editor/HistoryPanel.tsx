/**
 * features/editor/HistoryPanel — version history dropdown (M1).
 *
 * Lists the board's snapshots (newest first); selecting one fetches the full
 * payload and shows an SVG thumbnail preview. Restore is CLIENT-driven: PUT
 * the snapshot back as a normal save (server sanitizes/validates and records
 * it as the newest version), reload via openDoc, then force a state broadcast
 * so collaborators see the restored board immediately (openDoc's programmatic
 * page load is suppressed from the normal change-subscriber).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type VersionMeta, type VersionOut } from "../../shared/api/client";
import { useEditorStore } from "../../state/editorStore";
import { broadcastDiagramNow } from "../../state/collabStore";

function fmtTime(ts: number): string {
  const d = new Date(ts * 1000);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hm = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `Today ${hm}` : `${d.toLocaleDateString()} ${hm}`;
}

export function HistoryPanel({ docId, onClose }: { docId: string; onClose: () => void }) {
  const myRole = useEditorStore((s) => s.myRole);
  const [versions, setVersions] = useState<VersionMeta[] | null>(null);
  const [selected, setSelected] = useState<VersionOut | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api.listVersions(docId).then(setVersions).catch(() => setVersions([]));
  }, [docId]);

  const previewUrl = useMemo(
    () =>
      selected
        ? URL.createObjectURL(new Blob([selected.svg], { type: "image/svg+xml" }))
        : null,
    [selected],
  );
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  // Only the LAST clicked version may land: clicking A then B quickly used to
  // show (and offer to restore) A when its response arrived after B's.
  const pickSeq = useRef(0);
  const pick = (v: VersionMeta) => {
    const seq = ++pickSeq.current;
    setSelected(null);
    void api.getVersion(docId, v.id)
      .then((out) => { if (seq === pickSeq.current) setSelected(out); })
      .catch(() => { if (seq === pickSeq.current) setSelected(null); });
  };

  // Esc closes (the panel had no keyboard way out); focus starts inside it.
  // (onClose is a fresh closure each parent render — read it through a ref so
  // this runs once and never steals focus back from the rows.)
  const popRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    popRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const restore = async () => {
    if (!selected || busy) return;
    setBusy(true);
    try {
      await api.save(docId, selected.svg, (selected.diagram ?? null) as never);
      await useEditorStore.getState().openDoc(docId);
      broadcastDiagramNow(); // peers get the restored state
      useEditorStore
        .getState()
        .setStatus(`Restored version ${fmtTime(selected.created_at)}`, "ok");
      onClose();
    } catch {
      useEditorStore.getState().setStatus("Restore failed", "error");
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="menu-backdrop" onClick={onClose} />
      <div ref={popRef} className="menu-pop history-pop" style={{ top: 42 }} role="dialog" aria-label="Version history" tabIndex={-1}>
        <div className="menu-body">
          <div className="history-title">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ verticalAlign: "-2px", marginRight: 6 }}>
              <path d="M5.2 12 C5.2 8, 8.4 4.9, 12.2 5 C16 5.1, 19 8.2, 18.9 12.1 C18.8 16, 15.8 19, 12 18.9 C9.6 18.9, 7.4 17.6, 6.3 15.6 M5 7.2 V11.9 H9.6 M12 8.6 V12.3 L14.6 13.8" />
            </svg>
            Version history
          </div>
          {versions === null && <div className="history-empty">Loading…</div>}
          {versions !== null && versions.length === 0 && (
            <div className="history-empty">
              No versions yet — every save creates a snapshot.
            </div>
          )}
          <div className="history-list">
            {versions?.map((v) => (
              <button
                key={v.id}
                aria-pressed={selected?.id === v.id}
                className={`history-row${selected?.id === v.id ? " active" : ""}`}
                onClick={() => pick(v)}
              >
                <span className="when">{fmtTime(v.created_at)}</span>
                <span className="who">{v.author_name || "Guest"}</span>
              </button>
            ))}
          </div>
          {selected && previewUrl && (
            <div className="history-preview">
              <img src={previewUrl} alt="Version preview" />
              <button
                className="btn btn-primary"
                disabled={busy || myRole === "viewer"}
                title={myRole === "viewer" ? "You have view-only access" : undefined}
                onClick={() => void restore()}
              >
                {busy ? "Restoring…" : "⟲ Restore this version"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
