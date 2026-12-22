/**
 * features/generate/GenerateScreen — the "New with AI" flow.
 *
 * REAL AI wiring (no mock):
 *   • text / mermaid → POST /api/ai/text-to-diagram → diagramStore.loadDiagram
 *     (store-based, so it's applied before the editor even mounts).
 *   • sketch (image) → STAGED first (preview + enrichment prompt on the
 *     preview card), then each image goes to the background job queue
 *     (jobsStore.enqueueImageJob → /api/ai/jobs/image-to-svg). SketchHistory
 *     below the dropzone shows every past upload → the board it created.
 *
 * While the model works, DraftingTable shows a real clock over the awaited
 * request. Errors (e.g. 503 when no AI backend is available) surface inline
 * with the server's message.
 */
import { useEffect, useRef, useState } from "react";
import { BrandLogo } from "../../shared/ui";
import { api } from "../../shared/api/client";
import { aiErrorMessage } from "../../shared/aiError";
import { rememberBoard, useAppStore } from "../../state/appStore";
import { useDiagramStore } from "../../state/diagramStore";
import { useJobsStore } from "../../state/jobsStore";
import { BackendSelect } from "../ai/BackendSelect";
import { ALLOWED_TYPES, prepareImage } from "../editor/imageAttach";
import { morphIntoEditor } from "../../shared/viewTransition";
import { useEditorStore } from "../../state/editorStore";
import { DraftingTable, type DraftingState } from "./DraftingTable";

/** One picked-but-not-yet-converted sketch image (preview stage). */
interface StagedSketch {
  id: number;
  file: File;
  url: string; // object URL, revoked on remove/convert/unmount
}
let stageSeq = 0;

const EXAMPLES = [
  "A user logs in, the system verifies credentials against auth, then loads their dashboard.",
  "Payment authorization flow: validate card, run fraud check, authorize, write to ledger.",
  "KYC onboarding: submit ID, OCR extract, manual review if low confidence, approve.",
  "Incident response: alert fires, on-call triages, mitigate, post-mortem.",
];

// One-tap prompt scaffolds per diagram type. Each template encodes the layout
// hints the board model needs for that shape of diagram (e.g. a Gantt reads
// best as horizontal bars on a week grid, centered on the page) — the user
// just replaces the sample content.
const DIAGRAM_TYPES: { label: string; prompt: string }[] = [
  {
    label: "⇢ Flowchart",
    prompt:
      "A flowchart, left to right, centered on the page: Start → Validate input " +
      "→ decision 'Valid?' (No → Show error, back to Start; Yes → Process) → Save → Done.",
  },
  {
    label: "▤ Gantt chart",
    prompt:
      "A Gantt chart titled 'Product Launch Plan' on a Week 1..10 grid " +
      "(header cells + vertical gridlines, bars exactly aligned to their week " +
      "columns, task labels in a left column). Phase colors: Discovery — " +
      "Research w1-2, User interviews w2-3; Build — Design w3-4 (60%), " +
      "Frontend w4-7 (40%), Backend w4-8 (30%); Release — QA w7-9, Marketing " +
      "w6-9, Launch milestone diamond at w10. Dependency arrows: Research → " +
      "Design → Frontend, Backend → QA. Red 'Today' line at week 5.",
  },
  {
    label: "◫ Architecture",
    prompt:
      "A system architecture diagram, centered on the page: clients → API Gateway " +
      "→ services (Auth, Core, Billing) → databases and a message queue; label every arrow.",
  },
  {
    label: "♟ Org chart",
    prompt:
      "An org chart, a centered top-down tree: CEO at the top; CTO, CFO and COO below; " +
      "two teams under the CTO (Platform, Product) with 3 members each.",
  },
  {
    label: "✳ Mind map",
    prompt:
      "A mind map centered on the page: central topic 'Launch plan' with four branches " +
      "(Marketing, Engineering, Sales, Support), each branch with 2-3 child ideas.",
  },
];

/**
 * Style presets — shared by the text flow and the sketch flow, composed into
 * the prompt at SUBMIT time (never spliced into the textarea). The palette
 * presets carry concrete hexes and mirror the editor's DIAGRAM THEME swatches
 * (features/editor/data.ts THEMES), so a theme switch lands on familiar colors.
 */
const STYLE_PRESETS: {
  label: string;
  desc: string;
  directive: string;
  /** Server colour rules: "board" = the editor's draw palette (default);
   * omitted ⇒ "free" — the directive's own hexes decide. */
  palette?: "board";
}[] = [
  {
    label: "Board",
    desc: "The palette you draw with — hand-drawn, ink + soft colours (default)",
    directive: "",
    palette: "board",
  },
  {
    label: "Colorful",
    desc: "Each group gets its own hue family — vivid but readable",
    directive:
      "Style: vivid multi-color — give each group/branch/tier its own hue " +
      "family (blue #2563eb on #eef4ff, purple #7c3aed on #f4f0ff, green " +
      "#16a34a on #f0fdf4, amber #d97706 on #fffbeb, cyan #0891b2 on #ecfeff); " +
      "keep text dark on light fills.",
  },
  {
    label: "Monochrome",
    desc: "Grayscale only — hierarchy from stroke weight and fill depth",
    directive:
      "Style: monochrome — grayscale only (fills #f1f5f9/#e2e8f0, strokes " +
      "#334155, text #1e293b); no color hues, express hierarchy with stroke " +
      "weight and fill depth.",
  },
  {
    label: "Forest",
    desc: "Calm greens — good for org charts and process flows",
    directive:
      "Style: forest palette — greens (fills #f0fdf4/#dcfce7, strokes " +
      "#16a34a/#065f46, text #14532d); at most one amber #d97706 accent.",
  },
  {
    label: "Sunset",
    desc: "Warm ambers and reds — energetic, great for roadmaps",
    directive:
      "Style: sunset palette — warm tones (fills #fffbeb/#fef3c7, strokes " +
      "#d97706/#dc2626, text #7c2d12); reserve red for warnings/critical steps.",
  },
  {
    label: "Blueprint",
    desc: "Technical drawing — thin blue lines, dashed containers",
    directive:
      "Style: blueprint — technical drawing look (fills #eff6ff, thin strokes " +
      "#1e40af strokeWidth 1, dashed container borders, precise right-angle " +
      "connectors, terse uppercase labels).",
  },
  {
    label: "Hand-drawn",
    desc: "Sketchy strokes and sticky-note warmth",
    directive:
      'Style: hand-drawn sketch — set "sketch": true on every node, warm ' +
      "sticky-note fills (#fef9c3, #dcfce7, #dbeafe), rounded playful shapes.",
  },
  {
    label: "Minimal",
    desc: "White, thin strokes, lots of air — text first",
    directive:
      "Style: minimal — white #ffffff fills, thin #94a3b8 strokes, generous " +
      "spacing, no decoration or icons, let the labels carry the meaning.",
  },
];

/** Let the finished board ink itself onto the paper before the hand-over
 * (shorter when the user prefers less motion). */
const RESULT_SHOWCASE_MS = 1100;

function errText(err: unknown): string {
  return aiErrorMessage(err);
}

export function GenerateScreen() {
  const genMode = useAppStore((s) => s.genMode);
  const seedPrompt = useAppStore((s) => s.seedPrompt);
  const setGenMode = useAppStore((s) => s.setGenMode);
  const home = () => void useAppStore.getState().bootHome();
  const loadDiagram = useDiagramStore((s) => s.loadDiagram);

  const [prompt, setPrompt] = useState(seedPrompt);
  // ONE style pick shared by text + sketch flows — remembered per browser.
  const [style, setStyleState] = useState(() => {
    const saved = localStorage.getItem("noddle.genStyle");
    return STYLE_PRESETS.some((p) => p.label === saved) ? saved! : STYLE_PRESETS[0].label;
  });
  const setStyle = (v: string) => {
    setStyleState(v);
    localStorage.setItem("noddle.genStyle", v);
  };
  const [sketchPrompt, setSketchPrompt] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const statusRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!error && !notice) return;
    const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    statusRef.current?.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
  }, [error, notice]);
  // Reference image for the TEXT flow (paste or 📎) — visual guidance, the
  // text stays the instruction. Same downscale/cap pipeline as the chat attach.
  const [refImage, setRefImage] = useState<string | null>(null);
  const refFileRef = useRef<HTMLInputElement>(null);
  const attachRef = async (file: File | undefined | null) => {
    if (!file) return;
    if (!ALLOWED_TYPES.test(file.type)) {
      setError("Reference must be a PNG, JPEG or WebP image.");
      return;
    }
    try {
      setRefImage(await prepareImage(file));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const fileRef = useRef<HTMLInputElement>(null);
  // The drafting-table state (null = not generating). `runRef` identifies the
  // CURRENT run: "Stop waiting" or leaving the screen bumps it, so a late
  // response can never load into — and autosave over — whatever board the
  // user opened meanwhile (it used to call loadDiagram + openInEditor blindly).
  const [draft, setDraft] = useState<DraftingState | null>(null);
  const runRef = useRef(0);
  const paperRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => setPrompt(seedPrompt), [seedPrompt]);
  useEffect(() => () => {
    runRef.current++;
    useAppStore.getState().stopGenerating();
  }, []);

  const stopWaiting = () => {
    runRef.current++;
    setDraft(null);
    useAppStore.getState().stopGenerating();
    setNotice("Stopped waiting. If AI-Noddle finishes, the board will appear under ☰ → Open recent.");
  };

  /** The active style preset's prompt directive ("" for Board). */
  const styleDirective = () =>
    STYLE_PRESETS.find((p) => p.label === style)?.directive ?? "";
  /** Its colour rules — a preset with its own hexes runs palette-free. */
  const stylePalette = (): "board" | "free" =>
    STYLE_PRESETS.find((p) => p.label === style)?.palette ?? "free";

  const generateDiagram = async () => {
    if (!prompt.trim() || draft) return;
    setError(null);
    setNotice(null);
    const run = ++runRef.current;
    const live = () => runRef.current === run;
    const startedAt = Date.now();
    setDraft({
      phase: "drafting",
      startedAt,
      answeredAt: null,
      source: genMode === "mermaid" ? "Mermaid code" : refImage ? "description + reference image" : "description",
      result: null,
    });
    useAppStore.getState().startGenerating(1);
    try {
      // Style rides as a prefix in TEXT mode only — a directive inside Mermaid
      // input would corrupt the syntax the model is asked to convert.
      const directive = genMode === "mermaid" ? "" : styleDirective();
      const fullText = directive ? `${directive}\n\n${prompt}` : prompt;
      const res = await api.textToDiagram(fullText, genMode === "mermaid" ? "mermaid" : "text", {
        // Reference image rides along in TEXT mode only.
        image: genMode === "mermaid" ? undefined : refImage ?? undefined,
        palette: stylePalette(),
      });
      const answeredAt = Date.now();
      const showcase = live();
      if (showcase) {
        setDraft((d) => d && { ...d, phase: "result", answeredAt, result: { nodes: res.nodes, edges: res.edges } });
      }
      // Persist as a REAL document so the board gets a shareable /d/{id} URL
      // (and a live-collab room) from the very first moment. Still created
      // after "Stop waiting": the model did the work, so the board is kept.
      const name = prompt.trim().slice(0, 60) || "AI diagram";
      const saving = api.create({
        name,
        diagram: { nodes: res.nodes, edges: res.edges },
      });
      if (showcase) {
        await new Promise((r) => window.setTimeout(r, window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? 250 : RESULT_SHOWCASE_MS));
        if (live()) setDraft((d) => d && { ...d, phase: "saving" });
      }
      const meta = await saving;
      if (!live()) {
        // Detached run: list it under recent boards, don't hijack the screen.
        rememberBoard(meta.id, meta.name);
        return;
      }
      setDraft((d) => d && { ...d, phase: "opening" });
      useAppStore.getState().stopGenerating();
      runRef.current++; // the run is complete — unmount cleanup must not matter
      morphIntoEditor(
        paperRef.current,
        () => {
          loadDiagram(res.nodes, res.edges);
          useAppStore.getState().openInEditor(meta.id);
        },
        { ready: () => useEditorStore.getState().docId === meta.id, waitMs: 320 },
      );
    } catch (err) {
      if (!live()) return;
      setDraft(null);
      useAppStore.getState().stopGenerating();
      setError(errText(err));
    }
  };

  // ---- sketch staging: picking files shows PREVIEWS first — the enrichment
  // prompt sits ON the preview card, and conversion only starts on Convert.
  // The conversions themselves still run in the background job queue.
  const [staged, setStaged] = useState<StagedSketch[]>([]);
  const [dzHot, setDzHot] = useState(false);
  // ref mirror so the unmount cleanup revokes the LATEST staged object URLs
  const stagedRef = useRef<StagedSketch[]>([]);
  stagedRef.current = staged;
  useEffect(
    () => () => {
      for (const s of stagedRef.current) URL.revokeObjectURL(s.url);
    },
    [],
  );

  const stageFiles = (files: File[]) => {
    setError(null);
    const imgs = files.filter((f) => f.type.startsWith("image/"));
    if (imgs.length === 0) return;
    setStaged((s) => [
      ...s,
      ...imgs.map((file) => ({ id: ++stageSeq, file, url: URL.createObjectURL(file) })),
    ]);
  };
  const removeStaged = (id: number) => {
    setStaged((s) => {
      const gone = s.find((x) => x.id === id);
      if (gone) URL.revokeObjectURL(gone.url);
      return s.filter((x) => x.id !== id);
    });
  };
  const convertStaged = () => {
    const enqueue = useJobsStore.getState().enqueueImageJob;
    // The style preset is composed in HERE, at submit time (never spliced into
    // the textarea). Board (the default) sends no directive.
    const prompt = [styleDirective(), sketchPrompt].filter(Boolean).join("\n").trim();
    for (const s of staged) {
      enqueue(s.file, prompt, stylePalette());
      URL.revokeObjectURL(s.url);
    }
    setStaged([]);
  };

  return (
    <div className="gen">
      <div className="gen-topbar">
        <button className="gen-logo" onClick={() => home()}>
          <span className="brand-mark"><BrandLogo /></span> NODDLE
        </button>
        <span className="crumb-sep">/</span>
        <span className="crumb-txt">New diagram</span>
        <div className="spacer" />
        <button className="btn" onClick={() => home()}>Cancel</button>
      </div>

      <div className="gen-scroll">
        <div className="gen-inner">
          <div className="gen-hero">
            <div className="mark">✦</div>
            <h1>What do you want to diagram?</h1>
            <p>AI-Noddle drafts it in seconds — you refine it together on the canvas.</p>
          </div>

          <div className="gen-tabs">
            <button className={`gen-tab${genMode === "text" ? " active" : ""}`} onClick={() => setGenMode("text")}>✎ Describe in text</button>
            <button className={`gen-tab${genMode === "sketch" ? " active" : ""}`} onClick={() => setGenMode("sketch")}>◲ Upload a sketch</button>
            <button className={`gen-tab${genMode === "mermaid" ? " active" : ""}`} onClick={() => setGenMode("mermaid")}>{"{ }"} From code</button>
          </div>

          {/* Status sits right under the tabs: at the page foot (its old spot) a
              failed generation's error was below the fold — nothing seemed to happen. */}
          <div ref={statusRef}>
          {notice && !error && <p className="gen-notice" role="status">{notice}</p>}
          {error && (
            <p role="alert" style={{ margin: "0 0 14px", color: "var(--danger)", fontSize: 13, lineHeight: 1.5, textAlign: "center" }}>
              {error}
            </p>
          )}
          </div>

          {genMode === "text" && (
            <div
              onPaste={(e) => {
                // Catch image pastes ANYWHERE on the text card — pasting with
                // focus outside the textarea used to be silently ignored.
                const item = Array.from(e.clipboardData.items).find((i) => ALLOWED_TYPES.test(i.type));
                const f = item?.getAsFile();
                if (f) {
                  e.preventDefault();
                  void attachRef(f);
                }
              }}
            >
              <div className="gen-card">
                <textarea
                  className="gen-textarea"
                  placeholder={"Describe your diagram in plain language…\ne.g. A user logs in, the system verifies credentials against auth, then loads their dashboard.\n(Paste or attach an image as visual reference.)"}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onPaste={(e) => {
                    const item = Array.from(e.clipboardData.items).find((i) => ALLOWED_TYPES.test(i.type));
                    const f = item?.getAsFile();
                    if (f) {
                      e.preventDefault();
                      void attachRef(f);
                    }
                  }}
                />
                {refImage && (
                  <div className="gen-ref-preview">
                    <img src={refImage} alt="reference" />
                    <span className="muted">Reference image — the AI uses it as visual guidance</span>
                    <button className="rm" title="Remove reference" onClick={() => setRefImage(null)}>✕</button>
                  </div>
                )}
                <input
                  ref={refFileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  hidden
                  onChange={(e) => {
                    void attachRef(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                {/* Style presets — visual skin for the generated board. */}
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", padding: "10px 14px 0" }}>
                  {STYLE_PRESETS.map((p) => (
                    <button
                      key={p.label}
                      className={`chip${style === p.label ? " active" : ""}`}
                      title={p.desc}
                      onClick={() => setStyle(p.label)}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <div className="gen-card-foot">
                  <button
                    className={`btn btn-ghost gen-attach${refImage ? " on" : ""}`}
                    title="Attach a reference image (or paste one into the prompt)"
                    aria-label="Attach reference image"
                    onClick={() => refFileRef.current?.click()}
                  >
                    <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M13.5 5.5 L7 12 a2.4 2.4 0 0 0 3.4 3.4 L17 8.8 a4 4 0 0 0-5.6-5.6 L4.6 10" />
                    </svg>
                  </button>
                  <BackendSelect />
                  <div className="spacer" />
                  <button className="btn btn-grad" disabled={!prompt.trim()} onClick={() => void generateDiagram()}>✦ Generate diagram</button>
                </div>
              </div>
              <div className="gen-examples">
                <div className="lbl">Diagram type</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 14 }}>
                  {DIAGRAM_TYPES.map((t) => (
                    <button
                      key={t.label}
                      className={`chip${prompt === t.prompt ? " active" : ""}`}
                      onClick={() => setPrompt(t.prompt)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <div className="lbl">Try an example</div>
                {EXAMPLES.map((ex) => (
                  <button key={ex} className="example" onClick={() => setPrompt(ex)}>
                    <span className="spark">✦</span>
                    <span style={{ flex: 1 }}>{ex}</span>
                    <span className="arr">→</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {genMode === "mermaid" && (
            <div className="gen-card">
              <textarea
                className="gen-textarea mono"
                placeholder={"graph TD;\n  A[User] --> B{Auth?};\n  B -->|yes| C[Dashboard];\n  B -->|no| D[Login];"}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
              <div className="gen-card-foot">
                <BackendSelect />
                <div className="spacer" />
                <button className="btn btn-grad" disabled={!prompt.trim()} onClick={() => void generateDiagram()}>✦ Render diagram</button>
              </div>
            </div>
          )}

          {genMode === "sketch" && (
            <div>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                multiple
                hidden
                onChange={(e) => {
                  stageFiles(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />

              {staged.length > 0 ? (
                /* PREVIEW stage: the picked images with the enrichment prompt
                   attached to them — nothing converts until “Convert”. */
                <div className="gen-card sketch-stage" style={{ marginBottom: 14 }}>
                  <div className="sketch-stage-grid">
                    {staged.map((s) => (
                      <div key={s.id} className="sketch-stage-item">
                        <img src={s.url} alt={s.file.name} />
                        <span className="nm" title={s.file.name}>{s.file.name}</span>
                        <button className="rm" title="Remove" onClick={() => removeStaged(s.id)}>✕</button>
                      </div>
                    ))}
                    <button
                      className="sketch-stage-add"
                      title="Add more images"
                      onClick={() => fileRef.current?.click()}
                    >
                      ＋<span>Add</span>
                    </button>
                  </div>
                  <div className="props-label" style={{ marginTop: 14 }}>
                    Enrichment prompt (optional) — applies to every image above
                  </div>
                  <textarea
                    className="gen-textarea"
                    style={{ minHeight: 64 }}
                    placeholder={"Add details for the AI to redraw it more beautifully…\ne.g.: use a blue color palette, rounded corners, add labels, left→right layout, group by infrastructure tier"}
                    value={sketchPrompt}
                    onChange={(e) => setSketchPrompt(e.target.value)}
                  />
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
                    {STYLE_PRESETS.map((p) => (
                      <button
                        key={p.label}
                        className={`chip${style === p.label ? " active" : ""}`}
                        title={p.desc}
                        onClick={() => setStyle(p.label)}
                      >
                        {p.label}
                      </button>
                    ))}
                  </div>
                  <div className="gen-card-foot">
                    <BackendSelect />
                    <button className="btn btn-grad" onClick={convertStaged}>
                      ✦ Convert {staged.length > 1 ? `${staged.length} images` : "to board"}
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className={`dropzone${dzHot ? " hot" : ""}`}
                  onDragOver={(e) => { e.preventDefault(); setDzHot(true); }}
                  onDragLeave={() => setDzHot(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDzHot(false);
                    stageFiles(Array.from(e.dataTransfer.files ?? []));
                  }}
                >
                  <div className="ic">◲</div>
                  <div className="t">Drop your sketch here</div>
                  <div className="d">
                    Whiteboard, drafts, old wireframes — PNG/JPG. You’ll see a <b>preview
                    first</b> to add an enrichment prompt; conversion then runs in a
                    background queue (keep working, even reload) with progress in the
                    “✦ Image → board” tray.
                  </div>
                  <button className="btn btn-grad" onClick={() => fileRef.current?.click()}>
                    ✦ Choose images
                  </button>
                </div>
              )}

              <SketchHistory />
            </div>
          )}

        </div>
      </div>

      {draft && <DraftingTable ref={paperRef} state={draft} onStop={stopWaiting} />}
    </div>
  );
}

function timeAgo(epoch: number): string {
  const s = Math.max(0, Date.now() / 1000 - epoch);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

/**
 * Upload history: every sketch this browser converted (server-side job
 * records, so it survives reloads) shown as “uploaded image → resulting
 * board” pairs — a done row opens its board.
 */
function SketchHistory() {
  const jobs = useJobsStore((s) => s.jobs);
  const loadHistory = useJobsStore((s) => s.loadHistory);
  const dismiss = useJobsStore((s) => s.dismiss);
  const openInEditor = useAppStore((s) => s.openInEditor);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  if (jobs.length === 0) return null;
  return (
    <div className="sketch-hist">
      <div className="lbl">Upload history</div>
      <div className="sketch-hist-grid">
        {jobs.map((j) => {
          const src = j.previewUrl || j.thumb;
          const open = j.status === "done" && !!j.docId;
          const running = j.status === "queued" || j.status === "processing";
          return (
            <div
              key={j.id}
              className={`sketch-hist-card${open ? " openable" : ""}`}
              onClick={open ? () => openInEditor(j.docId!) : undefined}
              onKeyDown={open ? (e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openInEditor(j.docId!); }
              } : undefined}
              tabIndex={open ? 0 : undefined}
              role={open ? "button" : undefined}
              aria-label={open ? `Open the board created from ${j.name}` : undefined}
              title={open ? "Open the board created from this image" : undefined}
            >
              <div className="imgs">
                {src ? (
                  <img className="shot" src={src} alt="" loading="lazy" />
                ) : (
                  <span className="shot ph">◲</span>
                )}
                <span className="arr">→</span>
                {open ? (
                  <img
                    className="shot"
                    src={`/api/documents/${j.docId}/export.svg`}
                    alt=""
                    loading="lazy"
                  />
                ) : (
                  <span className={`shot ph${j.status === "error" ? " err" : ""}`}>
                    {j.status === "error" ? "✕" : "…"}
                  </span>
                )}
              </div>
              <div className="meta">
                <span className="nm" title={j.prompt || j.name}>{j.name}</span>
                <span className="sub">
                  {open
                    ? `Board created · ${timeAgo(j.createdAt)}`
                    : running
                      ? "Converting…"
                      : j.error || "Failed"}
                </span>
              </div>
              {!running && (
                <button
                  className="jobs-x"
                  title="Remove from history"
                  onClick={(e) => { e.stopPropagation(); dismiss(j.id); }}
                >
                  ✕
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
