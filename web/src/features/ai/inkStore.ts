/**
 * features/ai/inkStore — "AI edits ink in".
 *
 * Objects that Noddle AI (the chat co-editor, or an MCP agent saving into the
 * live room) just added or changed get a short violet ink shimmer, so every
 * person on the board sees WHAT changed. Marks are ephemeral (never saved):
 * they live for INK_MS and are drawn by `AiInkLayer`.
 */
import { create } from "zustand";
import { broadcastInk, onCollabInk } from "../../state/collabStore";

export interface InkMark {
  key: string;
  kind: "node" | "edge";
  id: string;
  pageId: string | null;
  /** Monotonic stamp — a re-ink of the same object restarts its animation. */
  seq: number;
}

/** Visible lifetime; the CSS animation fades out just before this. */
export const INK_MS = 2600;
/** Above this many objects only the first ones shimmer (a full-board rewrite
 * would otherwise animate hundreds of strokes at once). */
const MAX_MARKS = 80;

interface InkState {
  marks: InkMark[];
  /** Screen-reader line for the latest ink burst. */
  announce: string;
}

export const useInkStore = create<InkState>(() => ({ marks: [], announce: "" }));

let seq = 0;

/** Highlight these objects locally (no broadcast). */
export function inkObjects(pageId: string | null, nodeIds: string[], edgeIds: string[]): void {
  const fresh: InkMark[] = [];
  for (const id of nodeIds) fresh.push({ key: `n:${id}`, kind: "node", id, pageId, seq: ++seq });
  for (const id of edgeIds) fresh.push({ key: `e:${id}`, kind: "edge", id, pageId, seq: ++seq });
  if (!fresh.length) return;
  const limited = fresh.slice(0, MAX_MARKS);
  const keys = new Set(limited.map((m) => m.key));
  const total = nodeIds.length + edgeIds.length;
  useInkStore.setState((s) => ({
    marks: [...s.marks.filter((m) => !keys.has(m.key)), ...limited].slice(-MAX_MARKS),
    announce: `AI-Noddle ${total === 1 ? "changed 1 object" : `changed ${total} objects`}`,
  }));
  const born = new Set(limited.map((m) => m.seq));
  setTimeout(() => {
    useInkStore.setState((s) => ({ marks: s.marks.filter((m) => !born.has(m.seq)) }));
  }, INK_MS);
}

/** An AI edit was applied here: ink it locally AND tell the room. */
export function inkAiEdit(pageId: string | null, nodeIds: string[], edgeIds: string[]): void {
  inkObjects(pageId, nodeIds, edgeIds);
  broadcastInk(pageId, nodeIds, edgeIds);
}

// Peers' AI edits (ink frames) and MCP agent saves land here.
onCollabInk((pageId, nodeIds, edgeIds) => inkObjects(pageId, nodeIds, edgeIds));
