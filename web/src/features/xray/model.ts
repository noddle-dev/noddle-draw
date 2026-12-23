/** What X-ray shows right now, derived from the board — shared by layer + panel. */
import { useMemo } from "react";
import { connectedIds, holds, impactEdges, impactOf, lensGroups, type LensGroup } from "../../editor-core/diagram";
import { useDiagramStore } from "../../state/diagramStore";
import { useXrayStore } from "../../state/xrayStore";

/** Lens colours: distinct hues, readable as an outline on the light canvas.
 * More groups than colours → they repeat, the tag on each shape disambiguates. */
export const LENS_COLORS = ["#6965db", "#0b8f6a", "#d9630f", "#1c7ed6", "#c2255c", "#9c6b00", "#0c8599", "#8f3fbf"];

export interface XrayModel {
  /** Shapes to mark, with the mark's colour, tag and wave (impact steps). */
  marks: Map<string, { color: string; tag: string; step: number }>;
  hotEdges: Set<string>;
  /** Everything faded back; null = nothing fades. */
  dimNodes: string[] | null;
  dimEdges: string[];
  reach: Map<string, number>;
  connected: number;
  groups: LensGroup[];
}

export const DOWN = "#d6336c";
export const HIT = "#e8590c";

export function useXrayModel(): XrayModel {
  const nodes = useDiagramStore((s) => s.nodes);
  const edges = useDiagramStore((s) => s.edges);
  const { tab, down, direction, field, focus } = useXrayStore();
  return useMemo(() => {
    const edgeList = Object.values(edges);
    const m: XrayModel = {
      marks: new Map(), hotEdges: new Set(), dimNodes: null, dimEdges: [],
      reach: new Map(), connected: connectedIds(nodes, edgeList).size, groups: [],
    };
    if (tab === "impact") {
      m.reach = impactOf(nodes, edgeList, down, direction);
      if (!m.reach.size) return m;
      m.hotEdges = impactEdges(edgeList, m.reach, direction);
      for (const [id, step] of m.reach) {
        m.marks.set(id, step === 0
          ? { color: DOWN, tag: down.includes(id) ? "Down" : "", step }
          : { color: HIT, tag: step === 1 ? "Hit first" : `Step ${step}`, step });
      }
    } else {
      m.groups = lensGroups(nodes, field);
      if (!m.groups.length) return m;
      m.groups.forEach((g, i) => {
        if (focus && g.key !== focus) return;
        for (const id of g.ids) m.marks.set(id, { color: LENS_COLORS[i % LENS_COLORS.length], tag: g.label, step: 0 });
      });
    }
    // A frame around a marked shape stays readable: it is context, not noise.
    const marked = [...m.marks.keys()].map((id) => nodes[id]);
    m.dimNodes = Object.values(nodes)
      .filter((n) => !m.marks.has(n.id) && !marked.some((k) => holds(n, k)))
      .map((n) => n.id);
    m.dimEdges = edgeList.filter((e) => {
      if (m.hotEdges.has(e.id)) return false;
      if (tab === "impact") return true;
      const ends = [e.source, e.target].map((a) => (a.kind === "free" ? "" : a.nodeId));
      return !ends.every((id) => m.marks.has(id));
    }).map((e) => e.id);
    return m;
  }, [nodes, edges, tab, down, direction, field, focus]);
}
