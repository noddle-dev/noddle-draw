/**
 * features/collab/LiveLayer — the live-presence overlays on the canvas:
 *
 *  • Follow mode — click a collaborator's avatar and my camera tracks their
 *    viewport and page (smoothly; instantly under reduced motion), framed in
 *    their colour with a "Following NAME" pill. Any pan/zoom of my own, Esc,
 *    the pill's ×, or entering Present stops it. While someone follows ME,
 *    this layer streams my visible content rect (and nothing otherwise).
 *  • Live reactions — float up from the sender's cursor for everyone.
 *  • AI ink — the violet shimmer over objects Noddle AI just touched.
 *
 * Mounted once by CanvasCollab; renders in Zen and Present too (reactions
 * from the audience land on the presenter's screen). Embeds never join a
 * room, so nothing here ever fires there.
 */
import { useEffect, useRef, useState } from "react";
import { clampZoom, contentToStage, screenToContent, type Camera } from "../../editor-core";
import {
  followPeer, onCollabFollow, sendView, useCollabStore, type PeerView, type Reaction,
} from "../../state/collabStore";
import { useEditorStore } from "../../state/editorStore";
import { usePagesStore } from "../../state/pagesStore";
import { useAppStore } from "../../state/appStore";
import { AiInkLayer } from "../ai/AiInkLayer";
import { FollowEyeGlyph, REACTION_LABELS, ReactionGlyph } from "./ReactionDoodles";

const reducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** My visible content rect (what a follower should see). */
function myView(): PeerView | null {
  const refs = useEditorStore.getState().refs;
  if (!refs) return null;
  const r = refs.host.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const tl = screenToContent(refs.content, r.left, r.top);
  const br = screenToContent(refs.content, r.right, r.bottom);
  return { pageId: usePagesStore.getState().activeId, x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y };
}

/** Camera that shows the leader's rect centred and fully inside my viewport. */
function cameraFor(v: PeerView): Camera | null {
  const st = useEditorStore.getState();
  const refs = st.refs;
  const ctm = refs?.content.getScreenCTM();
  if (!refs || !ctm || !(v.w > 0) || !(v.h > 0)) return null;
  const r = refs.host.getBoundingClientRect();
  // content → stage = s·(cam.x + cam.z·p) + o — derive s/o from the live CTM
  // so this stays right whatever wraps the camera group.
  const s = st.cam.z ? ctm.a / st.cam.z : 1;
  if (!(s > 0)) return null;
  const ox = ctm.e - r.left - s * st.cam.x;
  const oy = ctm.f - r.top - s * st.cam.y;
  const z = clampZoom(Math.min(r.width / v.w, r.height / v.h) / s);
  const cx = v.x + v.w / 2, cy = v.y + v.h / 2;
  return { z, x: (r.width / 2 - ox) / s - z * cx, y: (r.height / 2 - oy) / s - z * cy };
}

/** Drives my camera while following; streams my view while followed. */
function useFollowDriver() {
  useEffect(() => {
    let target: Camera | null = null;
    let raf = 0;
    let driving = false; // our own setCam / page switch — not "the user moved"
    let lastSet: Camera | null = null;

    const set = (cam: Camera) => {
      driving = true;
      lastSet = cam;
      try {
        useEditorStore.getState().setCam(cam);
      } finally {
        driving = false;
      }
    };
    const step = () => {
      raf = 0;
      if (!target || useCollabStore.getState().following == null) return;
      const cur = useEditorStore.getState().cam;
      const k = 0.2; // ≈ 200ms settle at 60fps
      const next: Camera = {
        x: cur.x + (target.x - cur.x) * k,
        y: cur.y + (target.y - cur.y) * k,
        z: cur.z * Math.pow(target.z / cur.z, k),
      };
      const done = Math.abs(next.x - target.x) < 0.5 && Math.abs(next.y - target.y) < 0.5
        && Math.abs(next.z / target.z - 1) < 0.002;
      set(done ? target : next);
      if (!done) raf = requestAnimationFrame(step);
    };

    onCollabFollow({
      leaderView: (v) => {
        const pages = usePagesStore.getState();
        if (v.pageId && v.pageId !== pages.activeId && pages.pages.some((p) => p.id === v.pageId)) {
          driving = true;
          try {
            pages.switchPage(v.pageId);
          } finally {
            driving = false;
          }
          lastSet = useEditorStore.getState().cam;
        }
        const cam = cameraFor(v);
        if (!cam) return;
        target = cam;
        if (reducedMotion()) set(cam);
        else if (!raf) raf = requestAnimationFrame(step);
      },
      followerJoined: () => {
        const v = myView();
        if (v) sendView(v);
      },
    });

    // My own pan/zoom (anything that changes the camera that isn't us) ends
    // follow mode; so does starting a presentation.
    const unCam = useEditorStore.subscribe((st, prev) => {
      if (st.cam === prev.cam || driving || st.cam === lastSet) return;
      if (useCollabStore.getState().following != null) {
        target = null;
        followPeer(null);
      }
    });
    const unPresent = useAppStore.subscribe((st, prev) => {
      if (st.presenting && !prev.presenting && useCollabStore.getState().following != null) followPeer(null);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && useCollabStore.getState().following != null) followPeer(null);
    };
    window.addEventListener("keydown", onKey);

    // Leader side: stream my view (throttled, trailing) while anyone follows.
    let viewTimer: ReturnType<typeof setTimeout> | null = null;
    const pushView = () => {
      if (viewTimer || !useCollabStore.getState().followers.length) return;
      viewTimer = setTimeout(() => {
        viewTimer = null;
        const v = myView();
        if (v) sendView(v);
      }, 70);
    };
    const unView = useEditorStore.subscribe((st, prev) => { if (st.cam !== prev.cam) pushView(); });
    const unPage = usePagesStore.subscribe((st, prev) => { if (st.activeId !== prev.activeId) pushView(); });
    window.addEventListener("resize", pushView);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (viewTimer) clearTimeout(viewTimer);
      onCollabFollow({ leaderView: null, followerJoined: null });
      unCam();
      unPresent();
      unView();
      unPage();
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", pushView);
    };
  }, []);
}

function FollowChrome() {
  const following = useCollabStore((s) => s.following);
  const leader = useCollabStore((s) => s.peers.find((p) => p.id === s.following));
  const note = useCollabStore((s) => s.followNote);
  const [shownNote, setShownNote] = useState<string | null>(null);

  useEffect(() => {
    if (!note) return;
    setShownNote(note);
    const t = setTimeout(() => {
      setShownNote(null);
      useCollabStore.setState({ followNote: null });
    }, 3200);
    return () => clearTimeout(t);
  }, [note]);

  if (following != null && leader) {
    const color = leader.color || "#6965db";
    return (
      <>
        <div className="follow-frame" style={{ ["--follow" as string]: color }} aria-hidden="true" />
        <div className="follow-pill" role="status" style={{ ["--follow" as string]: color }}>
          <span className="follow-dot" aria-hidden="true">{leader.name.replace(/^Guest-/, "").slice(0, 2).toUpperCase()}</span>
          <FollowEyeGlyph />
          <span>Following <b>{leader.name}</b></span>
          <button className="follow-stop" onClick={() => followPeer(null)}
            title="Stop following (Esc)" aria-label={`Stop following ${leader.name}`}>
            <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M6.4 6.2 L17.6 17.9 M17.5 6.3 L6.3 17.7" />
            </svg>
          </button>
        </div>
      </>
    );
  }
  return shownNote ? <div className="follow-pill follow-note" role="status">{shownNote}</div> : null;
}

function FloatingReaction({ r }: { r: Reaction }) {
  const refs = useEditorStore((s) => s.refs);
  useEditorStore((s) => s.cam); // follow the board while it floats
  // Each reaction drifts a little differently (stable per key).
  const drift = ((r.key * 37) % 9) - 4;
  if (!refs) return null;
  const p = contentToStage(refs.content, refs.host, r.x, r.y);
  return (
    <div className="live-react" style={{ transform: `translate(${p.x}px, ${p.y}px)` }}>
      <div className="live-react-inner" style={{ ["--drift" as string]: `${drift * 4}px`, ["--tilt" as string]: `${drift * 3}deg` }}>
        <span className="live-react-glyph"><ReactionGlyph kind={r.kind} size={38} /></span>
        {!r.mine && <span className="live-react-name" style={{ background: r.color }}>{r.name}</span>}
      </div>
    </div>
  );
}

function Reactions() {
  const reactions = useCollabStore((s) => s.reactions);
  const activePage = usePagesStore((s) => s.activeId);
  const last = reactions[reactions.length - 1];
  const live = reactions.filter((r) => r.pageId == null || activePage == null || r.pageId === activePage);
  const announceRef = useRef("");
  if (last && !last.mine) announceRef.current = `${last.name} reacted: ${REACTION_LABELS[last.kind]}`;
  return (
    <>
      {live.map((r) => <FloatingReaction key={r.key} r={r} />)}
      <div className="collab-sr" role="status" aria-live="polite">{announceRef.current}</div>
    </>
  );
}

export function LiveLayer() {
  useFollowDriver();
  return (
    <>
      <AiInkLayer />
      <Reactions />
      <FollowChrome />
    </>
  );
}
