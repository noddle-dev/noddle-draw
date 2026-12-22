/**
 * features/ai/AiInkLayer — draws the violet ink shimmer over objects Noddle AI
 * just touched (see inkStore). Screen-space SVG over the canvas: each mark is
 * placed through the live content CTM, so it tracks pan/zoom while it plays.
 *
 * Nodes outline their diagram box; edges re-trace their rendered path. The
 * CSS (styles/collab-live.css) draws the stroke in, runs a bright glint around
 * it once, then fades — or, under prefers-reduced-motion, just fades.
 */
import { useEffect, useState } from "react";
import { useEditorStore } from "../../state/editorStore";
import { useDiagramStore } from "../../state/diagramStore";
import { usePagesStore } from "../../state/pagesStore";
import { useAppStore } from "../../state/appStore";
import { useInkStore, type InkMark } from "./inkStore";

const PAD = 6;

function matrixOf(m: DOMMatrix | null, hostRect: DOMRect): string | null {
  if (!m) return null;
  return `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e - hostRect.left} ${m.f - hostRect.top})`;
}

function NodeInk({ mark, transform }: { mark: InkMark; transform: string }) {
  const node = useDiagramStore((s) => s.nodes[mark.id]);
  if (!node) return null; // not here (yet) — a peer's state frame may follow
  const x = node.x - PAD, y = node.y - PAD, w = node.w + PAD * 2, h = node.h + PAD * 2;
  const r = Math.min(14, w / 4, h / 4);
  // A slightly hand-drawn loop: rounded box path with a tiny overshoot tail.
  const d =
    `M${x + r} ${y} H${x + w - r} Q${x + w} ${y} ${x + w} ${y + r} V${y + h - r} ` +
    `Q${x + w} ${y + h} ${x + w - r} ${y + h} H${x + r} Q${x} ${y + h} ${x} ${y + h - r} ` +
    `V${y + r} Q${x} ${y} ${x + r + 1} ${y - 0.6} L${x + r + 9} ${y + 0.8}`;
  return (
    <g key={mark.seq} className="ai-ink" transform={transform}>
      <rect className="ai-ink-wash" x={x} y={y} width={w} height={h} rx={r} />
      <path className="ai-ink-stroke" d={d} pathLength={1} />
      <path className="ai-ink-glint" d={d} pathLength={1} />
    </g>
  );
}

function EdgeInk({ mark, host, hostRect }: { mark: InkMark; host: HTMLElement; hostRect: DOMRect }) {
  useDiagramStore((s) => s.edges[mark.id]); // re-render when the edge moves
  const el = host.querySelector(`[data-diagram-edge="${CSS.escape(mark.id)}"]`);
  const path = el?.querySelector<SVGPathElement>("path[d]") ?? null;
  const d = path?.getAttribute("d");
  const transform = path ? matrixOf(path.getScreenCTM(), hostRect) : null;
  const [, retry] = useState(0);
  // The edge's DOM can land a frame after the mark (it renders from the same
  // store update) — look again next frame until it exists or the mark expires.
  useEffect(() => {
    if (d && transform) return;
    const id = requestAnimationFrame(() => retry((v) => v + 1));
    return () => cancelAnimationFrame(id);
  });
  if (!d || !transform) return null;
  return (
    <g key={mark.seq} className="ai-ink ai-ink-edge" transform={transform}>
      <path className="ai-ink-stroke" d={d} pathLength={1} />
      <path className="ai-ink-glint" d={d} pathLength={1} />
    </g>
  );
}

export function AiInkLayer() {
  const marks = useInkStore((s) => s.marks);
  const announce = useInkStore((s) => s.announce);
  const refs = useEditorStore((s) => s.refs);
  useEditorStore((s) => s.cam); // re-place marks on pan/zoom
  const activePage = usePagesStore((s) => s.activeId);
  const embed = useAppStore((s) => s.embedMode);

  if (!refs || embed) return null;
  const visible = marks.filter((m) => m.pageId == null || activePage == null || m.pageId === activePage);
  const hostRect = refs.host.getBoundingClientRect();
  const nodeTransform = matrixOf(refs.content.getScreenCTM(), hostRect);

  return (
    <>
      {visible.length > 0 && nodeTransform && (
        <svg className="ai-ink-layer" width={hostRect.width} height={hostRect.height} aria-hidden="true">
          {visible.map((m) =>
            m.kind === "node"
              ? <NodeInk key={m.seq} mark={m} transform={nodeTransform} />
              : <EdgeInk key={m.seq} mark={m} host={refs.host} hostRect={hostRect} />,
          )}
        </svg>
      )}
      <div className="collab-sr" role="status" aria-live="polite">{visible.length ? announce : ""}</div>
    </>
  );
}
