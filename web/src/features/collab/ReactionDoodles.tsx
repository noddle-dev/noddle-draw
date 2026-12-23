/**
 * features/collab/ReactionDoodles — the eight live-reaction marks, drawn as
 * hand-inked doodles (marker fill + wobbly ink outline) to match the
 * sketchbook board look. Never emoji pictograms (CLAUDE.md "No AI-look icons").
 */
import type { ReactionKind } from "../../state/collabStore";

const INK = "#2d3142";

export const REACTION_LABELS: Record<ReactionKind, string> = {
  heart: "Love it",
  star: "Star",
  laugh: "Ha!",
  idea: "Idea",
  fire: "On fire",
  check: "Agreed",
  question: "Question",
  wow: "Wow",
};

function Shape({ kind }: { kind: ReactionKind }) {
  switch (kind) {
    case "heart":
      return (
        <>
          <path d="M12 20.1 C6.4 16.3 3.3 12.9 3.7 8.9 C4.1 5.5 8 4.4 10.3 6.7 C11 7.4 11.6 8.2 12 8.9 C12.6 7.6 13.7 6.3 15.1 5.8 C18.1 4.7 20.9 6.7 20.4 9.8 C19.9 13.2 16.9 16.5 12 20.1 Z"
            fill="#f58ba0" />
          <path d="M6.6 9.4 C6.8 8.3 7.6 7.6 8.6 7.5" stroke="#fff" strokeWidth="1.4" opacity=".8" />
        </>
      );
    case "star":
      return (
        <path d="M12 3.4 L14.4 8.7 L20.2 9.3 L15.8 13.1 L17.1 18.8 L12.1 15.9 L7 18.9 L8.2 13.2 L3.8 9.4 L9.6 8.6 Z"
          fill="#f7c948" />
      );
    case "laugh":
      return (
        <>
          <path d="M12 3.6 C16.9 3.4 20.5 7 20.4 12 C20.3 16.8 16.8 20.5 12 20.4 C7.1 20.3 3.5 16.9 3.6 12 C3.7 7.2 7.2 3.8 12 3.6 Z" fill="#f7c948" />
          <path d="M7.6 10 Q8.9 8.4 10.2 10 M13.8 10 Q15.1 8.4 16.4 10" />
          <path d="M7.4 13.2 C8.6 17.6 15.4 17.6 16.6 13.2 Z" fill="#fff" />
        </>
      );
    case "idea":
      return (
        <>
          <path d="M12 3.8 C8.6 3.7 6.4 6.3 6.6 9.3 C6.8 11.6 8.5 12.7 9.1 14.9 H14.9 C15.5 12.7 17.2 11.6 17.4 9.3 C17.6 6.3 15.4 3.9 12 3.8 Z" fill="#fde68a" />
          <path d="M9.3 17.3 H14.7 M10 19.9 H14" />
          <path d="M3 4.6 L4.6 5.8 M21 4.6 L19.4 5.8 M2.4 10 H4 M20 10 H21.6" />
        </>
      );
    case "fire":
      return (
        <>
          <path d="M12 20.6 C7.6 20.5 5.2 17.4 5.6 13.9 C6 10.6 8.6 9.6 8.9 6.3 C11.6 7.7 12.4 10 12.2 11.6 C13.2 10.6 13.6 8.4 13.2 3.6 C17.2 6.2 18.9 10.3 18.5 14.1 C18.1 17.8 15.8 20.7 12 20.6 Z" fill="#f59360" />
          <path d="M12 20.4 C9.9 20.3 9 18.6 9.4 16.9 C9.8 15.3 11.2 14.6 11.5 13 C13.4 14 14.6 15.8 14.4 17.6 C14.2 19.2 13.4 20.4 12 20.4 Z" fill="#fde68a" />
        </>
      );
    case "check":
      return (
        <>
          <path d="M12 3.7 C16.8 3.5 20.4 7.1 20.3 12 C20.2 16.8 16.7 20.4 11.9 20.3 C7 20.2 3.6 16.7 3.7 11.9 C3.8 7.3 7.3 3.9 12 3.7 Z" fill="#8fd6a8" />
          <path d="M7.6 12.4 L10.7 15.4 L16.6 8.6" strokeWidth="2.2" />
        </>
      );
    case "question":
      return (
        <>
          <path d="M12 3.7 C16.8 3.5 20.4 7.1 20.3 12 C20.2 16.8 16.7 20.4 11.9 20.3 C7 20.2 3.6 16.7 3.7 11.9 C3.8 7.3 7.3 3.9 12 3.7 Z" fill="#c9c6f5" />
          <path d="M9.4 9.4 C9.4 7.6 10.7 6.7 12.1 6.7 C13.7 6.8 14.8 7.8 14.7 9.2 C14.6 10.9 12.2 11.3 12.1 13.4" strokeWidth="2" />
          <path d="M12.1 16.6 L12.1 16.9" strokeWidth="2.6" />
        </>
      );
    case "wow":
      return (
        <>
          <path d="M12 3.6 C16.9 3.4 20.5 7 20.4 12 C20.3 16.8 16.8 20.5 12 20.4 C7.1 20.3 3.5 16.9 3.6 12 C3.7 7.2 7.2 3.8 12 3.6 Z" fill="#f7c948" />
          <circle cx="9" cy="10" r="1.3" fill={INK} stroke="none" />
          <circle cx="15" cy="10" r="1.3" fill={INK} stroke="none" />
          <path d="M12 13.2 C13.5 13.2 14 14.6 14 15.6 C14 16.8 13.2 17.6 12 17.6 C10.8 17.6 10 16.8 10 15.6 C10 14.6 10.5 13.2 12 13.2 Z" fill="#fff" />
          <path d="M6.6 6.4 Q7.8 5.4 9.2 5.8 M14.8 5.8 Q16.2 5.4 17.4 6.4" />
        </>
      );
  }
}

export function ReactionGlyph({ kind, size = 24 }: { kind: ReactionKind; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true"
      fill="none" stroke={INK} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <Shape kind={kind} />
    </svg>
  );
}

/** The picker trigger: a doodled smiley with a tiny "+" spark. */
export function ReactTriggerGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.6 11.4 C17.9 15.6 15.2 19.4 11 19.5 C6.9 19.6 4.3 16.4 4.4 12.2 C4.5 8.1 7.4 5.3 11.2 5.2" />
      <path d="M8 10.6 L8 11.1 M12.4 10.6 L12.4 11.1" strokeWidth="2.1" />
      <path d="M7.6 14.2 C8.9 16.4 12 16.5 13.4 14.1" />
      <path d="M18 3.4 V8.4 M15.5 5.9 H20.5" />
    </svg>
  );
}

/** "Following" eye mark for the pill / avatars. */
export function FollowEyeGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2.6 12.2 C5.2 7.4 8.4 5.6 12.1 5.6 C15.8 5.7 18.9 7.6 21.4 12 C18.8 16.6 15.7 18.5 12 18.4 C8.2 18.4 5.1 16.6 2.6 12.2 Z" />
      <path d="M12 9.2 C13.8 9.2 14.8 10.4 14.8 12 C14.8 13.7 13.6 14.8 12 14.8 C10.3 14.8 9.2 13.6 9.2 12 C9.2 10.5 10.3 9.2 12 9.2 Z" fill="currentColor" />
    </svg>
  );
}
