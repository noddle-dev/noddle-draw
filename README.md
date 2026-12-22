# ◇ noddle draw

[![CI](https://github.com/noddle-dev/noddle-draw/actions/workflows/deploy.yml/badge.svg)](https://github.com/noddle-dev/noddle-draw/actions/workflows/deploy.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Live](https://img.shields.io/badge/demo-draw.noddle.dev-7c3aed)](https://draw.noddle.dev)

![noddle draw: a migration architecture board with handwritten annotations, a speech-bubble note, the style panel and two collaborators' cursors](docs/media/hero.png)

**Open-source anonymous diagram board** — structured shapes and smart
connectors like Lucidchart, instant no-login drawing and link-sharing like
Excalidraw, plus an AI co-editor that edits the board with you (bring your
own API key).

> **▶ Try it now: <https://draw.noddle.dev>** — no sign-up, you're drawing
> in one second.

Part of the [**Noddle**](https://github.com/noddle-dev) open-source suite.

## See it in action

<table>
<tr>
<td width="50%"><b>Live collaboration</b>: guests share a link, see each other's cursors, and leave comment threads pinned to shapes.<br><img src="docs/media/collab.gif" alt="Two anonymous guests co-edit a board: one draws a box and an arrow and leaves a comment, the other replies"></td>
<td width="50%"><b>Pen, laser and eraser</b>: circle things with the pen, point with the laser (<code>K</code>), and sweep strokes away with the eraser.<br><img src="docs/media/tools.gif" alt="Drawing with the pen, pointing with the laser trail, erasing a stroke"></td>
</tr>
<tr>
<td><b>Library</b> (<code>L</code>): drag ready-made wireframe, diagram and cloud pieces onto the board.<br><img src="docs/media/library.gif" alt="Dragging a browser frame, search bar, buttons and AWS icons from the Library"></td>
<td><b>Animated connectors</b>: dots, dash, beam or pulse flows, picked from the style panel.<br><img src="docs/media/animated.gif" alt="Picking a dots, then beam, flow animation for an arrow on a system diagram"></td>
</tr>
<tr>
<td><b>AI-Noddle chat (BYOK)</b>: describe a change, and the board is edited for you. Your own key stays in your browser.<br><img src="docs/media/ai-chat.gif" alt="The AI-Noddle panel with starter prompts and the Add AI key dialog with free Gemini and Groq presets"></td>
<td><b>Shortcuts, zen and present</b>: press <code>?</code> for every shortcut, <code>⌥Z</code> for zen mode, and use Present to show pages as slides.<br><img src="docs/media/present.gif" alt="Keyboard shortcuts sheet, zen mode, then Present mode stepping through three pages"></td>
</tr>
</table>

## Draw together — the link is the invite

Share the board URL and people are co-editing instantly: shared cursors,
presence, live state sync over WebSocket, and comment threads pinned to
shapes. No accounts anywhere — your identity is auto-generated in your
browser (rename it in the Share dialog).

## Real diagramming, with living connectors

47 shape kinds (flowchart, geometric, block arrows, UML-lite), cloud stencils
(AWS · Azure · GCP · Databricks · network), sticky notes, standalone text,
images, containers, multi-page boards, 28 starter templates and your own saved
"My shapes" — plus a hand-drawn sketch mode and idle shape animations
(pulse/glow/breathe/wobble). Connectors are sharp, curved or elbow
(A\* auto-routing with draggable waypoints and a bend handle), snap onto
shapes as you draw them, and can **animate**: dash, dots, beam or pulse flows
to show data moving through your system.

## AI co-editor — your key, your browser (BYOK)

Chat with the board: *"add an error-handling branch"*, *"group these by
tier"*, image→diagram conversion (whiteboard photo → editable shapes),
text/Mermaid→diagram with an optional reference picture and a choice of
colour styles. Your key stays in **your browser's localStorage** and
rides each request as a header — the server proxies the call and never stores
it. A **Test** button proves the key works before you save it.

### Bring your own key

Pick a provider in the AI-key dialog, paste a key, and you're set. The model
field is optional — leave it blank for the provider's default.

| Provider | Default model | Vision (image→diagram) |
|---|---|---|
| Anthropic (Claude) | `claude-opus-5` | ✅ |
| OpenAI | `gpt-4o` | ✅ |
| Google Gemini | `gemini-2.5-flash` | ✅ |
| OpenRouter | you pick a `provider/model` slug | depends on model |
| Custom (OpenAI-compatible) | you set the base URL + model | depends on model |

### Free in ~2 minutes

Two one-click presets in the dialog set the provider/model/base for you — you
just paste a free key (no credit card):

- **Google Gemini** — `gemini-2.5-flash`, free key from
  [aistudio.google.com/apikey](https://aistudio.google.com/apikey). Best all
  round: vision + reliable JSON.
- **Groq** — `openai/gpt-oss-120b` on the [Groq](https://console.groq.com/keys)
  free tier via the Custom (OpenAI-compatible) provider. Blazing fast; text +
  JSON (use Gemini when you need to turn a photo into a diagram).

No key at all? If the operator has configured a server-side free pool
(`OPENROUTER_POOL_KEY`), key-less visitors ride it automatically; otherwise the
AI simply stays off until you add a key.

## Features

- ⚡ **Zero friction** — open the site, you're drawing. `/` reopens the board
  you were working on; the board URL is the sharing capability.
- ✏️ **Excalidraw-style editor** — one floating tool island (hand, select,
  rectangle, text, ellipse, arrow, diamond, pen, eraser, laser pointer, tool
  lock), a style panel on the left (colours, stroke, sloppiness, fonts, arrow
  types & heads, brush pressure/smoothing, layers, align, flip), a Library of
  ~100 ready-made pieces (`L`), and a ☰ File menu for everything else.
- 🎨 **Real diagramming** — 47 shapes + cloud stencils, rotation, grouping
  (`⌘G`), align/distribute, z-order, text wrap/formatting, type-to-edit,
  rubber-band select across shapes *and* connectors, grid & snap.
- ⌨️ **Command palette** (`⌘K`) — every action, tool, shape on the board, page,
  Library piece and recent board in one search box.
- 🗺 **Minimap** (`⌥M`) — see the whole board, drag to move the view.
- 🩻 **X-ray** (`⇧X`) — click a shape to switch it off and see what breaks with
  it, or colour the board by owner, tech or role.
- 🎬 **Replay drawing** (`⇧R`) — the page redraws itself in the order it flows.
- 👥 **Live collaboration** — shared cursors, follow someone's view, quick
  reactions, presence, per-page sync, anonymous comment threads pinned to shapes, live rename, and per-board
  **version history** with restore.
- ✦ **AI co-editor (BYOK)** — chat edits, text/Mermaid→diagram, whiteboard
  photo→editable shapes (background jobs), right-click "enrich with AI".
  Concurrent-edit safe: its changes merge onto your latest board instead of
  replacing it.
- 📤 **Export & import** — SVG, PNG (1×/2×/4×), animated GIF, per-page deck
  PNGs, Mermaid and a re-importable board JSON, framed as the page, fit to
  content or just the selection; imports board JSON, draw.io, Mermaid and SVG
  files and pasted images.
- 🖥 **Ways to show it** — Present mode (pages become slides), Zen mode
  (`⌥Z`, just the canvas), copy as PNG (`⌘⇧C`), read-only `/embed/{id}`
  iframes, and a `?` keyboard-shortcuts sheet.
- 🧩 **Agent-friendly** — a stdlib [MCP server](mcp/) (boards as
  `noddle://board/{id}` resources, tools for boards, versions, comments and
  AI generation, design/review prompts) lets AI agents edit boards through
  the REST API — the board URL is the capability, no tokens needed.

## Self-host in one command

```bash
docker compose up --build
# → http://localhost:8000  — start drawing, no sign-up
```

One container (FastAPI + prebuilt React SPA) plus Postgres.

Prefer a prebuilt image (no clone, no build)? Once the release image is
published to GHCR you can run it directly — single container, file storage,
no Postgres:

```bash
docker run -p 8000:8000 -v noddle_draw:/app/backend/storage ghcr.io/noddle-dev/noddle-draw:latest
```

Without Docker:

```bash
# backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r backend/requirements.txt
cd backend && uvicorn main:app --reload --port 8000

# frontend (dev server with hot reload, proxies /api → :8000)
cd web && npm install && npm run dev   # → http://localhost:5173
```

No database needed for local hacking — without `DATABASE_URL` everything
persists to `backend/storage/` files. Every server setting is optional and the
app degrades gracefully; see [`.env.example`](.env.example) for the full list.

## Architecture (short version)

Single deployable, clean layering:

- `backend/` — FastAPI, hexagonal: `api → services → domain`, with
  `infrastructure/` adapters (Postgres via psycopg, or plain files — chosen at
  boot). WebSocket rooms for live collab. Whitelist SVG sanitizer on every
  stored/generated SVG.
- `web/` — React + TypeScript (Vite). The editor engine (`editor-core/`) is
  pure TypeScript with no React/DOM dependencies; state is Zustand; features
  are vertical slices.
- `mcp/` — stdlib-only MCP server for AI agents.

Run the tests: `python -m pytest backend/tests mcp -q`, and in `web/`
`npm run typecheck`, `npm run check:logic`, `npm run check:gif`.

## Security

Boards are protected by unguessable URLs (capability links) — the same model
as Excalidraw share links: anyone with a board's link can view and co-edit it,
so treat the link as the secret it is. Uploaded and AI-generated SVG is
sanitized server-side, and BYOK AI keys live only in your browser — the server
never stores or logs them.

Found a vulnerability? Please report it privately — see
**[SECURITY.md](SECURITY.md)** for the reporting channel, scope, and threat
model. Don't open a public issue for security problems.

## Part of the Noddle suite

noddle draw is built and maintained by the [noddle-dev](https://github.com/noddle-dev)
organization. Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md)
(short version: English only, tests green, respect the layering).

## License

[MIT](LICENSE)
