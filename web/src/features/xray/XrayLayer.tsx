/**
 * features/xray/XrayLayer — the marks X-ray draws over the board, inside the
 * camera group. Fading is a <style> rule keyed on the ids the renderers already
 * print, so no shape re-renders and no fade can leak into a save or an export
 * (exports serialize attributes, never page CSS; this layer is editor-only).
 */
import { useEffect } from "react";
import { edgePath } from "../../editor-core/diagram";
import { useAppStore } from "../../state/appStore";
import { useDiagramStore } from "../../state/diagramStore";
import { useEditorStore } from "../../state/editorStore";
import { panState } from "../../state/panState";
import { useXrayStore } from "../../state/xrayStore";
import { HIT, useXrayModel } from "./model";

const TAG_H = 18;
const clip = (s: string) => (s.length > 22 ? `${s.slice(0, 21)}…` : s);

export function XrayLayer() {
  const open = useXrayStore((s) => s.open);
  return open ? <Marks /> : null;
}

function Marks() {
  const m = useXrayModel();
  const nodes = useDiagramStore((s) => s.nodes);
  const edges = useDiagramStore((s) => s.edges);
  const tab = useXrayStore((s) => s.tab);

  // Presses belong to X-ray while it is open: a shape toggles its outage, a
  // lens never drags one by accident. Empty canvas keeps panning/zooming.
  useEffect(() => {
    const host = useEditorStore.getState().refs?.host;
    if (!host) return;
    const nodeAt = (e: Event) => (e.target as Element | null)?.closest?.("[data-diagram-node]")?.getAttribute("data-diagram-node");
    const inBoard = (e: Event) => !!(e.target as Element | null)?.closest?.("#diagram-layer");
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || !inBoard(e)) return;
      // In Present the hand is the resting tool, so a press there only counts
      // on a shape; while editing, the hand and Space keep panning.
      const presenting = useAppStore.getState().presenting;
      if (presenting ? !nodeAt(e) || useXrayStore.getState().tab !== "impact" || useEditorStore.getState().tool === "laser"
        : useEditorStore.getState().tool === "pan" || panState.spaceHeld) return;
      e.preventDefault();
      e.stopPropagation();
      const id = nodeAt(e);
      if (id && useXrayStore.getState().tab === "impact") useXrayStore.getState().toggleDown(id);
    };
    const swallow = (e: Event) => { if (inBoard(e)) { e.preventDefault(); e.stopPropagation(); } };
    host.addEventListener("pointerdown", onDown, true);
    host.addEventListener("dblclick", swallow, true);
    host.setAttribute("data-xray", tab);
    return () => {
      host.removeEventListener("pointerdown", onDown, true);
      host.removeEventListener("dblclick", swallow, true);
      host.removeAttribute("data-xray");
    };
  }, [tab]);

  const sel = (attr: string, ids: string[]) => ids.map((id) => `[${attr}="${CSS.escape(id)}"]`).join(",");
  const css = [
    m.dimNodes?.length ? `#diagram-layer :is(${sel("data-diagram-node", m.dimNodes)}){opacity:.18}` : "",
    m.dimEdges.length ? `#diagram-layer :is(${sel("data-diagram-edge", m.dimEdges)}){opacity:.12}` : "",
  ].join("");

  return (
    <g id="xray-layer" data-editor-only="1" pointerEvents="none">
      <style>{css}</style>
      {[...m.hotEdges].map((id) => {
        const g = edges[id] && edgePath(edges[id], nodes);
        if (!g) return null;
        const ends = [edges[id].source, edges[id].target].map((a) => (a.kind === "free" ? 0 : m.reach.get(a.nodeId) ?? 0));
        return <path key={id} d={g.d} className="xray-edge" fill="none" stroke={HIT} vectorEffect="non-scaling-stroke"
          style={{ animationDelay: `${Math.min(...ends) * 160}ms` }} />;
      })}
      {[...m.marks].map(([id, k]) => {
        const n = nodes[id];
        if (!n) return null;
        const text = clip(k.tag);
        const w = text.length * 6.6 + 16;
        return (
          <g key={id} className="xray-mark" style={{ animationDelay: `${k.step * 160}ms` }}>
            <rect x={n.x - 5} y={n.y - 5} width={n.w + 10} height={n.h + 10} rx={10}
              fill={k.color} fillOpacity={0.1} stroke={k.color} strokeWidth={2.5}
              strokeDasharray={k.color === HIT ? "7 5" : undefined} />
            {text && (
              <g transform={`translate(${n.x + 4} ${n.y - 5 - TAG_H / 2})`}>
                <rect width={w} height={TAG_H} rx={TAG_H / 2} fill={k.color} />
                <text x={w / 2} y={TAG_H / 2 + 0.5} textAnchor="middle" dominantBaseline="central"
                  fontSize={11} fontWeight={600} fill="#fff">{text}</text>
              </g>
            )}
          </g>
        );
      })}
    </g>
  );
}
