/**
 * state/collabStore — REAL live collaboration client.
 *
 * Connects to the backend room ``/ws/documents/{docId}`` (same origin — anyone
 * with the /d/{id} share link joins, no auth). State frames carry the author's
 * read base, so only changed object fields are applied (see
 * backend app/api/collab.py). HTTP/MCP edits publish into the same room;
 * same-field conflicts are last-write-wins.
 *
 *   outgoing: hello (identity) · state (on local diagram change, throttled)
 *             · cursor (content coords, throttled) · follow / view (follow
 *             mode) · react (ephemeral reactions) · ink (AI-touched ids)
 *   incoming: init (room state for late joiners) · state (apply to
 *             diagramStore with an echo-suppression flag) · cursor/presence/bye
 *             · follow / view / react / ink (presence-only, never persisted)
 *
 * Reconnects: edits made while the socket is down are NOT marked as sent —
 * on the next ``init`` the server's page is merged three-way against the last
 * state both sides agreed on, then the offline edits go out as one frame.
 *
 * The random guest identity is auto-generated once into localStorage — a
 * stable per-browser "user" without any login (rename via the Share dialog).
 */
import { mergeRemotePage, type LivePage } from "./collabMerge";
import { create } from "zustand";
import { useDiagramStore } from "./diagramStore";
import { pauseHistory } from "./diagramHistory";

/** Per-TAB connection id. Dedups presence across RECONNECTS of this page
 * (network blip, rename → disconnect+connect) while letting two tabs of the
 * same browser coexist as two peers — a browser-wide id (localStorage) made
 * tabs evict each other in a 2s kick loop. Module-scoped on purpose: a clean
 * reload closes the socket (no ghost) and mints a fresh id. */
const tabId = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `t-${Math.random().toString(36).slice(2, 12)}`;
  }
})();

export interface Peer {
  id: number;
  name: string;
  color: string;
  kind?: "user" | "agent" | "guest";
  /** Server-derived mark for agents (e.g. "claude" when the agent is Claude). */
  icon?: "claude";
}

export interface RemoteCursor extends Peer {
  x: number;
  y: number;
  /** last update (ms) — stale cursors are pruned */
  at: number;
  /** The sender's active page — cursors only render for viewers of the SAME
   * page (null = legacy client, shown everywhere). */
  pageId?: string | null;
}

/** Fixed reaction set — the server validates against the same list. */
export const REACTIONS = ["heart", "star", "laugh", "idea", "fire", "check", "question", "wow"] as const;
export type ReactionKind = (typeof REACTIONS)[number];

export interface Reaction {
  key: number;
  kind: ReactionKind;
  x: number;
  y: number;
  pageId: string | null;
  name: string;
  color: string;
  mine: boolean;
}

/** A leader's visible content rect (follow mode). */
export interface PeerView {
  pageId: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface CollabState {
  connected: boolean;
  you: number | null;
  peers: Peer[];
  cursors: Record<number, RemoteCursor>;
  /** Peer id this client is following (camera tracks their viewport). */
  following: number | null;
  /** Why follow mode last ended on its own (leader left …) — a toast line. */
  followNote: string | null;
  /** Peer ids currently following ME (I stream my viewport while non-empty). */
  followers: number[];
  /** Floating reactions on screen right now (pruned after the animation). */
  reactions: Reaction[];
}

export const useCollabStore = create<CollabState>(() => ({
  connected: false,
  you: null,
  peers: [],
  cursors: {},
  following: null,
  followNote: null,
  followers: [],
  reactions: [],
}));

// ---- guest identity ---------------------------------------------------------

const COLORS = ["#ec4899", "#d97706", "#16a34a", "#0891b2", "#7c3aed", "#dc2626"];

/** Rename this browser's identity (Share dialog); keeps the current color. */
export function setGuestName(name: string): void {
  const identity = {
    name: name.trim().slice(0, 40) || "Guest",
    color: getIdentity().color,
  };
  try {
    localStorage.setItem("noddle-user", JSON.stringify(identity));
  } catch {
    /* ignore */
  }
}

/** This browser's anonymous identity — auto-generated AND persisted on first
 * read (Excalidraw-style), so drawing needs zero prompts.
 * Reads the old sessionStorage key as a migration. */
export function getIdentity(): { name: string; color: string } {
  try {
    const raw = localStorage.getItem("noddle-user") ?? sessionStorage.getItem("noddle-user");
    if (raw) {
      const v = JSON.parse(raw) as { name?: string; color?: string };
      if (v && typeof v.name === "string" && v.name) {
        return { name: v.name, color: v.color || COLORS[0] };
      }
    }
  } catch {
    /* ignore */
  }
  const identity = {
    name: `Guest-${Math.random().toString(16).slice(2, 6)}`,
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
  };
  try {
    localStorage.setItem("noddle-user", JSON.stringify(identity));
  } catch {
    /* storage blocked — a fresh ephemeral identity per read is fine */
  }
  return identity;
}

// ---- connection lifecycle ---------------------------------------------------

let ws: WebSocket | null = null;
let currentDocId: string | null = null;
/** True while applying a remote state → the local subscriber must not re-send. */
let applyingRemote = false;
export const isApplyingRemote = () => applyingRemote;
const sentPages = new Map<string, LivePage>();
/** Local edits happened while the socket was down — resend after ``init``. */
let dirtyOffline = false;
let reconnectDelay = 1000;
const deferredRemovals = new Set<string>();
let sendTimer: ReturnType<typeof setTimeout> | null = null;
let cursorLast = 0;
let unsubscribe: (() => void) | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function wsUrl(docId: string): string {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return `${proto}://${location.host}/ws/documents/${docId}`;
}

function sendJson(payload: unknown): boolean {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

// Multi-page: the live diagram is one PAGE of the doc. Broadcasts carry the
// page id so peers only apply state for the page they're viewing (editing a
// different page won't clobber theirs). Page switches load a page into the
// diagram programmatically — those mutations must NOT broadcast.
let localPageId: string | null = null;
/** Last cursor position sent — replayed on page switch (see below). */
let lastCursor: { x: number; y: number } | null = null;

/** The active page id — set by pagesStore on load/switch. */
export function setLocalPageId(id: string | null): void {
  const changed = id !== localPageId;
  localPageId = id;
  // Re-announce the cursor under the NEW page immediately — otherwise the
  // last frame (stamped with the old page) keeps a ghost cursor on screens
  // still viewing that page until it goes stale.
  if (changed && lastCursor) {
    sendJson({ t: "cursor", ...lastCursor, pageId: localPageId });
  }
}

// Live board-name sync: broadcast a rename to the room, and route incoming
// renames to a handler the editor registers.
let onRemoteName: ((name: string) => void) | null = null;
export function onCollabName(handler: ((name: string) => void) | null): void {
  onRemoteName = handler;
}

// State frames for a page the viewer is NOT on: pagesStore registers here to
// merge them into its cache (avoids a module cycle) — dropping them left the
// viewer's cache stale, and the next save overwrote the peer's work.
let onRemotePageState:
  | ((pageId: string, diagram: LivePage, base?: LivePage, removedNodes?: string[], removedEdges?: string[]) => void)
  | null = null;
export function onCollabPageState(h: typeof onRemotePageState): void {
  onRemotePageState = h;
}

// Comment sync: the backend pushes the full comment list after every REST
// mutation; commentsStore registers here (avoids a module cycle).
let onRemoteComments: ((comments: unknown[]) => void) | null = null;
export function onCollabComments(
  handler: ((comments: unknown[]) => void) | null,
): void {
  onRemoteComments = handler;
}
export function broadcastName(name: string): void {
  sendJson({ t: "meta", name: name.slice(0, 120) });
}

/** Run a programmatic diagram swap (page switch) without echoing it to peers. */
export function suppressDiagramBroadcast(fn: () => void): void {
  const prev = applyingRemote;
  applyingRemote = true;
  try {
    fn();
  } finally {
    applyingRemote = prev;
  }
}

/** Throttled (trailing) full-state broadcast + the ids removed since last send. */
function scheduleStateSend() {
  if (sendTimer) return;
  sendTimer = setTimeout(() => {
    sendTimer = null;
    // Socket down (reconnecting): do NOT advance the sent base — the frame
    // would be dropped, and treating it as delivered meant the offline edits
    // never reached the room (and the reconnect init overwrote them).
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      dirtyOffline = true;
      return;
    }
    const s = useDiagramStore.getState();
    const diagram = { nodes: Object.values(s.nodes).filter((n) => !deferredRemovals.has(n.id)),
      edges: Object.values(s.edges).filter((e) => ![e.source, e.target].some((a) => "nodeId" in a && deferredRemovals.has(a.nodeId))) };
    const baseDiagram = sentPages.get(localPageId ?? "p1") ?? { nodes: [], edges: [] };
    const nodeIds = new Set(Object.keys(s.nodes)), edgeIds = new Set(Object.keys(s.edges));
    const removedNodeIds = baseDiagram.nodes.map((n) => (n as { id: string }).id).filter((id) => !nodeIds.has(id));
    const removedEdgeIds = baseDiagram.edges.map((e) => (e as { id: string }).id).filter((id) => !edgeIds.has(id));
    sentPages.set(localPageId ?? "p1", structuredClone(diagram));
    sendJson({
      t: "state",
      pageId: localPageId,
      diagram, baseDiagram,
      removedNodeIds,
      removedEdgeIds,
    });
  }, 120);
}

function rememberRemote(pageId: string, diagram: LivePage, base?: LivePage, rmN: string[] = [], rmE: string[] = []) {
  const previous = sentPages.get(pageId) ?? { nodes: [], edges: [] };
  sentPages.set(pageId, mergeRemotePage(previous, diagram, base, rmN, rmE));
}

function applyRemoteState(diagram: LivePage, removedNodeIds: string[] = [], removedEdgeIds: string[] = [], base?: LivePage) {
  const ds = useDiagramStore.getState();
  const merged = mergeRemotePage({ nodes: Object.values(ds.nodes), edges: Object.values(ds.edges) },
                                 diagram, base, removedNodeIds, removedEdgeIds);
  const keepNodes = new Set(merged.nodes.map((n) => (n as { id: string }).id));
  const keepEdges = new Set(merged.edges.map((e) => (e as { id: string }).id));
  if (ds.draggingId && !keepNodes.has(ds.draggingId)) deferredRemovals.add(ds.draggingId);
  suppressDiagramBroadcast(() => pauseHistory(() => {
    ds.applyPatch({
      removeNodeIds: Object.keys(ds.nodes).filter((id) => !keepNodes.has(id) && id !== ds.draggingId),
      removeEdgeIds: Object.keys(ds.edges).filter((id) => !keepEdges.has(id)),
    });
    useDiagramStore.getState().mergeDiagram(merged.nodes as never, merged.edges as never);
  }));
}

export function connectCollab(docId: string): void {
  if (currentDocId === docId && ws && ws.readyState <= WebSocket.OPEN) return;
  disconnectCollab();
  currentDocId = docId;
  reconnectDelay = 1000;
  reopen(docId);
}

/** Open the socket for ``docId`` — the first connect AND every reconnect
 * (which must keep ``sentPages``: it is the base for the three-way init). */
function reopen(docId: string): void {
  unsubscribe?.();
  unsubscribe = null;
  const socket = new WebSocket(wsUrl(docId));
  ws = socket;

  socket.onopen = () => {
    reconnectDelay = 1000;
    // First connect: the loaded board IS the common base. On a reconnect keep
    // the last agreed base so ``init`` can merge three-way (offline edits on
    // my side, unseen peer edits on the server's) instead of overwriting.
    if (!sentPages.has(localPageId ?? "p1")) {
      const ds = useDiagramStore.getState();
      sentPages.set(localPageId ?? "p1", { nodes: Object.values(ds.nodes), edges: Object.values(ds.edges) });
    }
    // The server evicts any prior connection carrying this tab's id, so a
    // reconnect (network blip, rename) never leaves a duplicate "ghost" of
    // you in the presence list.
    sendJson({ t: "hello", ...getIdentity(), clientId: tabId, pageId: localPageId });
    useCollabStore.setState({ connected: true });
  };

  socket.onmessage = (ev) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(ev.data));
    } catch {
      return;
    }
    switch (msg.t) {
      case "init": {
        useCollabStore.setState({ you: (msg.you as number) ?? null });
        const diagram = msg.diagram as LivePage | null;
        const pages = (msg.pages as Array<LivePage & { id: string }>) ?? [];
        const local = localPageId ?? "p1";
        // The last state both sides agreed on for MY page (pre-disconnect).
        const agreed = sentPages.get(local);
        for (const page of pages) {
          if (page.id === local) continue;
          rememberRemote(page.id, page);
          onRemotePageState?.(page.id, page);
        }
        // The server falls back to its FIRST page when it doesn't know mine
        // (a page created locally and not yet sent) — never paint another
        // page's shapes over the one I'm on.
        const initPage = (msg.pageId as string | null) ?? null;
        const samePage = initPage == null || localPageId == null || initPage === localPageId;
        if (samePage && diagram && Array.isArray(diagram.nodes)) {
          // Three-way: only what changed on the server since ``agreed`` is
          // applied — my offline edits survive and are re-sent below.
          applyRemoteState(diagram, [], [], agreed);
          sentPages.set(local, structuredClone({ nodes: diagram.nodes, edges: diagram.edges ?? [] }));
        }
        if (dirtyOffline) {
          dirtyOffline = false;
          scheduleStateSend();
        }
        break;
      }
      case "presence": {
        const peers = (msg.users as Peer[]) ?? [];
        const ids = new Set(peers.map((p) => p.id));
        const st = useCollabStore.getState();
        const leader = st.following != null ? st.peers.find((p) => p.id === st.following) : undefined;
        useCollabStore.setState({
          peers,
          followers: st.followers.filter((id) => ids.has(id)),
          ...(st.following != null && !ids.has(st.following)
            ? { following: null, followNote: `${leader?.name ?? "They"} left — stopped following` }
            : {}),
        });
        break;
      }
      case "follow": {
        const id = msg.id as number, target = msg.target as number | null;
        const st = useCollabStore.getState();
        const others = st.followers.filter((f) => f !== id);
        useCollabStore.setState({ followers: target != null && target === st.you ? [...others, id] : others });
        if (target != null && target === st.you) onFollowerJoined?.();
        break;
      }
      case "view": {
        if (msg.id === useCollabStore.getState().following) {
          onLeaderView?.({
            pageId: (msg.pageId as string | null) ?? null,
            x: Number(msg.x), y: Number(msg.y), w: Number(msg.w), h: Number(msg.h),
          });
        }
        break;
      }
      case "react": {
        if (typeof msg.kind === "string" && (REACTIONS as readonly string[]).includes(msg.kind)) {
          pushReaction({
            kind: msg.kind as ReactionKind,
            x: Number(msg.x), y: Number(msg.y),
            pageId: (msg.pageId as string | null) ?? null,
            name: String(msg.name ?? "Someone"),
            color: String(msg.color ?? "#6965db"),
            mine: false,
          });
        }
        break;
      }
      case "ink": {
        const pid = (msg.pageId as string | null) ?? null;
        const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
        onRemoteInk?.(pid, ids(msg.nodeIds), ids(msg.edgeIds));
        break;
      }
      case "state": {
        // Apply state for the page the viewer is on; frames for OTHER pages
        // go to the pages cache instead (a peer editing another page must not
        // overwrite mine — but dropping their frames made MY next save
        // overwrite THEIRS). null pageId = legacy single-page → always apply.
        const pid = (msg.pageId as string | null) ?? null;
        const diagram = msg.diagram as { nodes: unknown[]; edges: unknown[] };
        if (!diagram || !Array.isArray(diagram.nodes)) break;
        if (pid !== null && localPageId !== null && pid !== localPageId) {
          const base = msg.baseDiagram as LivePage | undefined;
          const rmN = (msg.removedNodeIds as string[]) ?? [], rmE = (msg.removedEdgeIds as string[]) ?? [];
          rememberRemote(pid, diagram, base ?? undefined, rmN, rmE);
          onRemotePageState?.(pid, diagram, base ?? undefined, rmN, rmE);
          break;
        }
        rememberRemote(pid ?? localPageId ?? "p1", diagram, (msg.baseDiagram as LivePage) ?? undefined,
          (msg.removedNodeIds as string[]) ?? [], (msg.removedEdgeIds as string[]) ?? []);
        // An MCP agent (e.g. Claude) saved this page: ink in what it touched.
        const actor = msg.actor as { kind?: string } | undefined;
        if (actor?.kind === "agent") {
          const changed = changedIds(diagram, msg.baseDiagram as LivePage | undefined);
          onRemoteInk?.(pid, changed.nodes, changed.edges);
        }
        applyRemoteState(
          diagram,
          (msg.removedNodeIds as string[]) ?? [],
          (msg.removedEdgeIds as string[]) ?? [],
          (msg.baseDiagram as LivePage) ?? undefined,
        );
        break;
      }
      case "meta": {
        // Live board-name sync — a peer renamed the board.
        const name = typeof msg.name === "string" ? msg.name : null;
        if (name) onRemoteName?.(name);
        break;
      }
      case "comments": {
        // A peer created/edited/resolved a comment — apply the full list.
        if (Array.isArray(msg.comments)) onRemoteComments?.(msg.comments);
        break;
      }
      case "cursor": {
        const c = msg as unknown as RemoteCursor;
        useCollabStore.setState((s) => ({
          cursors: { ...s.cursors, [c.id]: { ...c, at: Date.now() } },
        }));
        break;
      }
      case "bye": {
        const id = msg.id as number;
        useCollabStore.setState((s) => {
          const cursors = { ...s.cursors };
          delete cursors[id];
          return { cursors };
        });
        break;
      }
    }
  };

  socket.onclose = (ev) => {
    if (ws !== socket) return; // a newer connection already replaced this one
    useCollabStore.setState({ connected: false, peers: [], cursors: {}, following: null, followers: [] });
    // 4001 = superseded by a newer connection with our own id — reconnecting
    // would just evict that one back (kick loop). Let the newer one live.
    if (ev.code === 4001) return;
    // 4403/4404: access revoked or board gone — retrying every few seconds
    // forever would only hammer the server with doomed handshakes.
    if (ev.code === 4403 || ev.code === 4404) {
      currentDocId = null;
      return;
    }
    // Auto-reconnect while this doc is still open (network blip, deploy),
    // with jittered exponential backoff (1s → 15s).
    if (currentDocId === docId && !reconnectTimer) {
      const delay = reconnectDelay * (0.75 + Math.random() * 0.5);
      reconnectDelay = Math.min(15000, reconnectDelay * 2);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (currentDocId === docId) {
          ws = null; // let connectCollab open a fresh socket (keeps sentPages)
          reopen(docId);
        }
      }, delay);
    }
  };
  socket.onerror = () => socket.close();

  // Broadcast local diagram edits (drag, add, style, delete, …).
  unsubscribe = useDiagramStore.subscribe((state, prev) => {
    if (applyingRemote) return;
    if (prev.draggingId && prev.draggingId !== state.draggingId && deferredRemovals.has(prev.draggingId)) {
      const id = prev.draggingId;
      deferredRemovals.delete(id);
      suppressDiagramBroadcast(() => pauseHistory(() => useDiagramStore.getState().applyPatch({ removeNodeIds: [id] })));
      return;
    }
    if (state.nodes !== prev.nodes || state.edges !== prev.edges) {
      scheduleStateSend();
    }
  });
}

export function disconnectCollab(): void {
  currentDocId = null;
  sentPages.clear();
  deferredRemovals.clear();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (sendTimer) {
    clearTimeout(sendTimer);
    sendTimer = null;
  }
  unsubscribe?.();
  unsubscribe = null;
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
  dirtyOffline = false;
  useCollabStore.setState({
    connected: false, you: null, peers: [], cursors: {},
    following: null, followNote: null, followers: [], reactions: [],
  });
}

/**
 * Force a state broadcast of the CURRENT diagram (e.g. after a version
 * restore, which loads pages through suppressed programmatic swaps that the
 * normal change-subscriber deliberately ignores).
 */
export function broadcastDiagramNow(): void {
  scheduleStateSend();
}

/** Send the local pointer position (content coords), throttled to ~25/s.
 * Carries the active page id so peers on OTHER pages don't render it. */
export function sendCursor(x: number, y: number): void {
  const now = Date.now();
  if (now - cursorLast < 40) return;
  cursorLast = now;
  lastCursor = { x, y };
  sendJson({ t: "cursor", x, y, pageId: localPageId });
}

// ---- follow mode -------------------------------------------------------------

let onLeaderView: ((v: PeerView) => void) | null = null;
let onFollowerJoined: (() => void) | null = null;
/** The follow driver registers here (camera lives in editorStore). */
export function onCollabFollow(h: {
  leaderView: ((v: PeerView) => void) | null;
  followerJoined: (() => void) | null;
}): void {
  onLeaderView = h.leaderView;
  onFollowerJoined = h.followerJoined;
}

/** Start following a peer (or ``null`` to stop). ``note`` = why it stopped. */
export function followPeer(id: number | null, note: string | null = null): void {
  const st = useCollabStore.getState();
  if (id === st.following) return;
  if (id != null && (id === st.you || !st.peers.some((p) => p.id === id))) return;
  useCollabStore.setState({ following: id, followNote: id == null ? note : null });
  sendJson({ t: "follow", target: id });
}

/** Stream my visible content rect — only while somebody follows me. */
export function sendView(v: PeerView): void {
  if (!useCollabStore.getState().followers.length) return;
  sendJson({ t: "view", ...v });
}

// ---- live reactions ----------------------------------------------------------

let reactionSeq = 0;
const REACTION_MS = 2200;
let lastReactAt = 0;

function pushReaction(r: Omit<Reaction, "key">): void {
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) return;
  const key = ++reactionSeq;
  useCollabStore.setState((s) => ({ reactions: [...s.reactions.slice(-29), { ...r, key }] }));
  setTimeout(() => {
    useCollabStore.setState((s) => ({ reactions: s.reactions.filter((x) => x.key !== key) }));
  }, REACTION_MS);
}

/** Send a reaction from my cursor (or the given content point). Client-side
 * throttle mirrors the server's bucket so a held key can't flood the room. */
export function sendReaction(kind: ReactionKind, at?: { x: number; y: number }): boolean {
  const now = Date.now();
  if (now - lastReactAt < 250) return false;
  lastReactAt = now;
  const p = at ?? lastCursor;
  if (!p) return false;
  const me = getIdentity();
  pushReaction({ kind, x: p.x, y: p.y, pageId: localPageId, name: me.name, color: me.color, mine: true });
  sendJson({ t: "react", kind, x: p.x, y: p.y, pageId: localPageId });
  return true;
}

/** Last pointer position on the board (content coords), if any. */
export const lastCursorPoint = () => lastCursor;

// ---- AI ink ------------------------------------------------------------------

let onRemoteInk: ((pageId: string | null, nodeIds: string[], edgeIds: string[]) => void) | null = null;
/** The ink layer registers here (avoids a module cycle). */
export function onCollabInk(h: typeof onRemoteInk): void {
  onRemoteInk = h;
}

/** Tell the room which objects an AI edit just touched. Sent after the
 * throttled state frame so peers usually have the shapes when it lands. */
export function broadcastInk(pageId: string | null, nodeIds: string[], edgeIds: string[]): void {
  if (!nodeIds.length && !edgeIds.length) return;
  setTimeout(() => sendJson({ t: "ink", pageId, nodeIds: nodeIds.slice(0, 400), edgeIds: edgeIds.slice(0, 400) }), 180);
}

function changedIds(next: LivePage, base?: LivePage): { nodes: string[]; edges: string[] } {
  const diff = (now: unknown[], before: unknown[] = []) => {
    const old = new Map(before.map((o) => [(o as { id: string }).id, JSON.stringify(o)]));
    return now.filter((o) => old.get((o as { id: string }).id) !== JSON.stringify(o)).map((o) => (o as { id: string }).id);
  };
  return { nodes: diff(next.nodes, base?.nodes), edges: diff(next.edges, base?.edges) };
}
