# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

**noddle** — open-source ANONYMOUS diagram board (React SPA + FastAPI), live at
draw.noddle.dev. Excalidraw model: no accounts, no login — visiting `/` opens
your most recent board (or mints one); the board URL is the sharing
capability. Live collaboration, anonymous comments, and a BYOK AI co-editor
whose key lives client-side.

```
noddle/
├── backend/   FastAPI (clean architecture: api → services → domain,
│              infrastructure adapters: Postgres via psycopg OR plain files)
├── web/       React + TypeScript (Vite) SPA
├── mcp/       stdlib MCP server (agents edit boards via the REST API, no tokens)
└── Dockerfile / docker-compose.yml   single-container deploy + postgres:16
```

## Run / build / test

```bash
# backend (from repo root)
python3 -m venv .venv && source .venv/bin/activate   # needs Python ≥3.10
pip install -r backend/requirements.txt              # + requirements-dev.txt for tests
cd backend && uvicorn main:app --reload --port 8000  # main.py is a shim → app.main:app

# frontend dev
cd web && npm install && npm run dev     # :5173, proxies /api → :8000
npm run typecheck && npm run build       # web/dist (served by the backend)

# tests (run from repo root; conftest.py adds backend/ to sys.path)
python -m pytest backend/tests -q        # in-memory file adapters by default
python -m pytest backend/tests/test_authz.py::test_edit_policy_grants_view_and_edit
PG_TEST_DSN=postgres://... python -m pytest backend/tests -q   # exercise Pg adapters
```

There is no Python linter/formatter config checked in; match surrounding style.
Frontend gates: `npm run typecheck` (`tsc --noEmit`), `npm run check:logic`
(X-ray, replay, palette logic) and `npm run check:gif` — there is no ESLint config.

## Architecture

### Access model (the whole story)
- No users, sessions, teams or billing. `services/auth.py` is ~50 lines:
  a frozen guest `Principal` (+ `GUEST` singleton, used for audit/presence) and
  `can(action, meta)` — `link_policy "edit"` ⇒ view+edit, `"view"` ⇒ view,
  anything else (legacy `"private"` rows) ⇒ denied. `owner_id` survives on
  `DocumentMeta` only to read old rows; it grants nothing.
- Every board created through the API is `link_policy="edit"` — the URL is the
  capability. There is NO board listing endpoint (link access ≠ discovery),
  no DELETE, no policy toggle: nobody is more trusted than anyone else with
  the link. Recents live in the browser (`noddle.lastBoardId`,
  `noddle.recentBoards` in localStorage).
- Client identity is auto-generated into `localStorage["noddle-user"]`
  (`collabStore.getIdentity()`), renameable in the Share dialog; it rides
  collab `hello`, comments (`guest_name`/`guest_color`) and save attribution
  (`SaveBody.author_name`).

### Backend layering (enforced by convention, not tooling)
- Dependency rule: `api → services → domain`. `infrastructure` implements
  domain **ports** (`domain/repository.py`); `domain` imports nothing outward.
- `create_app()` in `app/main.py` is the **composition root** — the only place
  that picks adapters and wires services into `app.state.*`.
- **Never crash at boot.** `_build_repositories` tries Postgres when
  `DATABASE_URL` is set and reachable, else file adapters with a warning.
  Missing AI config degrades the endpoint to 503, never a boot failure.
- Postgres mode also wires the DB-backed ledgers (`pg_ledgers.py`):
  `PgAuditStore` (ops audit log) + `PgAIJobStore` (AI job history). Tables
  from the old accounts build are left untouched but no longer created.

### Live merge, agent presence, PNG capture
- `DocumentService` keeps an in-memory LIVE diagram per open collab room
  (`begin_live`/`end_live`/`apply_live_page`; `GET /api/documents/{id}` reads
  it). WS `state` frames and `PUT` saves that carry their read base
  (`baseDiagram` / `base_diagram`) are 3-way merged per field by
  `domain/diagram_merge.py`; base-less frames/saves stay full-state LWW.
  Without a base, `expected_updated_at` → 409 `DocumentConflict`. Writes are
  serialized by the service lock. Saves are pushed into the room
  (`collab.publish_document_save`). The web client tracks its bases in
  `collabStore` (`sentPages`) / `editorStore` (`savedDiagramBase`) and merges
  remote frames with `state/collabMerge.ts`.
- `POST /api/documents/{id}/presence {name}` (MCP `join_board`) shows an
  agent in presence (`kind:"agent"`, `icon:"claude"` when the name says
  Claude); `PUT … {agent:true}` does the same for 30 s on save.
- `POST /api/documents/{id}/capture` renders one saved page to PNG via
  headless Chromium + `web/dist/capture.js` (built by `web/build-capture.mjs`
  from `features/diagram/capture.tsx`, offline, CSP-locked; also returns
  `edge_routes` + browser-measured `text_metrics`/`edge_label_metrics` for the
  MCP DOM lint; optional `node_ids` crops tightly ⇒ `cropped:true`). No
  browser/bundle ⇒ 503.

### Semantic metadata (MCP 2.1)
- Three optional, bounded levels: diagram root `metadata`, page `metadata`,
  node/edge `meta` (`types.ts` DiagramMetadata/PageMetadata/ObjectMeta;
  sanitizers in `domain/diagram_metadata.py`, applied by `_validate_diagram`
  and the AI normalizer; root metadata merges three-way key by key in
  `diagram_merge`; `apply_live_page` keeps it). Never rendered on exports.
- `pagesStore` carries both levels through load/switch/duplicate/save. Quiet
  UI: title-island `SemanticPopover` (board + active page), inspector /
  DrawStylePanel "Semantics" (`SemanticFields.tsx`), on-canvas
  `SemanticBadge` (editor-only) — pure rules in `editor-core/diagram/semantics.ts`.
- MCP (`mcp/noddle_mcp.py` 2.1.0, still anonymous/no tokens): `patch_board`
  (atomic ops + `set_metadata`, category colors, auto_fit/auto_layout,
  `capture=true` ⇒ PNG + DOM lint in one call), `read_board_summary`
  (geometry-free semantic read), `noddle://style-guide`, and the MCP Apps
  card `ui://noddle/preview` (`_meta.ui.resourceUri`). Every write still
  sends `author_name` + `agent:true`. Tests: `test_mcp_v2.py`,
  `test_diagram_metadata.py`.
- Fonts are bundled OFL TTFs (`web/src/assets/fonts`, `shared/fonts.ts`) and
  embedded into SVG/PNG/GIF exports and captures.

### AI / BYOK (client-side keys)
- BYOK is PER-REQUEST: the browser keeps `{provider,key,model,base}` in
  `localStorage["noddle.aiKey"]` and sends `X-AI-Provider/X-AI-Key/X-AI-Model/
  X-AI-Base` headers; `api/ai.py::_resolve_backend` validates them
  (provider ∈ `AI_PROVIDERS` in `services/ai.py`; `openrouter` is a preset
  base+model, `custom` needs `X-AI-Base`). The server never stores or logs the
  key. New AI headers must also be added to CORS `allow_headers` in `main.py`.
- No key → fallback chain in `_resolve_backend`: Databricks pool when
  `AIService.pool_available()` → `FreePool` (`services/pool.py`, OpenRouter
  `:free` models via `OPENROUTER_POOL_KEY`) → 503. FreePool fails closed
  behind per-IP rate limits, a global daily budget and optional Cloudflare
  Turnstile (`TURNSTILE_SECRET` set ⇒ requests need `X-Turnstile-Token`);
  its counters are in-memory (another single-instance dependency).
- `edit_diagram` asks for add/update/delete ops (`_apply_ops`: an update merges
  onto the stored object); text/image→diagram emit the full board model.
  `services/diagram_layout.py` then repairs overlaps, after an edit only for
  objects it added. `palette` is `"board"` (default) or `"free"`.
- AI edits 3-way MERGE onto the current board (snapshot the model saw vs its
  output vs the live board) — only objects the model actually changed are
  applied, so edits made while it works survive. Don't regress to
  replace-the-board.
- Background image→board jobs are bucketed by `X-Client-Id` (an opaque UUID in
  `localStorage["noddle.clientId"]`); finished jobs create ordinary anonymous
  boards. `GET /api/config` → `{"pool_ai": bool, "turnstile_site_key":
  str|null}` (`pool_ai` covers Databricks OR FreePool) drives the frontend's
  backend picker (`features/ai/BackendSelect` + `AiKeySettings`,
  `shared/poolConfig.ts`).

### Frontend
- `editor-core/` is **pure TS** (no React/DOM): selection, transform, camera,
  history, serialize, plus `editor-core/diagram/` (geometry, orthogonal edge
  routing, perimeters, mermaid, shape defs). Keep it framework-free.
- Two views only (`appStore.view`): `editor` and `generate`. `applyLocation()`
  maps URLs — `/d/{id}`, `/embed/{id}`, `/generate`, everything else →
  `bootHome()` (reopen `noddle.lastBoardId` or `api.create` a fresh board,
  with `history.replaceState`). `editorStore.openDoc` heals a stale
  lastBoardId by minting a new board; a foreign dead link shows the
  `notFound` screen.
- Editor chrome = the Excalidraw-style floating islands in
  `features/editor/SimpleMode.tsx` (`.editor.simple` CSS) — the ONLY editor
  UI; the old docked "Full" layout, its topbar/status bar and the Full|Simple
  switch are gone (a stale `noddle-ui-mode` localStorage key is ignored).
  ☰ File menu = `SimpleFileMenu.tsx`, left style panel = `DrawStylePanel.tsx`,
  floating Properties/AI panel = `appStore.simplePanelOpen`, Library browser
  = `features/library/` (`L`), `?` = `ShortcutsDialog.tsx` (hand-kept key
  list), ⌘K = `CommandPalette.tsx` (+ pure `fuzzy.ts`), ⌥M = `Minimap.tsx`,
  ⇧X X-ray = `features/xray/` + `xrayStore` (never saved), ⇧R replay =
  `features/canvas/inkReplay.ts`, follow/reactions = `features/collab/`, ⌥Z zen (`appStore.zenMode`), status feedback = `EditorScreen`'s
  `SimpleToast` (there is no status bar). Embeds mount no chrome. Kept in
  step with the commercial edition's editor — see "Two editions" there.
- Features under `features/*` never import another feature's internals —
  cross-feature communication goes through the Zustand stores in `state/`.
  `shared/` holds the API client (incl. BYOK/localStorage helpers), UI
  primitives and utils.

## Hard rules

- **English only.** This is a public OSS repo: all code, comments, docstrings,
  UI strings, commit messages and docs are written in English — no Vietnamese
  (or any other language). Don't hardcode locales in date/number formatting
  (`toLocaleString(undefined, …)`, never `"vi-VN"`).

- Sanitize before store/display: ALL SVG passes `security/svg_sanitizer.py`
  (`sanitize_svg`); untrusted strings are `esc()`'d before touching innerHTML.
- Document ids are `uuid4().hex[:12]`, validated `^[0-9a-f]{12}$` (keep it).
  See `domain/ids.py`.
- File writes go through `infrastructure/atomic.py:atomic_write_text`.
- Single instance only: collab rooms and live diagrams are in-memory — never
  scale replicas.
- `GET /api/health` is liveness only and never touches the DB.
- Never log request headers around the AI routes (they carry raw BYOK keys).
- Framing: only `/embed/{id}` is iframe-able (`frame-ancestors *`); every other
  HTML response is locked to same-origin.
- SPA deep-link routes (`/d/{id}`, `/embed/{id}`, `/generate`) are enumerated
  in `app/main.py` to serve the SPA shell — add new client routes there or a
  reload 404s.

## Contracts

`contracts/` is the machine-checked SSOT for the domain, the API and the
architecture — read it before changing any of those:

- `contracts/business-spec.yaml` — actors, link-policy matrix, flows, verbatim
  error copy, acceptance criteria.
- `contracts/openapi.yaml` — every `/api` route, the DiagramNode/DiagramEdge
  entity model (mirrors `web/src/editor-core/diagram/types.ts` one-to-one),
  the WS protocol note.
- `contracts/architecture.yaml` — layers, per-file ownership, ADRs (the Hard
  rules above are recorded there as ADR-001…011 with rationale).

Guards live in `tests/test_spec.py` (canonical; CI runs them via
`backend/tests/test_contract_spec.py`). A schema change is a contract change
in the same commit — `openapi.yaml`, `types.ts` and
`_normalize_full_diagram` move together or the guards go red. If you find the
contract wrong, report it — don't edit it as a side effect of a feature.
