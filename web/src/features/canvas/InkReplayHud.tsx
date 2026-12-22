/**
 * features/canvas/InkReplayHud — the quiet chip shown while the page draws
 * itself: a pen doodle, a hand-drawn progress stroke and a Skip button.
 * Mounted inside the canvas host, so it exists in the editor, Present, Zen
 * and embeds alike. It never takes focus (the board keeps its keys); the
 * Skip button is a real button for keyboard/AT users, and a polite live
 * region announces start/finish.
 */
import { useEffect, useRef } from "react";
import { inkReplayProgress, stopInkReplay, useInkReplay } from "./inkReplay";

/** A slightly wobbly baseline — the progress "ink" is drawn along it. */
const TRACK = "M3 7.2 C 18 4.6, 30 9.4, 46 6.6 S 74 4.4, 90 7.4 S 112 9.2, 125 6.2";

export function InkReplayHud() {
  const playing = useInkReplay((s) => s.playing);
  const inkRef = useRef<SVGPathElement>(null);
  const liveRef = useRef<HTMLDivElement>(null);
  const wasPlaying = useRef(false);

  useEffect(() => {
    if (playing) {
      wasPlaying.current = true;
      if (liveRef.current) liveRef.current.textContent = "Replaying the board. Press Escape to skip.";
    } else if (wasPlaying.current) {
      wasPlaying.current = false;
      if (liveRef.current) liveRef.current.textContent = "Replay finished.";
    }
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      // pathLength=1 → the dash offset IS the remaining fraction
      inkRef.current?.style.setProperty("stroke-dashoffset", String(1 - inkReplayProgress()));
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  return (
    <>
      <div className="sr-only" aria-live="polite" ref={liveRef} />
      {playing && (
        <div className="ink-replay-hud" data-editor-only="1">
          <svg className="ink-replay-mark" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            {/* doodle pen: barrel + nib + a little ink curl */}
            <path d="M15.6 3.8 L20.2 8.4 L9.4 19.2 L4.2 20 L4.9 14.6 Z" />
            <path d="M13.4 6.1 L17.9 10.6" />
            <path d="M4.6 19.6 C 7 17.8, 6.4 21.6, 9.2 21.2" className="curl" />
          </svg>
          <span className="ink-replay-label">Ink replay</span>
          <svg className="ink-replay-track" viewBox="0 0 128 13" width="128" height="13" aria-hidden="true">
            <path d={TRACK} className="rail" />
            <path d={TRACK} className="ink" pathLength={1} ref={inkRef} />
          </svg>
          <button type="button" className="ink-replay-skip" onClick={() => stopInkReplay()} title="Skip (Esc)">
            Skip <kbd>Esc</kbd>
          </button>
        </div>
      )}
    </>
  );
}
