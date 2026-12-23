/**
 * editor-core/diagram/inkOrder — the TIMELINE for "Ink replay" (a page drawing
 * itself). Pure: no DOM, no React — features/canvas/inkReplay maps it onto
 * the rendered SVG.
 *
 * Order of events, the way a person would sketch the board:
 *   1. containers (frames / lanes that hold other shapes) first, biggest first,
 *      so they read as the paper everything else sits on;
 *   2. every other shape in FLOW order — a topological walk of the arrows,
 *      ties broken by reading order (rows top→bottom, then left→right), cycles
 *      broken by reading order too; a shape whose incoming arrow is still
 *      travelling waits for it to arrive, so the eye follows the flow;
 *   3. each outline strokes on, then its fill washes in;
 *   4. each arrow travels source → target once both ends exist;
 *   5. finally the labels — shapes then arrows, same order.
 *
 * The whole thing is compressed to fit a budget (big boards don't take a
 * minute), then divided by `speed`.
 */
import type { DiagramEdge, DiagramNode } from "./types";
import { edgePath, type NodeMap } from "./geometry";

export interface InkNodeSlot {
  id: string;
  outlineAt: number;
  outlineDur: number;
  fillAt: number;
  fillDur: number;
  labelAt: number;
  labelDur: number;
}
export interface InkEdgeSlot {
  id: string;
  at: number;
  dur: number;
  labelAt: number;
  labelDur: number;
}
export interface InkTimeline {
  nodes: InkNodeSlot[];
  edges: InkEdgeSlot[];
  /** Milliseconds until the last label has landed. */
  total: number;
}

export interface InkOptions {
  /** 1 = default pace; 2 = twice as fast. Clamped to 0.25..4. */
  speed?: number;
  /** Reduced motion: no stroke travel — short sequential fades, ≤ ~2s. */
  reduced?: boolean;
}

// Base pacing (ms, speed 1) — tuned by eye: brisk but legible.
const OUTLINE = 620;
const STAGGER = 230;
const FILL = 480;
const FILL_OVERLAP = 0.68; // fill starts at this fraction of the outline
const EDGE_MIN = 300;
const EDGE_MAX = 950;
const EDGE_PX_MS = 0.95; // ms per content px
const ARRIVAL = 0.82; // a waiting shape starts when its arrow is this far along
const LABEL = 380;
const LABEL_STAGGER = 70;
/** Budget before labels; anything longer is compressed proportionally. */
const BUDGET = 7600;
const LABEL_BUDGET = 1800;

const center = (n: DiagramNode) => ({ x: n.x + n.w / 2, y: n.y + n.h / 2 });

/** Shapes that wholly contain at least one other shape (frames / lanes). */
export function containerIds(nodes: DiagramNode[]): Set<string> {
  const out = new Set<string>();
  for (const a of nodes) {
    if (a.kind === "freedraw" || a.w <= 0 || a.h <= 0) continue;
    for (const b of nodes) {
      if (a === b) continue;
      if (
        b.x >= a.x && b.y >= a.y &&
        b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h &&
        b.w * b.h < a.w * a.h
      ) {
        out.add(a.id);
        break;
      }
    }
  }
  return out;
}

/** Reading-order rank: rows (centres within a band of the row's first shape)
 * top→bottom, then left→right. */
export function readingRank(nodes: DiagramNode[]): Map<string, number> {
  const sorted = [...nodes].sort((a, b) => center(a).y - center(b).y || center(a).x - center(b).x);
  const rows: DiagramNode[][] = [];
  for (const n of sorted) {
    const row = rows[rows.length - 1];
    const band = row ? Math.max(24, Math.min(row[0].h, n.h) / 2) : 0;
    if (row && Math.abs(center(n).y - center(row[0]).y) <= band) row.push(n);
    else rows.push([n]);
  }
  const rank = new Map<string, number>();
  let i = 0;
  for (const row of rows) {
    row.sort((a, b) => center(a).x - center(b).x);
    for (const n of row) rank.set(n.id, i++);
  }
  return rank;
}

/** Flow order of the non-container shapes: Kahn's topological sort over the
 * arrows, always taking the ready shape that comes first in reading order.
 * Cycles are broken at their DFS back-edges (DFS roots taken in reading
 * order), so a loop A→B→C→A starts at A — the one you read first — instead
 * of every shape in the loop waiting and unrelated shapes jumping ahead. */
export function flowOrder(nodes: DiagramNode[], edges: DiagramEdge[]): string[] {
  const ids = new Set(nodes.map((n) => n.id));
  const rank = readingRank(nodes);
  const byRank = [...nodes].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!).map((n) => n.id);
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (e.source.kind === "free" || e.target.kind === "free") continue;
    const s = e.source.nodeId, t = e.target.nodeId;
    if (s === t || !ids.has(s) || !ids.has(t)) continue;
    (out.get(s) ?? out.set(s, []).get(s)!).push(t);
  }
  for (const list of out.values()) list.sort((a, b) => rank.get(a)! - rank.get(b)!);
  // Iterative DFS marking back-edges (target still on the stack).
  const state = new Map<string, 1 | 2>();
  const back = new Set<string>(); // "s>t"
  for (const root of byRank) {
    if (state.has(root)) continue;
    const stack: { id: string; i: number }[] = [{ id: root, i: 0 }];
    state.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = (out.get(top.id) ?? [])[top.i++];
      if (next === undefined) {
        state.set(top.id, 2);
        stack.pop();
      } else if (state.get(next) === 1) {
        back.add(`${top.id}>${next}`);
      } else if (!state.has(next)) {
        state.set(next, 1);
        stack.push({ id: next, i: 0 });
      }
    }
  }
  const indeg = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  for (const [s, list] of out) {
    for (const t of list) if (!back.has(`${s}>${t}`)) indeg.set(t, (indeg.get(t) ?? 0) + 1);
  }
  const done = new Set<string>();
  const order: string[] = [];
  while (order.length < nodes.length) {
    const pick = byRank.find((id) => !done.has(id) && (indeg.get(id) ?? 0) <= 0) ??
      byRank.find((id) => !done.has(id)); // defensive: never stall
    if (!pick) break;
    done.add(pick);
    order.push(pick);
    for (const t of out.get(pick) ?? []) {
      if (!back.has(`${pick}>${t}`)) indeg.set(t, (indeg.get(t) ?? 0) - 1);
    }
  }
  return order;
}

function polyLen(points: { x: number; y: number }[]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return len;
}

/** Build the replay timeline for one page. */
export function inkTimeline(nodeMap: NodeMap, edgeMap: Record<string, DiagramEdge>, opts: InkOptions = {}): InkTimeline {
  const speed = Math.min(4, Math.max(0.25, opts.speed ?? 1));
  const nodes = Object.values(nodeMap);
  const edges = Object.values(edgeMap);
  const containers = containerIds(nodes);
  const contOrder = nodes
    .filter((n) => containers.has(n.id))
    .sort((a, b) => b.w * b.h - a.w * a.h)
    .map((n) => n.id);
  const flow = flowOrder(nodes.filter((n) => !containers.has(n.id)), edges);
  const order = [...contOrder, ...flow];

  if (opts.reduced) {
    // No travel at all: each object fades in, in the same order, fast.
    const items = order.length + edges.length;
    const step = Math.min(60, 1400 / Math.max(1, items));
    const nodesOut: InkNodeSlot[] = order.map((id, i) => ({
      id, outlineAt: i * step, outlineDur: 220, fillAt: i * step, fillDur: 220,
      labelAt: i * step, labelDur: 220,
    }));
    const at = new Map(nodesOut.map((s) => [s.id, s.outlineAt]));
    const edgesOut: InkEdgeSlot[] = edges.map((e) => {
      const ends = [e.source, e.target].map((a) => (a.kind === "free" ? 0 : at.get(a.nodeId) ?? 0));
      const t = Math.max(...ends) + step;
      return { id: e.id, at: t, dur: 220, labelAt: t, labelDur: 220 };
    });
    const total = Math.max(0, ...nodesOut.map((s) => s.outlineAt + 220), ...edgesOut.map((s) => s.at + 220));
    return { nodes: nodesOut, edges: edgesOut, total };
  }

  // --- shapes + arrows, honest pacing first ---
  const slot = new Map<string, { at: number; end: number }>();
  const incoming = new Map<string, DiagramEdge[]>();
  for (const e of edges) {
    if (e.target.kind !== "free") {
      (incoming.get(e.target.nodeId) ?? incoming.set(e.target.nodeId, []).get(e.target.nodeId)!).push(e);
    }
  }
  const edgeDur = new Map<string, number>();
  for (const e of edges) {
    const g = edgePath(e, nodeMap);
    const len = g ? polyLen(g.points) : 200;
    edgeDur.set(e.id, Math.min(EDGE_MAX, Math.max(EDGE_MIN, len * EDGE_PX_MS)));
  }
  const edgeAt = new Map<string, number>();
  /** When an arrow can start: both ends outlined (free ends are "ready"). */
  const edgeStart = (e: DiagramEdge): number | null => {
    let t = 0;
    for (const a of [e.source, e.target]) {
      if (a.kind === "free") continue;
      const s = slot.get(a.nodeId);
      if (!s) return null;
      t = Math.max(t, s.end - OUTLINE * 0.15);
    }
    return t;
  };
  let cursor = 0;
  for (const id of order) {
    let at = cursor;
    // Wait for an arrow arriving from an already-drawn shape: the arrow leaves
    // its source, and this shape inks in as the head lands.
    for (const e of incoming.get(id) ?? []) {
      // A free-standing tail gates nothing: that arrow draws once its bound
      // end exists (edgeStart below), never at t=0 ahead of the whole board.
      if (e.source.kind === "free") continue;
      const src = slot.get(e.source.nodeId);
      if (!src) continue;
      const leave = src.end - OUTLINE * 0.15;
      at = Math.max(at, leave + edgeDur.get(e.id)! * ARRIVAL);
      if (!edgeAt.has(e.id)) edgeAt.set(e.id, leave);
    }
    slot.set(id, { at, end: at + OUTLINE });
    cursor = at + STAGGER;
  }
  for (const e of edges) {
    if (edgeAt.has(e.id)) continue;
    edgeAt.set(e.id, edgeStart(e) ?? 0);
  }

  let end = 0;
  for (const s of slot.values()) end = Math.max(end, s.end + FILL);
  for (const e of edges) end = Math.max(end, edgeAt.get(e.id)! + edgeDur.get(e.id)!);
  // Compress to the budget (durations shrink less than gaps so strokes stay
  // readable on big boards).
  const k = end > BUDGET ? BUDGET / end : 1;
  const kd = Math.sqrt(k);

  const labelsStart = end * k + 80;
  const labelCount = order.length + edges.length;
  const lStep = Math.min(LABEL_STAGGER, LABEL_BUDGET / Math.max(1, labelCount));
  let li = 0;

  const nodesOut: InkNodeSlot[] = order.map((id) => {
    const s = slot.get(id)!;
    const outlineAt = s.at * k;
    const outlineDur = OUTLINE * kd;
    return {
      id,
      outlineAt,
      outlineDur,
      fillAt: outlineAt + outlineDur * FILL_OVERLAP,
      fillDur: FILL * kd,
      labelAt: labelsStart + lStep * li++,
      labelDur: LABEL,
    };
  });
  const edgesOut: InkEdgeSlot[] = edges
    .slice()
    .sort((a, b) => edgeAt.get(a.id)! - edgeAt.get(b.id)!)
    .map((e) => ({
      id: e.id,
      at: edgeAt.get(e.id)! * k,
      dur: edgeDur.get(e.id)! * kd,
      labelAt: labelsStart + lStep * li++,
      labelDur: LABEL,
    }));

  const total = labelsStart + lStep * Math.max(0, li - 1) + LABEL;
  const div = (v: number) => v / speed;
  return {
    nodes: nodesOut.map((s) => ({
      ...s, outlineAt: div(s.outlineAt), outlineDur: div(s.outlineDur), fillAt: div(s.fillAt),
      fillDur: div(s.fillDur), labelAt: div(s.labelAt), labelDur: div(s.labelDur),
    })),
    edges: edgesOut.map((s) => ({ ...s, at: div(s.at), dur: div(s.dur), labelAt: div(s.labelAt), labelDur: div(s.labelDur) })),
    total: div(total),
  };
}
