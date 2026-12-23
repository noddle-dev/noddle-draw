/**
 * state/xrayStore — X-ray, a view-only way to question the board: "what breaks
 * if this goes down?" and "who owns what?". Nothing here is saved, broadcast,
 * put in history or exported.
 */
import { create } from "zustand";
import type { ImpactDirection, LensField } from "../editor-core/diagram";

export type XrayTab = "impact" | "lens";

interface XrayState {
  open: boolean;
  tab: XrayTab;
  /** Shapes switched off in the outage view. */
  down: string[];
  direction: ImpactDirection;
  field: LensField;
  /** Lens group isolated from the legend (its key), or null for all. */
  focus: string | null;
  show: (tab?: XrayTab, down?: string[]) => void;
  close: () => void;
  toggleDown: (id: string) => void;
}

export const useXrayStore = create<XrayState>((set) => ({
  open: false,
  tab: "impact",
  down: [],
  direction: "callers",
  field: "owner",
  focus: null,
  show: (tab, down) => set((s) => ({ open: true, tab: tab ?? s.tab, down: down ?? [], focus: null })),
  close: () => set({ open: false, down: [], focus: null }),
  toggleDown: (id) => set((s) => ({ down: s.down.includes(id) ? s.down.filter((x) => x !== id) : [...s.down, id] })),
}));
