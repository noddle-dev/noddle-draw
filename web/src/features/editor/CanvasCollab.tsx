/**
 * features/editor/CanvasCollab — canvas overlays.
 *
 * REAL: remote live cursors of everyone else in the document's WebSocket room
 * (content coords → screen via the shared camera; pruned when stale).
 * REAL: collapsible AI composer and conversation/status controls.
 */
import { useEffect, useRef, useState } from "react";
import { contentToStage } from "../../editor-core";
import { useAppStore } from "../../state/appStore";
import { useEditorStore } from "../../state/editorStore";
import { useCollabStore, type RemoteCursor } from "../../state/collabStore";
import { usePagesStore } from "../../state/pagesStore";
import { getAiKeyConfig } from "../../shared/api/client";
import { poolInfoSync } from "../../shared/poolConfig";
import { AiKeySettings } from "../ai/AiKeySettings";
import { SimpleChatStatus } from "./SimpleChatStatus";
import { askClaudeEdit } from "./claudeEdit";
import { LiveLayer } from "../collab/LiveLayer";

const STALE_MS = 6000;

function CursorArrow({ fill }: { fill: string }) {
  return (
    <svg width="20" height="22" viewBox="0 0 20 22">
      <path d="M2 2 L2 17 L6 13 L9 20 L12 18 L9 11 L15 11 Z" fill={fill} stroke="#fff" strokeWidth="1.2" />
    </svg>
  );
}

/** Remote teammates' cursors, mapped content→screen through the live camera. */
function RemoteCursors() {
  const cursors = useCollabStore((s) => s.cursors);
  const cam = useEditorStore((s) => s.cam); // re-render on pan/zoom
  const refs = useEditorStore((s) => s.refs);
  const activePageId = usePagesStore((s) => s.activeId);
  const [, forceTick] = useState(0);

  // prune stale cursors visually (peer idle / left without bye)
  useEffect(() => {
    const t = setInterval(() => forceTick((v) => v + 1), 2000);
    return () => clearInterval(t);
  }, []);
  void cam;

  if (!refs) return null;
  const now = Date.now();
  // Same-page only: a peer editing page B must not ghost over page A's
  // shapes. Null pageId = legacy client / no page context → show as before.
  const live = Object.values(cursors).filter(
    (c) =>
      now - c.at < STALE_MS &&
      (c.pageId == null || activePageId == null || c.pageId === activePageId),
  );

  return (
    <>
      {live.map((c: RemoteCursor) => {
        const p = contentToStage(refs.content, refs.host, c.x, c.y);
        return (
          <div
            key={c.id}
            className="collab-cursor"
            style={{ transform: `translate(${p.x}px, ${p.y}px)` }}
          >
            <CursorArrow fill={c.color} />
            <span className="name" style={{ background: c.color }}>{c.name}</span>
          </div>
        );
      })}
    </>
  );
}

export function CanvasCollab() {
  const collapsed = useAppStore((s) => s.canvasChatCollapsed);
  const chromeVisible = useAppStore((s) => !s.embedMode && !s.presenting && !s.zenMode);
  const launcherRef = useRef<HTMLButtonElement>(null);
  const setCollapsed = (on: boolean) => {
    useAppStore.getState().setCanvasChatCollapsed(on);
    requestAnimationFrame(() => on ? launcherRef.current?.focus() : inputRef.current?.focus());
  };
  const aiThinking = useAppStore((s) => s.aiThinking);
  const queuedChats = useAppStore((s) => s.queuedChats);
  // UNCONTROLLED input — same IME fix as the chat panel: a controlled value +
  // IME composition + store re-renders duplicated the last segment.
  const inputRef = useRef<HTMLInputElement>(null);
  const [keyModalOpen, setKeyModalOpen] = useState(false);
  // Embeds are passive views — no AI status strip / conversation toggle.
  const simple = !useAppStore((s) => s.embedMode);
  // Is the floating panel currently showing the conversation?
  const chatShown = useAppStore((s) => s.simplePanelOpen && s.rightTab === "claude");
  const toggleChat = () => {
    const app = useAppStore.getState();
    if (chatShown) app.setSimplePanelOpen(false);
    else {
      app.setRightTab("claude");
      app.setSimplePanelOpen(true);
    }
  };

  const sendToClaude = () => {
    const el = inputRef.current;
    const t = (el?.value ?? "").trim();
    if (!t) return;
    // BYOK gate — without a key the request can only 503; prompt for the key
    // and KEEP the draft so it sends after configuring.
    if (!getAiKeyConfig() && !(poolInfoSync()?.pool_ai)) {
      setKeyModalOpen(true);
      return;
    }
    // Point the chat panel at the conversation (progress surfaces in
    // SimpleChatStatus instead of popping a panel over the canvas). The
    // queue takes it from here, in order.
    useAppStore.getState().setRightTab("claude");
    if (el) el.value = "";
    askClaudeEdit(t);
  };

  const hint = aiThinking
    ? queuedChats > 0
      ? `✦ Editing… (${queuedChats} messages waiting) — keep typing`
      : "✦ Editing… — keep typing, messages will queue up"
    : "Ask AI-Noddle to edit the diagram…";

  return (
    <>
      <RemoteCursors />
      <LiveLayer />
      {chromeVisible && !collapsed && <SimpleChatStatus />}
      {chromeVisible && <>
      {collapsed && <button ref={launcherRef} className="canvas-chat-toggle" title="Show AI chat" aria-label="Show AI chat"
        aria-expanded={false} aria-controls="canvas-ai-composer" onClick={() => setCollapsed(false)}>
        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 5.5 h16 v11 H10 l-5 4 v-4 H4 Z M8 9 h8 M8 13 h5" />
        </svg>
        AI chat {aiThinking && <span className="chat-busy-dot" aria-label="AI is editing" />}
      </button>}
      <div id="canvas-ai-composer" className="canvas-chatbar" hidden={collapsed}>
        <span className="spark">✦</span>
        <input
          ref={inputRef}
          aria-label="Ask AI-Noddle"
          placeholder={hint}
          defaultValue=""
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) sendToClaude();
          }}
          onPaste={(e) => {
            // An image pasted into the mini bar belongs to the FULL chat
            // (attachment preview + send live there): route the focus over
            // and let the panel's own paste pipeline handle the file.
            const hasImage = Array.from(e.clipboardData.items).some((i) =>
              /^image\//.test(i.type),
            );
            if (hasImage) {
              e.preventDefault();
              useAppStore.getState().setRightTab("claude");
              useAppStore.getState().setSimplePanelOpen(true);
              // Re-dispatch on the panel textarea once it mounts.
              const dt = e.clipboardData;
              requestAnimationFrame(() => {
                const ta = document.querySelector<HTMLTextAreaElement>(".chat-input");
                if (!ta) return;
                ta.focus();
                ta.dispatchEvent(new ClipboardEvent("paste", {
                  clipboardData: dt,
                  bubbles: true,
                  cancelable: true,
                }));
              });
            }
          }}
        />
        {simple && (
          <button
            className={`chat-open${chatShown ? " active" : ""}`}
            title={chatShown ? "Hide the AI conversation" : "Open the AI conversation (history, Draw/Ask, AI key)"}
            aria-label={chatShown ? "Hide AI conversation" : "Open AI conversation"}
            aria-pressed={chatShown}
            onClick={toggleChat}
          >
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 6.2 C5.1 5.2, 18.8 5.1, 19 6.3 L18.9 14.6 C18.8 15.6, 12.4 15.5, 10.6 15.6 L7 18.8 L7.4 15.5 C5.7 15.5, 5 15.2, 5 14.5 Z" />
              <path d="M8.8 9.4 H15.2 M8.8 12 H13" />
            </svg>
          </button>
        )}
        <button className="send" aria-label="Send AI message" onClick={sendToClaude}>↑</button>
        <button className="chat-collapse" title="Hide AI chat" aria-label="Hide AI chat" aria-expanded={true}
          aria-controls="canvas-ai-composer" onClick={() => setCollapsed(true)}>
          <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="m5 7 5 5 5-5" /></svg>
        </button>
      </div>
      </>}
      {keyModalOpen && <AiKeySettings onClose={() => setKeyModalOpen(false)} />}
    </>
  );
}
