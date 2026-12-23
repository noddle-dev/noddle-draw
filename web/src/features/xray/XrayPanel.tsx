/**
 * features/xray/XrayPanel — X-ray's controls and its answer in words. Mounted in
 * the canvas host so it also works in Present, Zen and on view-only boards.
 */
import { useEffect } from "react";
import { LENS_FIELDS, lensValue, titleCase, type LensField } from "../../editor-core/diagram";
import { useDiagramStore } from "../../state/diagramStore";
import { usePagesStore } from "../../state/pagesStore";
import { useXrayStore } from "../../state/xrayStore";
import { LENS_COLORS, useXrayModel } from "./model";
import { openXray } from "./openXray";

const typing = () => {
  const a = document.activeElement as HTMLElement | null;
  return !!a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable);
};

export function XrayPanel() {
  const open = useXrayStore((s) => s.open);
  const pageId = usePagesStore((s) => s.activeId);

  useEffect(() => {
    // ⇧X opens and closes. Capture phase, so type-to-edit never sees the X.
    // Esc closes X-ray first; the next Esc reaches the editor or ends Present.
    // One listener from mount on: it must run before the one Present adds.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && useXrayStore.getState().open && !typing() && !document.querySelector('[aria-modal="true"]')) {
        e.preventDefault();
        e.stopImmediatePropagation();
        useXrayStore.getState().close();
        return;
      }
      if (e.code !== "KeyX" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.repeat || typing()) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      openXray(useXrayStore.getState().open ? useXrayStore.getState().tab : "impact");
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      useXrayStore.getState().close();
    };
  }, []);

  useEffect(() => { useXrayStore.setState({ down: [], focus: null }); }, [pageId]);

  return open ? <Panel /> : null;
}

function Panel() {
  const { tab, close, show } = useXrayStore();
  return (
    <section className="xray" aria-label="X-ray" data-editor-only="1">
      <header>
        <div className="xray-tabs" role="group" aria-label="X-ray view">
          <button type="button" aria-pressed={tab === "impact"} onClick={() => show("impact")}>What breaks?</button>
          <button type="button" aria-pressed={tab === "lens"} onClick={() => show("lens")}>Who and what</button>
        </div>
        <button type="button" className="xray-close" onClick={close} aria-label="Close X-ray" title="Close (Esc)">
          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M5.2 5 C8 8.1, 11.6 11.7, 14.9 15 M14.8 5.2 C11.7 8.2, 8.3 11.6, 5 14.8" /></svg>
        </button>
      </header>
      {tab === "impact" ? <Impact /> : <Lens />}
    </section>
  );
}

function Impact() {
  const m = useXrayModel();
  const nodes = useDiagramStore((s) => s.nodes);
  const { down, direction } = useXrayStore();
  const failed = down.map((id) => nodes[id]).filter(Boolean);
  const hit = [...m.reach].filter(([, d]) => d > 0).map(([id]) => nodes[id]).filter(Boolean);
  const owners = [...new Map([...failed, ...hit].map((n) => lensValue(n, "owner")).filter(Boolean).map((o) => [o.toLowerCase(), o])).values()];
  const name = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, 40) || "This shape";

  return (
    <>
      <p className="xray-answer" role="status">
        {!failed.length
          ? "Click a shape to switch it off and see what goes with it."
          : <>
              <strong>{failed.length === 1 ? name(failed[0].text) : `${failed.length} shapes`}</strong> down:{" "}
              {hit.length ? <><strong>{hit.length}</strong> more {hit.length === 1 ? "shape is" : "shapes are"} affected.</> : "nothing else is affected."}
            </>}
      </p>
      {owners.length > 0 && <p className="xray-note">Owners to tell: <strong>{owners.join(", ")}</strong></p>}
      {m.connected === 0 && <p className="xray-note">No shapes on this page are connected yet. Draw arrows between them first.</p>}
      <div className="xray-row">
        <span id="xray-dir">An arrow means</span>
        <div className="xray-tabs small" role="group" aria-labelledby="xray-dir">
          <button type="button" aria-pressed={direction === "callers"} title="A → B: A uses B, so A breaks when B fails"
            onClick={() => useXrayStore.setState({ direction: "callers" })}>uses</button>
          <button type="button" aria-pressed={direction === "downstream"} title="A → B: A feeds B, so B stops when A fails"
            onClick={() => useXrayStore.setState({ direction: "downstream" })}>feeds</button>
        </div>
        {failed.length > 0 && <button type="button" className="xray-link" onClick={() => useXrayStore.setState({ down: [] })}>Restore all</button>}
      </div>
    </>
  );
}

function Lens() {
  const m = useXrayModel();
  const { field, focus } = useXrayStore();
  const setField = (f: LensField) => useXrayStore.setState({ field: f, focus: null });
  return (
    <>
      <div className="xray-row">
        <span id="xray-by">Colour by</span>
        <div className="xray-tabs small" role="group" aria-labelledby="xray-by">
          {LENS_FIELDS.map((f) => (
            <button type="button" key={f} aria-pressed={f === field} onClick={() => setField(f)}>{titleCase(f)}</button>
          ))}
        </div>
      </div>
      {m.groups.length === 0 ? (
        <p className="xray-note">No {field} set on this page. Select a shape, open its properties and fill in {titleCase(field)} under Semantics.</p>
      ) : (
        <ul className="xray-legend">
          {m.groups.map((g, i) => (
            <li key={g.key}>
              <button type="button" aria-pressed={focus === g.key} onClick={() => useXrayStore.setState({ focus: focus === g.key ? null : g.key })}>
                <i style={{ background: LENS_COLORS[i % LENS_COLORS.length] }} aria-hidden="true" />
                <span>{field === "role" ? titleCase(g.label) : g.label}</span>
                <b>{g.ids.length}</b>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
