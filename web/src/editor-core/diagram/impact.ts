/**
 * Pure graph questions behind X-ray (features/xray): what does a failure reach,
 * and how do the shapes on a page group by owner / tech / role?
 */
import { inferRole } from "./semanticSummary";
import { metaValueText } from "./semantics";
import type { DiagramEdge, DiagramNode } from "./types";

/**
 * An arrow A → B is read two ways in real diagrams, so the viewer picks:
 * - "callers":    A uses B. When B fails, A breaks (walk against the arrows).
 * - "downstream": A feeds B. When A fails, B runs dry (walk with the arrows).
 */
export type ImpactDirection = "callers" | "downstream";

type Box = Pick<DiagramNode, "x" | "y" | "w" | "h">;

/** True when `outer` fully holds `inner` and is a different, larger box. */
export function holds(outer: Box, inner: Box): boolean {
  return (
    outer.w * outer.h > inner.w * inner.h &&
    inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h
  );
}

const nodeIdOf = (a: DiagramEdge["source"]) => (a.kind === "free" ? null : a.nodeId);

/** [from, to] pairs an edge stands for: reversed and two-headed arrows count
 * the way they are drawn; a line without heads links both ways. */
function links(e: DiagramEdge): Array<[string, string]> {
  const s = nodeIdOf(e.source);
  const t = nodeIdOf(e.target);
  if (!s || !t || s === t) return [];
  const end = e.endHead ? e.endHead !== "none" : e.endArrow;
  const start = e.startHead ? e.startHead !== "none" : e.startArrow;
  if (end === start) return [[s, t], [t, s]];
  return end ? [[s, t]] : [[t, s]];
}

/** Shapes that take part in at least one connection. */
export function connectedIds(nodes: Record<string, DiagramNode>, edges: DiagramEdge[]): Set<string> {
  const out = new Set<string>();
  for (const e of edges) for (const [a, b] of links(e)) {
    if (nodes[a] && nodes[b]) out.add(a).add(b);
  }
  return out;
}

/**
 * Breadth-first reach of a failure: id → steps from the nearest failed shape
 * (0 = failed itself). A failed frame takes the shapes inside it down with it.
 */
export function impactOf(
  nodes: Record<string, DiagramNode>,
  edges: DiagramEdge[],
  down: readonly string[],
  direction: ImpactDirection,
): Map<string, number> {
  const next = new Map<string, string[]>();
  for (const e of edges) for (const [a, b] of links(e)) {
    const [from, to] = direction === "downstream" ? [a, b] : [b, a];
    next.set(from, [...(next.get(from) ?? []), to]);
  }
  const reach = new Map<string, number>();
  const queue: string[] = [];
  const add = (id: string, d: number) => {
    if (!nodes[id] || reach.has(id)) return;
    reach.set(id, d);
    queue.push(id);
  };
  for (const id of down) {
    add(id, 0);
    const frame = nodes[id];
    if (frame) for (const n of Object.values(nodes)) if (n.id !== id && holds(frame, n)) add(n.id, 0);
  }
  for (let i = 0; i < queue.length; i++) {
    for (const to of next.get(queue[i]) ?? []) add(to, reach.get(queue[i])! + 1);
  }
  return reach;
}

/** Edges that carry the failure: both ends reached, walked in this direction. */
export function impactEdges(edges: DiagramEdge[], reach: Map<string, number>, direction: ImpactDirection): Set<string> {
  const out = new Set<string>();
  for (const e of edges) for (const [a, b] of links(e)) {
    const [from, to] = direction === "downstream" ? [a, b] : [b, a];
    const d = reach.get(from);
    if (d !== undefined && (reach.get(to) ?? -1) > d) out.add(e.id);
  }
  return out;
}

export type LensField = "owner" | "tech" | "role";
export const LENS_FIELDS: readonly LensField[] = ["owner", "tech", "role"];

/** A shape's value for a lens. Role falls back to what icon and kind imply. */
export function lensValue(n: DiagramNode, field: LensField): string {
  const own = metaValueText(n.meta?.[field]).trim();
  if (own || field !== "role") return own;
  return inferRole(n).role ?? "";
}

export interface LensGroup {
  /** Case-insensitive key; `label` keeps the first spelling seen. */
  key: string;
  label: string;
  ids: string[];
}

export function lensGroups(nodes: Record<string, DiagramNode>, field: LensField): LensGroup[] {
  const by = new Map<string, LensGroup>();
  for (const n of Object.values(nodes)) {
    const label = lensValue(n, field);
    if (!label) continue;
    const key = label.toLowerCase();
    const g = by.get(key);
    if (g) g.ids.push(n.id);
    else by.set(key, { key, label, ids: [n.id] });
  }
  return [...by.values()].sort((a, b) => b.ids.length - a.ids.length || a.key.localeCompare(b.key));
}
