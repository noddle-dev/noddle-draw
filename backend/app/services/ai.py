"""AIService — the AI-generation use-case layer.

Two capabilities, both backed by **Claude Opus 4.8 served on Databricks Model
Serving** (dbx serving), called via Databricks' OpenAI-compatible invocations
endpoint (``{host}/serving-endpoints/{endpoint}/invocations``):

  * ``image_to_svg`` — Claude vision turns an uploaded raster/vector image into a
    single clean, editable SVG. Output is run through the same whitelist
    ``sanitize_svg`` used for user uploads before it leaves the service.
  * ``text_to_diagram`` — Claude turns free text or a Mermaid flowchart into
    noddle's editable node/edge diagram JSON (asked for as strict JSON, parsed
    and validated with Pydantic).

Transport is **stdlib urllib** on purpose: Databricks Model Serving is not an
Anthropic-SDK backend (it speaks OpenAI-compatible JSON, not the native
``/v1/messages`` protocol), and the ``openai``/``databricks-sdk`` clients proved
brittle here (httpx connection issues, OAuth OIDC-discovery hang). A direct
POST is dependency-free, matches the repo's stdlib-only ethos, and refreshes the
M2M token itself. The "model" is the serving-endpoint name, not ``claude-opus-4-8``.

Auth is resolved lazily (so a missing/bad config degrades to a 503
``AIUnavailable`` — never a boot crash), in this order:
  1. PAT:     ``DATABRICKS_HOST`` + ``DATABRICKS_TOKEN`` (a dapi... token).
  2. Profile: ``DATABRICKS_CONFIG_PROFILE`` names a profile in ~/.databrickscfg.
     For an OAuth M2M service principal (client_id + client_secret) we mint a
     short-lived token via ``{host}/oidc/v1/token`` and cache it until expiry.
     host/client_id/client_secret are read from the profile file — NOT from
     ``DATABRICKS_*`` env vars, which may point at a different workspace. The
     secret stays in ~/.databrickscfg; nothing sensitive lands in .env.

Configuration (env; real values in the gitignored .env):
  * ``DATABRICKS_CONFIG_PROFILE``  profile name in ~/.databrickscfg — preferred
  * ``DATABRICKS_HOST`` + ``DATABRICKS_TOKEN``  PAT alternative
  * ``DATABRICKS_CLAUDE_ENDPOINT`` serving-endpoint name (default below)

⚠️ Privacy note: both endpoints transmit user-supplied data (uploaded
images, pasted text) to the configured AI provider. Don't feed them
confidential data you wouldn't share with that provider.
"""
from __future__ import annotations

import base64
import configparser
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from dataclasses import dataclass
from pathlib import Path

from app.domain import board_palette
from app.domain.diagram_metadata import sanitize_object_meta
from app.security import egress
from app.security.svg_sanitizer import sanitize_svg
from app.services.diagram_layout import repair_layout

logger = logging.getLogger(__name__)

# Databricks serving-endpoint name for Claude Opus 4.8. Override per workspace
# via DATABRICKS_CLAUDE_ENDPOINT — endpoint names are workspace-specific.
DEFAULT_ENDPOINT = "databricks-claude-opus-4-8"

# A real product User-Agent — urllib's default "Python-urllib/3.x" is a known
# scraper signature that Cloudflare-fronted APIs (e.g. Groq) reject with a 403
# "error code: 1010", so every valid BYOK key otherwise failed.
_USER_AGENT = "noddle-draw/1.0 (+https://draw.noddle.dev)"


def allow_private_base_url() -> bool:
    """Operator switch for a model server on the operator's own network. Off by
    default: with it on, every user can make this server call internal hosts."""
    return os.environ.get("AI_ALLOW_PRIVATE_BASE_URL", "").strip() == "1"


def base_url_problem(api_base: str | None) -> str | None:
    """Why this custom base URL can't be saved, or None. Shape only, no DNS."""
    if not (api_base or "").strip():
        return None
    try:
        egress.check_provider_url(api_base or "", allow_private=allow_private_base_url())
    except egress.EgressRefused as e:
        return str(e)
    return None

_HTTP_TIMEOUT = 150  # seconds per request — edit-diagram on a big board is slow
# image→SVG asks for up to 8000 output tokens; slower models (full-size Claude,
# some OpenRouter routes) legitimately exceed 150s. The call runs in the
# background jobs queue, so a longer wait is fine.
_IMAGE_TIMEOUT = 300
# Output cap for whole-board generations and chat edits. It has to be a value
# every bring-your-own-key model accepts (several refuse anything above 16k);
# a reply cut at the cap is still closed and parsed by _loads_lenient.
_BOARD_MAX_TOKENS = 16000

# --- BYOK provider defaults --------------------------------------------------
# Default model per provider when a user brings their own key. A user-set
# ``AISettings.model`` overrides these (empty ⇒ default).
ANTHROPIC_MODEL = "claude-opus-5"  # native Anthropic API model id
ANTHROPIC_VERSION = "2023-06-01"
OPENAI_MODEL = "gpt-4o"
# ⚠ gemini-2.0-flash was shut down by Google on 2026-06-01 — 2.5-flash is the
# nearest current replacement.
GEMINI_MODEL = "gemini-2.5-flash"

# Provider → default model id, for BYOK routing and UI placeholders.
# "custom" is the LiteLLM-style generic OpenAI-compatible provider: the user
# supplies both the model id and the base URL, so there is no default model.
# OpenRouter is a preset OpenAI-compatible aggregator: fixed base URL, the user
# only brings a key + picks a model slug (provider/model).
OPENROUTER_BASE = "https://openrouter.ai/api/v1"
# Default slug for BYOK OpenRouter profiles that leave the model empty. It must
# be a slug OpenRouter actually serves: "anthropic/claude-sonnet-4.6" never
# existed there, so every such call failed. Sonnet 5 is
# vision-capable, supports response_format, cheaper than Sonnet 4.6.
OPENROUTER_MODEL = "anthropic/claude-sonnet-5"

PROVIDER_DEFAULT_MODELS = {
    "claude": ANTHROPIC_MODEL,
    "openai": OPENAI_MODEL,
    "gemini": GEMINI_MODEL,
    "openrouter": OPENROUTER_MODEL,
    "custom": "",
}

# BYOK providers accepted from the X-AI-Provider header (api/ai.py). "custom"
# is any OpenAI-compatible endpoint (OpenRouter/Together/Groq/vLLM/Ollama/…)
# and requires an explicit api_base.
AI_PROVIDERS = {"claude", "openai", "gemini", "openrouter", "custom"}


@dataclass
class ProviderSettings:
    """Resolved BYOK transport target for a single AI call.

    ``provider`` ∈ AI_PROVIDERS; ``api_key`` is the caller's key in the clear
    (it arrives per-request in the X-AI-Key header and is never stored). When
    a caller passes ``None`` instead of this object, AIService uses the shared
    Databricks pool (the DATABRICKS_* env config).
    ``model`` optionally overrides the provider's default model id ("" ⇒
    ``PROVIDER_DEFAULT_MODELS[provider]``).
    """

    provider: str
    api_key: str
    model: str = ""
    # For provider "custom": the OpenAI-compatible base URL (LiteLLM pattern).
    api_base: str = ""

_NO_CONFIG_MSG = (
    "Databricks is not configured (missing DATABRICKS_CONFIG_PROFILE or "
    "DATABRICKS_HOST+DATABRICKS_TOKEN), so the AI service is unavailable."
)

# --- domain errors (mapped to HTTP by app/api/ai.py) -----------------------



def _finish_generated(action: str, nodes: list, edges: list, palette: str) -> dict:
    """What every freshly generated board goes through: overlapping boxes are
    separated, labelled arrows get room, and the draw palette is applied unless
    the prompt brought its own style."""
    try:
        fixes = repair_layout(nodes, edges)
        if fixes:
            logger.info("%s layout repair: %d fixes", action, len(fixes))
        if board_palette.resolve_palette(palette) == "board":
            board_palette.enforce(nodes, edges)
    except Exception:  # noqa: BLE001 — never fail a generation over styling
        logger.exception("%s post-processing failed", action)
    return {"nodes": nodes, "edges": edges}


class AIUnavailable(Exception):
    """The AI provider cannot be reached (no config / auth failure). -> 503."""


class AIRetryable(AIUnavailable):
    """A TRANSIENT provider failure — overload (429/5xx), timeout, network blip.

    Subclasses AIUnavailable so every existing handler still maps it to 503;
    the background job worker additionally retries these with backoff (a
    Gemini "model is overloaded" or an OpenRouter 503 usually clears in
    seconds — failing the whole upload over it wasted the user's attempt).
    """


class AIBadOutput(Exception):
    """The model returned something we could not turn into a valid result.

    Carries the model's raw text for debugging. -> 422.
    """

    def __init__(self, message: str, raw: str = "") -> None:
        super().__init__(message)
        self.raw = raw


# --- prompts ---------------------------------------------------------------

IMAGE_PROMPT = (
    "Reproduce the attached image as a single clean, editable SVG.\n"
    "Requirements:\n"
    "- Use a viewBox on the root <svg> so it scales.\n"
    "- Group related shapes with <g>.\n"
    "- Prefer simple primitives (rect, circle, ellipse, line, polyline, "
    "polygon) and <path> for complex shapes.\n"
    "- Use explicit fills/strokes or currentColor; keep the color palette "
    "close to the source.\n"
    "- NO external references (no external images, fonts, or url() to remote "
    "resources).\n"
    "- NO <script>, NO <foreignObject>, NO event handlers.\n"
    "Return ONLY the raw SVG markup. No prose, no explanation, and no ``` "
    "code fences."
)

# --- shared board-prompt sections (single source of truth) -----------------
# Used by edit_diagram (chat co-editor), text_to_diagram and image_to_diagram.
# Stable content lives in the SYSTEM message so providers can cache it and the
# per-turn user message stays small.

_BOARD_MODEL = (
    "## Board model\n"
    '- node: {"id","kind","x","y" (top-left),'
    '"w","h","text","fill","stroke","strokeWidth",'
    '"anim"?:"pulse|glow|breathe|wobble","animSpeed"?:0.5|1|2}\n'
    '  "text" may contain \\n — the renderer draws multi-line labels.\n'
    '  Optional text/format fields (omit for the default look): "fontSize" '
    '(px, default 14), "bold":true, "italic":true, "textColor", '
    '"fontFamily":"sans|mono|serif" (default sans — mono for technical values), "letterSpacing" (px, for small uppercase tags), '
    '"textAlign":"left|center|right", "wrap":true (auto-break long labels), '
    '"opacity" 0..1, "cornerRadius" (px, rect/rounded), '
    '"strokeDash":"dashed|dotted", "underline":true, "rotation":degrees '
    'clockwise around the node center, "sketch":true (hand-drawn wobbly look, '
    "Excalidraw-style).\n"
    "  Each of these applies to a node's WHOLE label — there is no per-line "
    "formatting, so a name in one size over a sublabel in another is TWO "
    "nodes.\n"
    '  More optional node fields: "groupId" (nodes sharing it move as one), '
    '"iconKey" (stencil glyph id, kind "icon"), "imageHref" (data:image/… '
    'URL, kind "image"), "z" (paint order, higher = on top) — echo them '
    "back EXACTLY on nodes you keep.\n"
    '- TEXT-ONLY labels (board title, row/axis labels, annotations): a node '
    'with fill AND stroke "transparent" (board title: fontSize 24, bold).\n'
    '- node "kind" — pick by MEANING, never default everything to a box:\n'
    "  rect | rounded | ellipse | diamond | process | terminator | document | "
    "parallelogram | cylinder | hexagon | manualInput | delay | display | "
    "card | internalStorage | note | sticky | actor | triangle | pentagon | "
    "star | cross | cloud | callout | trapezoid | octagon | semicircle | "
    "ring | shield | lightning | heart | banner | line | curve | curveDown | "
    "multiDocument | "
    "storedData | queue | loopLimit | merge | offPage | arrowRight | "
    "arrowLeft | arrowDouble | chevron | umlClass | package | component | "
    "paperTape | summingJunction | orJunction | braceRight | braceLeft | "
    "bracketLeft | bracketRight | table | tableHeader\n"
    "  Semantic mapping: database/data store -> cylinder; message queue/"
    "topic/buffer -> queue; file/report -> document (many -> multiDocument); "
    "input/output data -> parallelogram; user/person/role -> actor; "
    "internet/external cloud/SaaS -> cloud; service/microservice/module -> "
    "component; deployable/library -> package; class/entity with fields -> "
    "umlClass; decision/branch -> diamond; start/end -> terminator or "
    "ellipse; process step -> rounded or process; annotation -> note or "
    "sticky; security/policy -> shield; event/trigger -> lightning; "
    "sequential log/punched tape -> paperTape; merge point of several flows -> "
    "summingJunction (and/sum) or orJunction (either/or); side remark bracketing "
    "a region -> braceRight/braceLeft/bracketLeft/bracketRight; tabular data or "
    "a matrix -> table (tableHeader when the first row is a header).\n"
    "- CONTAINERS/GROUPS are a convention: a large rect node acts as a group "
    'frame — fill "transparent" or a LIGHT tint (children must stay '
    "readable on top), with its title as the frame's own \"text\" or a "
    'separate small label node (fill AND stroke "transparent"). Children '
    "simply sit inside its bounds. Emit a container BEFORE its children "
    "(array order = z-order, frames go behind). Containers may nest: an "
    "inner frame sits fully inside its parent frame. Keep children inside "
    "their container; when adding to a group, place the node within the "
    "frame (grow the frame if needed); never place unrelated nodes over a "
    "frame.\n"
    '- edge: {"id","source","target","routing":"straight|elbow","stroke",'
    '"strokeWidth","endArrow","startArrow","animated",'
    '"flowStyle"?:"dash|dots|beam|pulse","flowSpeed"?:0.5|1|2,'
    '"flowIntensity"?:"subtle|normal|strong","label"?,"waypoints"?,'
    '"dash"?:"dashed|dotted","endHead"?/"startHead"?:"none|arrow|'
    'triangle|circle|diamond",'
    '"labels"?:[{"id","t":0..1 position along the line,"text"}] '
    '(user text blocks ON the arrow — NEVER drop them),"z"?}\n'
    '  attachment = {"kind":"floating","nodeId"} | '
    '{"kind":"port","nodeId","rel":{"x","y"}} (rel on the border: '
    '{"x":0.5,"y":0}=top, {"x":1,"y":0.5}=right, {"x":0.5,"y":1}=bottom, '
    '{"x":0,"y":0.5}=left) | {"kind":"free","point":{"x","y"}}\n'
)

_INTENT_RULES = (
    "## Read the user's INTENT first\n"
    "- PROCESS / SYSTEM / ARCHITECTURE asks (flows, pipelines, org charts, "
    "\"diagram of X\") → a labeled node/edge diagram per the layout rules.\n"
    "- FIGURATIVE asks (\"draw a cat / a rocket / a birthday card\") → compose "
    "a PICTURE from the shapes, NOT a flowchart about the topic: overlap "
    "ellipses / rounded rects / triangles freely to form the figure, paint with "
    "fill/stroke colors, set text \"\" on body parts (labels would ruin the "
    "picture), and add NO arrows unless asked. Use the OPEN STROKES for thin "
    "details — \"line\" (straight, drawn corner-to-corner of its box: wide+flat "
    "box ≈ horizontal, tall+narrow ≈ vertical), \"curve\" (arch ∩ — tails, "
    "eyebrows, bridges) and \"curveDown\" (bowl ∪ — smiles) — NEVER fake a "
    "whisker or a mouth with a filled rect. Parts must TOUCH the body they "
    "belong to (an ear sits ON the head's rim, overlapping it — nothing floats "
    "detached). Example: a cat ≈ large ellipse body, overlapping ellipse head, "
    "two triangle ears overlapping the head's top rim, small dark-ellipse eyes "
    "+ nose, rounded-rect legs, a \"curve\" tail, three \"line\" whiskers per "
    "cheek (w≈60 h≈6), a \"curveDown\" smile. Aim for charming and "
    "recognizable — usually 10-25 shapes.\n"
    "- QUESTIONS / chit-chat → change nothing; answer in \"message\".\n"
)

_LAYOUT_RULES = (
    "## Layout rules\n"
    "- Canvas is the artboard (1600×1000 by default). Keep ≥40px margins and "
    "stay INSIDE it — a flow that doesn't fit must wrap/snake into extra "
    "columns (>6 linear steps ⇒ snake), never run off the bottom.\n"
    "- SIZE every node to its text: ≈9px per character per line + 30px "
    "padding, w 120-280; longer labels break onto multiple lines with \\n. "
    "Text must never overflow its shape.\n"
    "- Diagrams NEVER overlap nodes: column pitch ≥220, row pitch ≥130, gap "
    "≥40. Arrange complex systems in visual tiers/layers (top→bottom or "
    "left→right data flow). Figurative pictures ignore this — overlap freely.\n"
    "- Dense diagrams: use PORT attachments on facing sides so edges don't "
    "tangle; label important edges briefly; set animated:true only on flows "
    "worth highlighting (data/traffic paths).\n"
    '- OMIT "waypoints" on edges you create or reroute — the app auto-routes '
    "elbows around shapes. Keep existing waypoints on edges you don't touch.\n"
    "\n## Chart recipes (charts are GRIDS — derive every x/y from the grid, "
    "never eyeball positions)\n"
    "- GANTT / timeline: pick constants first — label column width LW≈240, "
    "column width CW≈120 (one per week/month/day), row height RH≈64, grid "
    "origin x0=40+LW, y0 under the title. Then:\n"
    "  • Title: text-only node at the top, fontSize 24, "
    "bold.\n"
    "  • Time axis: one header cell per unit — rect x=x0+i*CW, y=y0, w=CW, "
    'h=40, light gray fill ("#f1f5f9"), the unit name as text. Optional '
    "phase/quarter bands: banner rects spanning their units directly above.\n"
    "  • Column grid: one thin rect (w=2, fill \"#e2e8f0\", stroke "
    '"transparent") per column boundary, x=x0+i*CW, from y0 to the last row '
    "— emit them right after the header so bars paint on top.\n"
    "  • Rows: task label = text-only node (textAlign right) in the label "
    "column at row r's center; row r spans y=y0+40+r*RH.\n"
    "  • Bars: rounded rect EXACTLY on the grid — x=x0+(start-1)*CW+4, "
    "w=span*CW-8, h≈36, centered vertically in its row. Color bars by "
    "phase/team (pastel fill + matching darker stroke); short task name "
    "inside the bar; percent-done goes in the label ('Design · 60%').\n"
    "  • Milestones: diamond (or star) ~30px centered on its date column "
    "in its row, label as a text-only node beside it.\n"
    "  • Dependencies: elbow edges predecessor→successor using ports — "
    'source {"kind":"port","nodeId":bar,"rel":{"x":1,"y":0.5}}, target '
    '{"kind":"port","nodeId":next,"rel":{"x":0,"y":0.5}}, thin gray.\n'
    "  • Today line: LAST node — thin rect (w=3) at x=x0+(today-1)*CW, "
    "full grid height, red/accent fill, opacity 0.6, plus a small 'Today' "
    "label above it.\n"
    "  Never place a bar or milestone off its computed column — every x/w "
    "MUST be derived from x0/CW/RH.\n"
    "- Other chart-like asks (kanban, calendar, swimlane, matrix): same "
    "discipline — fix the lane/cell grid constants first, emit frames, then "
    "place every child on the grid.\n"
)

# Image→board-specific rules, appended to the shared board sections.
_IMAGE_RULES = (
    "## Reading the image\n"
    "- Recreate the STRUCTURE as an editable node/edge diagram — identify "
    "the shapes, containers, decisions, start/end points and the arrows "
    "between them. Use the text you can read in the image as node labels "
    "(keep the original language).\n"
    "- PRESERVE the spatial arrangement: map each element's position in the "
    "image proportionally onto the artboard (an element at the top-right of "
    "the image lands at the top-right of the board).\n"
    "- NESTING: a box drawn AROUND other boxes is a container — emit it as a "
    "frame per the container convention (before its children, light tint or "
    "transparent fill), sized to enclose them with padding. Lanes/layers/"
    "zones inside a container are nested frames. NEVER flatten a hierarchy "
    "into siblings.\n"
    "- Match each element to the closest semantic kind (database drawn as a "
    "cylinder MUST be kind cylinder, a person glyph -> actor, a cloud -> "
    "cloud, …). Do NOT copy the source's colors — repaint with the board "
    "palette below.\n"
    "- Thick/colored arrows in the image are edges; carry over their MEANING "
    "(primary path -> a coloured stroke, optional -> dashed) rather than their literal color, and never draw them as shapes.\n"
    '- Every connector goes in the "edges" array as {source, target} '
    "attachments referencing node ids — NEVER as an entry in \"nodes\". "
    "A diagram whose shapes are visibly connected in the image MUST come "
    "back with a non-empty edges array.\n"
    "- HAND-DRAWN sketches (whiteboard photos, pen drawings): recreate the "
    "diagram the author INTENDED, not the wobble — straighten rows/columns, "
    "equalize repeated shapes, snap elements that look meant-to-align onto "
    "shared x/y lines. Read rough glyphs semantically (a squashed circle is "
    "an ellipse/terminator, a tilted square a diamond, stacked lines on a "
    "box a database cylinder). Partly-legible handwriting: use the most "
    "plausible reading — never drop a label because it is messy.\n"
    '- Only if the user asks to KEEP the sketchy style: set "sketch":true '
    "on every node instead of copying imperfections into positions.\n"
)

# Node fallbacks — the same values _normalize_full_diagram fills in, so a model
# that omits them gets exactly what the prompt promised.
_NODE_FILL = "#ffffff"
_NODE_STROKE = board_palette.INK
_NODE_DEFAULTS = (
    "Node defaults when nothing else fits: kind rounded, w=160,h=72, "
    f'fill "{_NODE_FILL}", stroke "{_NODE_STROKE}", strokeWidth 2 — otherwise '
    "pick the semantic kind and a style pair. Short unique ids.\n"
    "BE TOKEN-THRIFTY in your JSON: OMIT any field whose value would just be "
    "the default above (fill/stroke/strokeWidth at defaults, empty text \"\", "
    'false flags, routing "elbow", integer coordinates only — no .0 '
    "decimals). The server fills defaults back in; never emit null.\n"
)


def _colour_rules(palette: str) -> str:
    """The palette section, unless the prompt itself names a style."""
    if board_palette.resolve_palette(palette) == "board":
        return board_palette.prompt_section()
    return (
        "\n### COLOURS\nThe input names the style to use: follow its colours "
        "exactly and consistently. Use plain hex values only.\n"
    )



def _extract_usage(data: dict, model: str = "") -> dict:
    """Normalize a provider's token usage into one shape:

        {prompt, completion, cache_read, cache_write, total, model}

    ``prompt`` counts ALL input tokens (cached included); ``cache_read`` /
    ``cache_write`` are the cached subsets, so uncached input is
    prompt - cache_read - cache_write (the invariant domain/pricing.py bills by).

    * OpenAI shape (also Databricks + Gemini's OpenAI shim): ``prompt_tokens``
      already INCLUDES cached tokens; the cached subset is at
      ``prompt_tokens_details.cached_tokens``; no cache-write is reported.
    * Anthropic native: ``input_tokens`` EXCLUDES cached tokens —
      ``cache_read_input_tokens`` / ``cache_creation_input_tokens`` are added
      back in so ``prompt`` means the same thing on every provider.

    ``model`` names the model/endpoint that served the call — the key into the
    pricing catalog (domain/pricing.py).
    """
    u = data.get("usage") or {}
    completion = int(u.get("completion_tokens", u.get("output_tokens", 0)) or 0)
    if "input_tokens" in u and "prompt_tokens" not in u:  # Anthropic native
        cache_read = int(u.get("cache_read_input_tokens") or 0)
        cache_write = int(u.get("cache_creation_input_tokens") or 0)
        prompt = int(u.get("input_tokens") or 0) + cache_read + cache_write
    else:  # OpenAI-compatible
        prompt = int(u.get("prompt_tokens") or 0)
        details = u.get("prompt_tokens_details") or {}
        cache_read = int(details.get("cached_tokens") or 0)
        cache_write = 0
    return {
        "prompt": prompt,
        "completion": completion,
        "cache_read": cache_read,
        "cache_write": cache_write,
        "total": prompt + completion,
        "model": model,
    }


_EMPTY_USAGE = {
    "prompt": 0, "completion": 0, "cache_read": 0, "cache_write": 0, "total": 0, "model": "",
}


def _provider_error_message(body: str) -> str:
    """Pull the human-readable message out of a provider error body. OpenAI /
    OpenRouter / Gemini return {"error": {"message": "..."}} (or a bare
    string). OpenRouter wraps the real upstream reason in
    ``error.metadata.raw`` and leaves a generic "Provider returned error" up
    top, so prefer the nested reason when the top-level one is uninformative.
    Never surface a raw JSON blob (parse failure / truncated body) — a wall of
    braces helps nobody. No secrets are in these bodies."""
    body = (body or "").strip()
    try:
        d = json.loads(body)
    except (ValueError, TypeError):
        # Not JSON, or a body truncated mid-object — don't dump braces at users.
        return "" if body[:1] in "{[" else body[:300]
    err = d.get("error", d) if isinstance(d, dict) else d
    if not isinstance(err, dict):
        return str(err)[:300]
    msg = str(err.get("message") or err.get("detail") or "").strip()
    meta = err.get("metadata")
    raw = str(meta.get("raw")).strip() if isinstance(meta, dict) and meta.get("raw") else ""
    if raw and (not msg or "provider returned error" in msg.lower()):
        msg = raw
    return msg[:300]


def _strip_fences(text: str) -> str:
    """Remove a single leading/trailing ``` fence pair if present."""
    t = text.strip()
    t = re.sub(r"^```(?:svg|xml|json)?\s*\n?", "", t, flags=re.I)
    t = re.sub(r"\n?```\s*$", "", t)
    return t.strip()


# --- lenient JSON extraction (models are sloppy; boards are big) ------------
# "Result was not valid JSON" was the #1 AI failure: prose around the object,
# trailing commas, Python literals, or a reply truncated mid-list by the
# max_tokens ceiling. The pipeline below salvages all of those; the corrective
# retry in _chat_json handles whatever remains.


def _extract_json_object(text: str) -> str:
    """Isolate the outermost ``{...}`` in a model reply (string-aware brace
    walk) — tolerates prose/fences before and after the object."""
    t = _strip_fences(text)
    start = t.find("{")
    if start == -1:
        return t
    depth = 0
    in_str = esc = False
    for i in range(start, len(t)):
        c = t[i]
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return t[start : i + 1]
    return t[start:]  # truncated — _close_truncated may still save it


def _close_truncated(t: str) -> str:
    """Close any open string/brackets so a truncated object parses (the tail
    element may be lost; far better than failing the whole edit)."""
    stack: list[str] = []
    in_str = esc = False
    for c in t:
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c in "{[":
            stack.append("}" if c == "{" else "]")
        elif c in "}]" and stack:
            stack.pop()
    out = t + ('"' if in_str else "")
    out = re.sub(r",\s*$", "", out)
    return out + "".join(reversed(stack))


def _loads_lenient(text: str) -> dict:
    """``json.loads`` with model-output repairs. Raises ``ValueError`` when
    nothing parseable survives."""
    candidate = _extract_json_object(text)
    try:
        data = json.loads(candidate)
    except ValueError:
        fixed = candidate.replace("“", '"').replace("”", '"')
        fixed = re.sub(r",\s*([}\]])", r"\1", fixed)  # trailing commas
        fixed = re.sub(r"\bTrue\b", "true", fixed)
        fixed = re.sub(r"\bFalse\b", "false", fixed)
        fixed = re.sub(r"\bNone\b", "null", fixed)
        try:
            data = json.loads(fixed)
        except ValueError:
            data = json.loads(_close_truncated(fixed))  # may raise → caller
    if not isinstance(data, dict):
        raise ValueError("model returned a non-object JSON value")
    return data


def _listify_json_array(v: object, what: str = "diagram array") -> list:
    """Coerce a model-emitted array field to a list.

    Models sometimes send an array field DOUBLE-ENCODED — a JSON string containing the
    array. Parse it instead of treating it as empty; if the inner string is
    itself broken (typically truncated), salvage its complete objects. Both
    fallbacks are logged.
    """
    if isinstance(v, str):
        raw_len = len(v)
        try:
            v = json.loads(v)
            logger.warning(
                "%s arrived double-encoded (%d chars) — inner JSON parsed OK",
                what, raw_len,
            )
        except ValueError:
            objs = _extract_json_array_objects('{"a":' + v + "}", "a")
            logger.warning(
                "%s arrived as a BROKEN JSON string (%d chars) — salvaged %d "
                "complete objects", what, raw_len, len(objs),
            )
            return objs
    return v if isinstance(v, list) else []


def _extract_json_array_objects(s: str, key: str) -> list[dict]:
    """Recover the COMPLETE objects from a (possibly truncated) JSON array.

    Given ``…"key":[ {…},{…},{…  <cut off>`` this returns the fully-closed
    objects and drops the incomplete tail — the basis for partial-completion
    when a model's response hits the token limit mid-array. String- and
    depth-aware so braces inside string values don't fool it.
    """
    ki = s.find(f'"{key}"')
    if ki == -1:
        return []
    lb = s.find("[", ki)
    if lb == -1:
        return []
    objs: list[dict] = []
    depth = 0
    in_str = esc = False
    start: int | None = None
    for i in range(lb + 1, len(s)):
        c = s[i]
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
            continue
        if c == '"':
            in_str = True
        elif c == "{":
            if depth == 0:
                start = i
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0 and start is not None:
                try:
                    objs.append(json.loads(s[start : i + 1]))
                except ValueError:
                    pass
                start = None
        elif c == "]" and depth == 0:
            break
    return objs


# --- prompt thrift (input-side token saving) ---------------------------------
# The board JSON re-sent on EVERY edit/ask call carries fields sitting at
# their normalizer defaults (textColor ink, strokeWidth, elbow routing, empty
# text…). Stripping exactly those before serializing is lossless by
# construction: when the model re-emits an object without them, the normalizer
# restores the SAME values. Defaults are read off a probe object — the
# normalizer itself is the single source of truth, nothing to drift — and a
# verification pass falls back to the full dump on any mismatch.
_PROMPT_DEFAULTS: tuple[dict, dict] | None = None


def _normalizer_defaults() -> tuple[dict, dict]:
    """Node/edge fields (and values) the normalizer fills in when absent."""
    global _PROMPT_DEFAULTS
    if _PROMPT_DEFAULTS is None:
        nodes, edges = AIService._normalize_full_diagram(
            {
                "nodes": [{"id": "probenode000", "kind": "rect", "x": 1, "y": 1, "w": 100, "h": 50}],
                "edges": [{"id": "probeedge000", "source": "probenode000", "target": "probenode000"}],
            }
        )
        _PROMPT_DEFAULTS = (
            {k: v for k, v in nodes[0].items() if k not in ("id", "kind", "x", "y", "w", "h")},
            {k: v for k, v in edges[0].items() if k not in ("id", "source", "target")},
        )
    return _PROMPT_DEFAULTS


def _prompt_board_json(diagram: dict) -> str:
    """Compact board JSON for the prompt: default-valued fields stripped.

    Numbers are also rounded to 1 decimal (sub-pixel coordinates spend tokens
    and carry no meaning at board scale). Verified lossless against
    ``_normalize_full_diagram`` — any surprise falls back to the full dump.
    """
    nodes = diagram.get("nodes", [])
    edges = diagram.get("edges", [])

    def rnd(v: object) -> object:
        if isinstance(v, float):
            r = round(v, 1)
            return int(r) if r == int(r) else r
        return v

    def strip(obj: object, defaults: dict) -> object:
        if not isinstance(obj, dict):
            return obj
        return {k: rnd(v) for k, v in obj.items() if not (k in defaults and defaults[k] == v)}

    try:
        nd, ed = _normalizer_defaults()
        lean = {
            "nodes": [strip(n, nd) for n in nodes if isinstance(n, dict)] or nodes,
            "edges": [strip(e, ed) for e in edges if isinstance(e, dict)] or edges,
        }
        # Lossless guard: the stripped board must normalize to the same
        # diagram as the original (modulo the same rounding).
        a = AIService._normalize_full_diagram(json.loads(json.dumps(lean)))
        b = AIService._normalize_full_diagram(
            json.loads(json.dumps({"nodes": [strip(n, {}) for n in nodes if isinstance(n, dict)],
                                    "edges": [strip(e, {}) for e in edges if isinstance(e, dict)]}))
        )
        if a == b:
            return json.dumps(lean, ensure_ascii=False, separators=(",", ":"))
    except Exception:  # noqa: BLE001 — thrift must never break an edit
        pass
    return json.dumps(
        {"nodes": nodes, "edges": edges}, ensure_ascii=False, separators=(",", ":")
    )


def _safe_node_id(raw: str, index: int) -> str:
    """Sanitize a model-supplied node id to a safe string usable as a DOM/JSON
    id. Falls back to n<index> when nothing usable survives."""
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "_", (raw or "").strip())
    cleaned = cleaned.strip("_-")
    return cleaned or f"n{index}"


class _Auth:
    """Resolved Databricks auth: a host + a callable that returns a bearer token.

    Holds either a static PAT or an OAuth M2M (client_credentials) config; in the
    M2M case the minted token is cached and refreshed ~60s before it expires.
    """

    def __init__(self, host: str, *, token: str | None = None,
                 client_id: str | None = None, client_secret: str | None = None) -> None:
        self.host = host.rstrip("/")
        self._static = token
        self._cid = client_id
        self._secret = client_secret
        self._cached: str | None = None
        self._exp: float = 0.0

    def bearer(self) -> str:
        if self._static:
            return self._static
        now = time.time()
        if self._cached and now < self._exp - 60:
            return self._cached
        self._cached, ttl = self._mint()
        self._exp = now + ttl
        return self._cached

    def _mint(self) -> tuple[str, float]:
        body = urllib.parse.urlencode(
            {"grant_type": "client_credentials", "scope": "all-apis"}
        ).encode()
        basic = base64.b64encode(f"{self._cid}:{self._secret}".encode()).decode()
        req = urllib.request.Request(
            f"{self.host}/oidc/v1/token", data=body, method="POST",
            headers={
                "Authorization": f"Basic {basic}",
                "Content-Type": "application/x-www-form-urlencoded",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=_HTTP_TIMEOUT) as r:
                d = json.load(r)
        except urllib.error.HTTPError as e:
            raise AIUnavailable(
                f"Databricks authentication failed (HTTP {e.code}). Check client_id/secret."
            ) from e
        except TimeoutError as e:
            raise AIUnavailable("AI response took too long (timeout) — try again or shorten the request.") from e
        except urllib.error.URLError as e:
            raise AIUnavailable(f"Could not connect to Databricks OIDC: {e.reason}") from e
        tok = d.get("access_token")
        if not tok:
            raise AIUnavailable("Databricks OIDC did not return an access_token.")
        return tok, float(d.get("expires_in", 3600))


class AIService:
    """Owns the Databricks auth (lazy) and the AI use cases."""

    def __init__(self) -> None:
        self._auth: _Auth | None = None
        self._endpoint = os.environ.get("DATABRICKS_CLAUDE_ENDPOINT", DEFAULT_ENDPOINT)
        # Per-thread slot for the last call's token usage. The service instance
        # is shared across concurrent requests (event loop + threadpool), so a
        # plain attribute would race — thread-local keeps each request's usage
        # readable right after its own service call returns, in the same thread.
        self._usage_local = threading.local()
        # Seam for tests; None = the real egress-guarded transport.
        self.provider_transport: egress.ProviderTransport | None = None

    def last_call_usage(self) -> dict:
        """Normalized usage of the last AI call made on THIS thread (see
        _extract_usage). Callers (api/ai.py) read it right after a successful
        call to record the usage ledger entry."""
        return getattr(self._usage_local, "value", dict(_EMPTY_USAGE))

    @staticmethod
    def pool_available() -> bool:
        """Is the shared Databricks pool configured? (Config presence only —
        never touches the network; surfaced via GET /api/config so the
        frontend can offer "Server AI" as a backend.)"""
        if os.environ.get("DATABRICKS_HOST") and os.environ.get("DATABRICKS_TOKEN"):
            return True
        return bool(os.environ.get("DATABRICKS_CONFIG_PROFILE"))

    # --- auth / transport --------------------------------------------------

    def _get_auth(self) -> _Auth:
        if self._auth is not None:
            return self._auth

        host = (os.environ.get("DATABRICKS_HOST") or "").strip().rstrip("/")
        token = (os.environ.get("DATABRICKS_TOKEN") or "").strip()
        if host and token:
            self._auth = _Auth(host, token=token)
            return self._auth

        profile = (os.environ.get("DATABRICKS_CONFIG_PROFILE") or "").strip()
        if profile:
            self._auth = self._auth_from_profile(profile)
            return self._auth

        raise AIUnavailable(_NO_CONFIG_MSG)

    @staticmethod
    def _auth_from_profile(profile: str) -> _Auth:
        cfg_path = Path(
            os.environ.get("DATABRICKS_CONFIG_FILE") or (Path.home() / ".databrickscfg")
        )
        if not cfg_path.exists():
            raise AIUnavailable(f"Could not find {cfg_path} for profile '{profile}'.")
        parser = configparser.ConfigParser()
        parser.read(cfg_path)
        if profile not in parser:
            raise AIUnavailable(f"Profile '{profile}' not found in {cfg_path}.")
        sec = parser[profile]
        host = (sec.get("host") or "").strip()
        if not host:
            raise AIUnavailable(f"Profile '{profile}' is missing host.")
        pat = (sec.get("token") or "").strip()
        if pat:
            return _Auth(host, token=pat)
        cid = (sec.get("client_id") or "").strip()
        secret = (sec.get("client_secret") or "").strip()
        if cid and secret:
            return _Auth(host, client_id=cid, client_secret=secret)
        raise AIUnavailable(
            f"Profile '{profile}' has no token (PAT) or client_id/client_secret (M2M)."
        )

    def _resolve_endpoint(self, model: str | None) -> str:
        """Whitelist a caller-supplied Databricks serving-endpoint name.

        Only names starting with ``databricks-`` (and made of safe URL-path
        characters) are honored — anything else falls back to the configured
        default endpoint. This keeps the value the model injects into the
        invocations URL from being abused for SSRF / path traversal.
        """
        if isinstance(model, str):
            m = model.strip()
            if m.startswith("databricks-") and re.fullmatch(r"[A-Za-z0-9._-]+", m):
                return m
        return self._endpoint

    def _chat_json(
        self,
        messages: list[dict],
        max_tokens: int,
        settings: ProviderSettings | None = None,
        endpoint: str | None = None,
        timeout: float | None = None,
    ) -> tuple[dict, str]:
        """_chat + lenient JSON parsing + ONE corrective retry.

        When even the lenient parser can't rescue the reply, the model is
        shown its own broken output and asked once for ONLY the complete,
        valid JSON object — this converts the vast majority of remaining
        "Result was not valid JSON" failures into successes. Returns
        ``(parsed, raw_text)``; raises AIBadOutput after the retry.
        """
        raw = self._chat(
            messages, max_tokens=max_tokens, settings=settings,
            endpoint=endpoint, timeout=timeout,
        )
        try:
            return _loads_lenient(raw), raw
        except ValueError:
            pass
        retry = messages + [
            {"role": "assistant", "content": raw[-3000:]},
            {
                "role": "user",
                "content": (
                    "Your previous reply was NOT valid JSON. Respond again "
                    "with ONLY the complete, valid JSON object — no prose, "
                    "no code fences, and never truncate the node/edge lists."
                ),
            },
        ]
        raw2 = self._chat(
            retry, max_tokens=max_tokens, settings=settings,
            endpoint=endpoint, timeout=timeout,
        )
        try:
            return _loads_lenient(raw2), raw2
        except ValueError as e:
            raise AIBadOutput(f"Result was not valid JSON: {e}", raw=raw2) from e

    def _chat(
        self,
        messages: list[dict],
        max_tokens: int,
        settings: ProviderSettings | None = None,
        endpoint: str | None = None,
        timeout: float | None = None,
    ) -> str:
        """Route a chat request to the right backend and return assistant text.

        ``settings is None`` (guests / subscription mode) → the shared Databricks
        pool (unchanged behavior). Otherwise dispatch to the user's BYOK provider.
        ``endpoint`` optionally overrides the Databricks serving-endpoint for this
        call (ignored by BYOK providers, which use their own model ids). The
        ``messages`` are always in OpenAI content shape (text + image_url data
        URIs); the Anthropic adapter translates them to native blocks.
        """
        if settings is None:
            return self._chat_databricks(
                messages, max_tokens, endpoint=endpoint, timeout=timeout
            )
        key = (settings.api_key or "").strip()
        if not key:
            raise AIUnavailable("Missing API key for BYOK mode.")
        provider = settings.provider
        model = (settings.model or "").strip() or PROVIDER_DEFAULT_MODELS.get(provider, "")
        if provider == "claude":
            return self._chat_anthropic(messages, max_tokens, key, model, timeout=timeout)
        if provider == "openai":
            return self._chat_openai_compatible(
                "https://api.openai.com/v1/chat/completions",
                {"Authorization": f"Bearer {key}"},
                model,
                messages,
                max_tokens,
                timeout=timeout,
            )
        if provider == "gemini":
            # Gemini exposes an OpenAI-compatible surface — reuse the helper.
            return self._chat_openai_compatible(
                "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                {"Authorization": f"Bearer {key}"},
                model,
                messages,
                max_tokens,
                timeout=timeout,
            )
        if provider == "openrouter":
            # Preset aggregator — fixed base, model is a provider/model slug.
            # HTTP-Referer + X-Title are OpenRouter's recommended attribution
            # headers (some keys/apps require them; harmless otherwise).
            # A comma-separated model value is a FALLBACK CHAIN (used by the
            # free pool): OpenRouter's `models` array routes to the first one
            # with capacity, so a rate-limited :free model doesn't 429 the app.
            m = model or OPENROUTER_MODEL
            models = [s.strip() for s in m.split(",") if s.strip()] or [m]
            # OpenRouter accepts at most 3 entries in `models`, so a longer
            # chain is tried in groups of 3: a 429 (free tier rate-limited
            # upstream) or a dead slug moves on to the next group instead of
            # failing the request.
            groups = [models[i:i + 3] for i in range(0, len(models), 3)]
            last_err: Exception | None = None
            for chain in groups:
                extra = {"models": chain} if len(chain) > 1 else None
                try:
                    return self._chat_openai_compatible(
                        f"{OPENROUTER_BASE}/chat/completions",
                        {
                            "Authorization": f"Bearer {key}",
                            "HTTP-Referer": "https://draw.noddle.dev",
                            "X-Title": "noddle draw",
                        },
                        chain[0],
                        messages,
                        max_tokens,
                        timeout=timeout,
                        extra_body=extra,
                    )
                except AIUnavailable as e:
                    msg = str(e)
                    if len(groups) > 1 and ("429" in msg or "404" in msg or "rate-limited" in msg or "No endpoints" in msg):
                        last_err = e
                        continue
                    raise
            assert last_err is not None
            raise last_err
        if provider == "custom":
            # LiteLLM-style generic OpenAI-compatible provider: the user brings
            # the base URL AND the model id. Accept a base with or without the
            # /chat/completions suffix (and a trailing slash) so pasting either
            # "https://host/v1" or ".../v1/chat/completions" works.
            base = (settings.api_base or "").strip().rstrip("/")
            if not base:
                raise AIUnavailable("Custom provider needs a base URL (e.g. https://host/v1).")
            if not model:
                raise AIUnavailable("Custom provider needs a model id.")
            url = base if base.endswith("/chat/completions") else f"{base}/chat/completions"
            return self._chat_openai_compatible(
                url, {"Authorization": f"Bearer {key}"}, model, messages, max_tokens,
                timeout=timeout, user_url=True,
            )
        raise AIUnavailable(f"Unsupported AI provider: {provider}")

    def _chat_databricks(
        self,
        messages: list[dict],
        max_tokens: int,
        endpoint: str | None = None,
        timeout: float | None = None,
    ) -> str:
        """POST an OpenAI-style chat payload to the serving endpoint; return the
        assistant message text. Auth/connection issues -> AIUnavailable.

        ``endpoint`` overrides the default serving-endpoint (already whitelisted
        by ``_resolve_endpoint``); falls back to the configured default.
        """
        auth = self._get_auth()
        ep = endpoint or self._endpoint
        url = f"{auth.host}/serving-endpoints/{ep}/invocations"
        body = json.dumps({"messages": messages, "max_tokens": max_tokens}).encode()
        req = urllib.request.Request(
            url, data=body, method="POST",
            headers={
                "Authorization": f"Bearer {auth.bearer()}",
                "Content-Type": "application/json",
                "User-Agent": _USER_AGENT,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout or _HTTP_TIMEOUT) as r:
                data = json.load(r)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            if e.code in (401, 403):
                raise AIUnavailable(
                    f"Databricks denied access to the endpoint (HTTP {e.code})."
                ) from e
            if e.code == 429 or e.code >= 500:
                raise AIRetryable(
                    f"Databricks is temporarily unavailable (HTTP {e.code}) — retrying may succeed."
                ) from e
            raise AIBadOutput(f"Databricks returned HTTP {e.code}: {detail}") from e
        except TimeoutError as e:
            raise AIRetryable("AI response took too long (timeout) — try again or shorten the request.") from e
        except urllib.error.URLError as e:
            raise AIRetryable(f"Could not call Databricks: {e.reason}") from e

        try:
            content = data["choices"][0]["message"]["content"] or ""
        except (KeyError, IndexError, TypeError) as e:
            raise AIBadOutput(
                f"Databricks returned an unexpected format: {e}", raw=json.dumps(data)[:500]
            ) from e
        self._usage_local.value = _extract_usage(data, ep)
        return content

    # --- BYOK adapters (all stdlib urllib) --------------------------------

    def _chat_openai_compatible(  # noqa: D401
        self,
        url: str,
        headers: dict,
        model: str,
        messages: list[dict],
        max_tokens: int,
        timeout: float | None = None,
        extra_body: dict | None = None,
        user_url: bool = False,
    ) -> str:
        """POST to any OpenAI-compatible /chat/completions endpoint (OpenAI,
        Gemini's OpenAI shim, and — content-wise — the Databricks call).
        ``user_url``: the address came from a user, so it goes through the
        egress guard and nothing it answers is quoted in an error.
        ``extra_body`` merges provider-specific fields (e.g. OpenRouter's
        ``models`` fallback array) into the payload."""
        payload: dict = {
            "model": model,
            "messages": messages,
            "max_tokens": max_tokens,
            **(extra_body or {}),
        }
        # OpenRouter ignores the `models` fallback array when a `model` field
        # is also present — the chain must travel alone.
        if "models" in payload:
            payload.pop("model", None)
        body = json.dumps(payload).encode()
        headers = {"Content-Type": "application/json", "User-Agent": _USER_AGENT, **headers}
        if user_url:
            data = self._post_user_url(url, headers, body, timeout or _HTTP_TIMEOUT)
            return self._read_completion(data, model, quote=False)
        req = urllib.request.Request(url, data=body, method="POST", headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout or _HTTP_TIMEOUT) as r:
                data = json.load(r)
        except urllib.error.HTTPError as e:
            # Parse the FULL body (a mid-object [:400] truncation breaks the
            # JSON and used to leak the raw blob at users). _provider_error_message
            # extracts + bounds the human reason; a bare "rejected the key" hid the
            # real cause (data policy, no credits, model not enabled, missing
            # headers…). Safe to show: it's the caller's own BYOK error.
            detail = e.read().decode("utf-8", "replace")
            msg = _provider_error_message(detail)
            if e.code in (401, 403):
                raise AIUnavailable(
                    f"AI provider rejected the request (HTTP {e.code})"
                    + (f": {msg}" if msg else " — check the key, model access, and (OpenRouter) your privacy/credits settings.")
                ) from e
            if e.code == 429 or e.code >= 500:
                # overload / rate-limit — usually clears in seconds
                raise AIRetryable(
                    f"AI provider is temporarily unavailable (HTTP {e.code})"
                    + (f": {msg}" if msg else "") + " — retrying may succeed."
                ) from e
            raise AIBadOutput(f"AI provider returned HTTP {e.code}: {msg or detail[:300]}") from e
        except TimeoutError as e:
            raise AIRetryable("AI response took too long (timeout) — try again or shorten the request.") from e
        except urllib.error.URLError as e:
            raise AIRetryable(f"Could not call the AI provider: {e.reason}") from e
        return self._read_completion(data, model)

    def _post_user_url(self, url: str, headers: dict, body: bytes, timeout: float) -> object:
        """POST to a user-supplied address. Errors name the HTTP status at most:
        nothing the other end sent is passed on."""
        transport = self.provider_transport or egress.ProviderTransport(
            allow_private=allow_private_base_url()
        )
        try:
            res = transport.post(url, headers, body, idle_timeout_s=timeout)
        except egress.EgressRefused as e:
            raise AIUnavailable(str(e)) from e
        except TimeoutError as e:
            raise AIRetryable("AI response took too long (timeout) — try again or shorten the request.") from e
        except egress.ProviderUnreachable as e:
            raise AIRetryable("Could not reach the custom AI provider.") from e
        except egress.ResponseTooLarge as e:
            raise AIBadOutput("The custom AI provider sent too much data.") from e
        except ValueError as e:  # http.client refuses the header
            raise AIUnavailable("The API key contains characters that can't be sent.") from e
        if res.status in (401, 403):
            raise AIUnavailable(f"The custom AI provider rejected the request (HTTP {res.status}) — check the key and model access.")
        if res.status == 429 or res.status >= 500:
            raise AIRetryable(f"The custom AI provider is temporarily unavailable (HTTP {res.status}) — retrying may succeed.")
        if res.status != 200:
            raise AIBadOutput(f"The custom AI provider returned HTTP {res.status} — check the base URL and model.")
        try:
            return json.loads(res.body)
        except (ValueError, RecursionError) as e:
            raise AIBadOutput("The custom AI provider didn't return JSON — check the base URL.") from e

    def _read_completion(self, data, model: str, quote: bool = True) -> str:
        try:
            content = data["choices"][0]["message"]["content"] or ""
            if not quote and not isinstance(content, str):
                raise TypeError("content")
        except (KeyError, IndexError, TypeError) as e:
            if not quote:
                raise AIBadOutput("The custom AI provider returned an unexpected format.") from e
            raise AIBadOutput(
                f"AI returned an unexpected format: {e}", raw=json.dumps(data)[:500]
            ) from e
        self._usage_local.value = _extract_usage(data, model)
        return content

    def _chat_anthropic(
        self,
        messages: list[dict],
        max_tokens: int,
        key: str,
        model: str = ANTHROPIC_MODEL,
        timeout: float | None = None,
    ) -> str:
        """POST to Anthropic's native /v1/messages (x-api-key + version header).

        Translates the OpenAI-shaped ``messages`` into native content blocks —
        including base64 image blocks for vision.
        """
        url = "https://api.anthropic.com/v1/messages"
        # Anthropic takes the system prompt as its own field, not as a message.
        system = "\n\n".join(
            str(m.get("content") or "") for m in messages if m.get("role") == "system"
        )
        body = json.dumps(
            {
                "model": model or ANTHROPIC_MODEL,
                "max_tokens": max_tokens,
                **({"system": system} if system else {}),
                "messages": self._to_anthropic_messages(
                    [m for m in messages if m.get("role") != "system"]
                ),
            }
        ).encode()
        req = urllib.request.Request(
            url, data=body, method="POST",
            headers={
                "x-api-key": key,
                "anthropic-version": ANTHROPIC_VERSION,
                "Content-Type": "application/json",
                "User-Agent": _USER_AGENT,
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout or _HTTP_TIMEOUT) as r:
                data = json.load(r)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            if e.code in (401, 403):
                raise AIUnavailable(
                    f"Anthropic rejected the API key (HTTP {e.code})."
                ) from e
            if e.code == 429 or e.code >= 500:
                raise AIRetryable(
                    f"Anthropic is temporarily unavailable (HTTP {e.code}) — retrying may succeed."
                ) from e
            raise AIBadOutput(f"Anthropic returned HTTP {e.code}: {detail}") from e
        except TimeoutError as e:
            raise AIRetryable("AI response took too long (timeout) — try again or shorten the request.") from e
        except urllib.error.URLError as e:
            raise AIRetryable(f"Could not call Anthropic: {e.reason}") from e

        try:
            blocks = data["content"]
            content = "".join(
                b.get("text", "") for b in blocks if b.get("type") == "text"
            )
        except (KeyError, TypeError) as e:
            raise AIBadOutput(
                f"Anthropic returned an unexpected format: {e}", raw=json.dumps(data)[:500]
            ) from e
        self._usage_local.value = _extract_usage(data, model or ANTHROPIC_MODEL)
        return content

    @staticmethod
    def _to_anthropic_messages(messages: list[dict]) -> list[dict]:
        """Map OpenAI-style messages to Anthropic's native content-block shape.

        Text blocks pass through; ``image_url`` data URIs become base64 image
        blocks (``{"type":"image","source":{"type":"base64",...}}``).
        """
        out: list[dict] = []
        for m in messages:
            role = m.get("role", "user")
            content = m.get("content")
            if isinstance(content, str):
                out.append({"role": role, "content": content})
                continue
            blocks: list[dict] = []
            for c in content or []:
                ctype = c.get("type")
                if ctype == "text":
                    blocks.append({"type": "text", "text": c.get("text", "")})
                elif ctype == "image_url":
                    src = (c.get("image_url") or {}).get("url", "")
                    if src.startswith("data:") and ";base64," in src:
                        head, b64 = src.split(";base64,", 1)
                        media_type = head[len("data:"):] or "image/png"
                        blocks.append(
                            {
                                "type": "image",
                                "source": {
                                    "type": "base64",
                                    "media_type": media_type,
                                    "data": b64,
                                },
                            }
                        )
            out.append({"role": role, "content": blocks})
        return out

    # --- key check (Account → BYOK profile "Test") -------------------------

    def test_key(self, settings: ProviderSettings) -> str:
        """Fire the smallest possible chat at the profile's provider to prove
        the key/model/base-URL combination works. Returns the resolved model
        id on success; raises AIUnavailable/AIBadOutput (with the provider's
        own message) otherwise — the endpoint maps those to ``ok: false``.
        """
        self._chat(
            [{"role": "user", "content": [{"type": "text", "text": "Reply with the single word: ok"}]}],
            max_tokens=10,
            settings=settings,
        )
        return (settings.model or "").strip() or PROVIDER_DEFAULT_MODELS.get(
            settings.provider, ""
        )

    # --- feature #1: image -> svg -----------------------------------------

    def image_to_svg(
        self,
        raw: bytes,
        media_type: str,
        enrichment: str = "",
        settings: ProviderSettings | None = None,
    ) -> str:
        """Send the image to Claude vision (on Databricks) and return sanitized SVG.

        ``enrichment`` — optional user prompting layered on top of the base
        redraw instructions (style, palette, labels, layout wishes). The base
        safety constraints always win over user wishes.
        """
        b64 = base64.standard_b64encode(raw).decode()
        data_uri = f"data:{media_type};base64,{b64}"
        text = IMAGE_PROMPT
        if enrichment:
            text += (
                "\n\nUser enrichment instructions (follow them for style/"
                "content, but NEVER override the safety requirements above):\n"
                + enrichment
            )
        messages = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": text},
                    {"type": "image_url", "image_url": {"url": data_uri}},
                ],
            }
        ]
        text = self._chat(
            messages, max_tokens=8000, settings=settings, timeout=_IMAGE_TIMEOUT
        )
        markup = _strip_fences(text)
        if not markup:
            raise AIBadOutput("The model did not return any SVG content.", raw=text)
        try:
            return sanitize_svg(markup)
        except ValueError as e:
            raise AIBadOutput(f"Invalid SVG: {e}", raw=text) from e

    def image_to_diagram(
        self,
        raw: bytes,
        media_type: str,
        enrichment: str = "",
        settings: ProviderSettings | None = None,
        palette: str = board_palette.DEFAULT_PALETTE,
    ) -> dict:
        """Vision → EDITABLE diagram JSON built from the predefined shapes.

        The image→board flow must produce real noddle nodes/edges — NOT a
        freeform SVG reproduction (raw ``<path>`` soup can't be restyled,
        connected or co-edited). Same full-board pipeline as
        ``text_to_diagram``, so nested containers and semantic shapes survive.
        """
        b64 = base64.standard_b64encode(raw).decode()
        system = (
            "You recreate a sketch / whiteboard photo / diagram screenshot "
            "as the first content of a noddle board — a collaborative "
            "diagram/whiteboard app.\n\n"
            + _BOARD_MODEL + "\n" + _LAYOUT_RULES + "\n" + _IMAGE_RULES + "\n"
            + _colour_rules(palette)
            + "\nRESTYLE, don't photocopy: keep the source's STRUCTURE, labels "
            "and spatial arrangement, but repaint every shape with the colours "
            "above.\n"
            + _NODE_DEFAULTS
            + "\nRespond with ONLY a compact JSON object (no prose, no code "
            'fences): {"nodes":[...],"edges":[...]}'
        )
        text = "Recreate the attached image as an editable board."
        if enrichment:
            text += (
                "\n\nUser enrichment instructions (follow them for naming/"
                "structure, but keep the JSON contract):\n" + enrichment
            )
        messages = [
            {"role": "system", "content": system},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": text},
                    {"type": "image_url", "image_url": {"url": f"data:{media_type};base64,{b64}"}},
                ],
            },
        ]
        return self._generate_board("image_to_diagram", messages, settings, palette)

    def _generate_board(
        self,
        action: str,
        messages: list[dict],
        settings: ProviderSettings | None,
        palette: str,
    ) -> dict:
        """Shared tail of the two generators: call, normalize, repair, paint."""
        data, raw = self._chat_json(
            messages, max_tokens=_BOARD_MAX_TOKENS, settings=settings, timeout=_IMAGE_TIMEOUT
        )
        nodes, edges = self._normalize_full_diagram(data)
        if not nodes:
            raise AIBadOutput("The model returned an empty board.", raw=raw)
        return _finish_generated(action, nodes, edges, palette)

    # --- feature #2: text -> editable diagram -----------------------------

    def text_to_diagram(
        self,
        text: str,
        fmt: str,
        settings: ProviderSettings | None = None,
        image: str | None = None,
        palette: str = board_palette.DEFAULT_PALETTE,
    ) -> dict:
        """Turn free text or a Mermaid flowchart into noddle diagram JSON.

        The model emits the FULL board model (the one edit_diagram speaks), so
        it can use containers, semantic shapes, charts on a grid, and pictures
        composed from shapes — not just a flowchart. ``image`` optionally
        attaches a reference picture (a validated ``data:image/…`` URL).
        """
        if fmt == "mermaid":
            intro = (
                "The input below is Mermaid flowchart syntax. Convert it into "
                "an editable node/edge diagram (PROCESS intent)."
            )
        else:
            intro = (
                "The input below describes what to put on a fresh board. "
                "Create it."
            )
        system = (
            "You create the first content of a noddle board — a collaborative "
            "diagram/whiteboard app — from a text description.\n\n"
            + _INTENT_RULES + "\n" + _BOARD_MODEL + "\n" + _LAYOUT_RULES + "\n"
            + _colour_rules(palette)
            + _NODE_DEFAULTS
            + "\nRespond with ONLY a compact JSON object (no prose, no code "
            'fences): {"nodes":[...],"edges":[...]}'
        )
        user_text = f"{intro}\n\nInput:\n{text}"
        content: object = user_text
        if image:
            # Image first, its guidance right next to it: models follow that
            # better than a note at the end of the system message.
            content = [
                {"type": "image_url", "image_url": {"url": image}},
                {
                    "type": "text",
                    "text": (
                        "The image ABOVE is the visual REFERENCE for this request: "
                        "mirror its structure, layout and grouping closely "
                        "(described with the board model — never embed the raw "
                        "image), then apply the instruction below to it.\n\n" + user_text
                    ),
                },
            ]
        messages = [
            {"role": "system", "content": system},
            {"role": "user", "content": content},
        ]
        return self._generate_board("text_to_diagram", messages, settings, palette)

    # --- feature #3: live co-editing (chat edits the current diagram) ------

    def edit_diagram(
        self,
        diagram: dict,
        instruction: str,
        history: list[dict] | None = None,
        settings: ProviderSettings | None = None,
        model: str | None = None,
        image: str | None = None,
        mode: str = "edit",
    ) -> dict:
        """Apply a natural-language instruction to the CURRENT diagram.

        The model receives the board JSON and returns only the OPERATIONS that
        change it (add/update/delete) plus a one-line reply; the server applies
        them and still answers with the full updated board, so the client
        contract is unchanged. Existing ids/positions/styles survive unless the
        instruction demands otherwise. The result is defensively normalized
        before it reaches the client.

        ``model`` optionally selects the Databricks serving-endpoint for this
        call (per chat session); it is whitelisted and falls back to the default
        when absent/invalid. Ignored for BYOK callers (they use their own model).

        ``image`` optionally attaches a reference image (a validated
        ``data:image/…;base64,…`` URL — the router caps its size). When present
        it is sent to the vision model alongside the instruction as an
        ``image_url`` content block (same shape ``image_to_svg`` uses), so the
        user can say "recreate this screenshot" or "match these colors".

        ``mode`` "ask" answers a question with the board as CONTEXT ONLY (no
        mutation, long-form reply); "edit" (default) is the co-editing contract,
        where the model may still return no operations for pure questions.
        Both return the same envelope — ``nodes``/``edges`` are None whenever
        nothing should be applied.
        """
        if mode == "ask":
            return self._ask_about_diagram(
                diagram, instruction, history, settings=settings, model=model, image=image
            )
        current = _prompt_board_json(diagram)
        # Stable content (persona, board model, layout, contract) lives in the
        # SYSTEM message, so providers can cache it and the per-turn message
        # stays small.
        system = (
            "You are Claude — a live co-editor inside noddle, a collaborative "
            "diagram board. Apply the user's instruction to the CURRENT diagram "
            "and respond with the OPERATIONS that change it. Other humans are "
            "editing the same board live, so touch ONLY what the instruction "
            "asks for.\n\n"
            + _INTENT_RULES + "\n" + _BOARD_MODEL + "\n" + _LAYOUT_RULES + "\n"
            + _colour_rules(board_palette.DEFAULT_PALETTE)
            + "\n### Palette when EDITING an existing board\n"
            "The palette above is for new content. On an existing board the "
            "board's OWN colours win: match the neighbours of what you add, and "
            "never restyle objects the user didn't ask you to restyle.\n"
            "\n## Editing contract — emit OPERATIONS, never the whole board\n"
            "- Emit ONLY what changes. NEVER include unchanged objects — the "
            "app applies your ops onto the live board; echoing an unchanged "
            "object can clobber a collaborator's edit.\n"
            '- Op vocabulary: {"op":"add","node":{…}} | {"op":"add","edge":{…}} '
            '| {"op":"update","node":{…}} | {"op":"update","edge":{…}} | '
            '{"op":"delete","id":"<node-or-edge id>"}\n'
            '- "update" carries the SAME id plus the fields that change; every '
            "field you leave out keeps its value. Turn a flag off with false.\n"
            "- Deleting a node auto-deletes every edge touching it — do NOT "
            "emit delete ops for those edges.\n"
            "- Resizing a container frame (and shifting whatever sits below "
            "it) to fit a node you add INTO that group COUNTS as a required "
            "change — an overflowing frame is a bug; emit an update op for "
            "every node you move.\n"
            f'- New node defaults: short unique id; w=160,h=72; fill "{_NODE_FILL}", '
            f'stroke "{_NODE_STROKE}", strokeWidth 2 — but MATCH the palette of '
            "the group you are adding into when one exists.\n"
            "- If the instruction is a QUESTION, a request for advice, or needs "
            'no board change: return "ops": [] and put your full answer in '
            '"message".\n'
            "\nRespond with ONLY a compact JSON object (no prose, no code "
            'fences): {"message":"<one short sentence in the same language the '
            'user wrote in, about what you changed>","ops":[...]}\n'
        )
        if image:
            system += (
                "An image is ATTACHED as a visual reference. Use it per the "
                "instruction (e.g. recreate its structure as nodes/edges, or "
                "match its colors/layout) — describe shapes with the board "
                "model above; never embed the raw image.\n"
            )
        prompt = f"CURRENT diagram JSON:\n{current}\n\nInstruction: {instruction}"

        # Multi-turn: recent conversation (text only) precedes the working
        # request, so follow-ups keep their referents ("it", "the one I just added").
        # The diagram itself is always the FRESH one in the final message.
        messages: list[dict] = [{"role": "system", "content": system}]
        for h in (history or [])[-12:]:
            role = h.get("role")
            content = str(h.get("content", ""))[:2000]
            if role in ("user", "assistant") and content.strip():
                messages.append({"role": role, "content": content})
        # The working request carries an image_url block when a reference image
        # is attached (OpenAI content shape — the Anthropic adapter translates
        # it to a native base64 image block).
        if image:
            messages.append(
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": image}},
                    ],
                }
            )
        else:
            messages.append({"role": "user", "content": prompt})

        endpoint = self._resolve_endpoint(model)
        data, raw = self._chat_json(
            messages, max_tokens=_BOARD_MAX_TOKENS, settings=settings, endpoint=endpoint
        )
        ops = data.get("ops")
        if isinstance(ops, str):
            ops = _listify_json_array(ops, "edit ops")
        # "ops" is the contract; a full board is still accepted from a model
        # that ignored it.
        full = data.get("diagram")
        if not isinstance(full, dict) and isinstance(data.get("nodes"), list):
            full = data
        if isinstance(ops, list) and ops:
            nodes, edges = self._apply_ops(diagram, ops)
        elif isinstance(full, dict):
            nodes, edges = self._normalize_full_diagram(full)
        elif ops == [] or data.get("diagram", "missing") is None:
            # A question / no-op — nothing to apply. The client checks
            # nodes/edges for null and skips the board merge.
            message = str(data.get("message") or "").strip()[:6000] or "Nothing to change."
            return {
                "message": message,
                "nodes": None,
                "edges": None,
                "usage": self.last_call_usage(),
            }
        else:
            raise AIBadOutput("Result is missing 'ops'.", raw=raw)
        # The draw palette for what THIS edit added — existing objects keep
        # the user's colours (domain/board_palette.py).
        before = {
            str(o.get("id"))
            for o in [*(diagram.get("nodes") or []), *(diagram.get("edges") or [])]
            if isinstance(o, dict)
        }
        added = {str(o.get("id")) for o in [*nodes, *edges] if isinstance(o, dict) and str(o.get("id")) not in before}
        if added:
            board_palette.enforce(nodes, edges, only_ids=added)
            # Only what this edit added may move.
            repair_layout(nodes, edges, movable=added)
        message = str(data.get("message") or "Diagram updated.")[:600]
        return {
            "message": message,
            "nodes": nodes,
            "edges": edges,
            "usage": self.last_call_usage(),
        }

    def _ask_about_diagram(
        self,
        diagram: dict,
        instruction: str,
        history: list[dict] | None = None,
        settings: ProviderSettings | None = None,
        model: str | None = None,
        image: str | None = None,
    ) -> dict:
        """Consultant mode: answer a question with the board as CONTEXT ONLY.

        The editing contract forces short "what I changed" replies, which made
        the co-editor useless for "is this architecture right?" questions.
        This path never mutates the board, so the model can answer at length
        (best practices, reviews, trade-offs). Same envelope as
        ``edit_diagram`` with ``nodes``/``edges`` = None.
        """
        current = _prompt_board_json(diagram)
        prompt = (
            "You are Claude — a senior software architect and technical "
            "consultant embedded in noddle, a collaborative diagram board. "
            "The user is ASKING, not editing: do not change the board. Use "
            "the CURRENT diagram JSON below as context when relevant "
            "(architecture reviews, best practices, missing components, "
            "naming, trade-offs) and answer directly and concretely, in the "
            "user's language.\n"
            "Respond with ONLY a JSON object (no code fences): "
            '{"message":"<your full answer — plain text, short paragraphs '
            'and simple - bullets>"}\n\n'
        )
        if image:
            prompt += "An image is ATTACHED as a visual reference for the question.\n\n"
        prompt += f"CURRENT diagram JSON:\n{current}\n\nQuestion: {instruction}"

        messages: list[dict] = []
        for h in (history or [])[-12:]:
            role = h.get("role")
            content = str(h.get("content", ""))[:2000]
            if role in ("user", "assistant") and content.strip():
                messages.append({"role": role, "content": content})
        if image:
            messages.append(
                {
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": image}},
                    ],
                }
            )
        else:
            messages.append({"role": "user", "content": prompt})

        endpoint = self._resolve_endpoint(model)
        data, _raw = self._chat_json(
            messages, max_tokens=8000, settings=settings, endpoint=endpoint
        )
        message = str(data.get("message") or "").strip()[:6000] or (
            "I couldn't produce an answer — please rephrase the question."
        )
        return {
            "message": message,
            "nodes": None,
            "edges": None,
            "usage": self.last_call_usage(),
        }

    def _apply_ops(self, diagram: dict, ops: list) -> tuple[list, list]:
        """Apply model-emitted add/update/delete ops onto the input diagram.

        Map surgery only — the merged result goes through
        ``_normalize_full_diagram``, so id sanitization, caps, attachment
        validation and dropping the edges of a deleted node reuse that path.

        Lenient by design: a bad op (unknown id, missing payload, unknown verb)
        is SKIPPED, never a hard failure. An "update" of an object a
        collaborator deleted mid-call must not resurrect it. An update merges
        onto the stored object, so a field the model left out is kept.
        """
        nodes: dict[str, dict] = {
            str(n["id"]): n
            for n in diagram.get("nodes", [])
            if isinstance(n, dict) and n.get("id")
        }
        edges: dict[str, dict] = {
            str(e["id"]): e
            for e in diagram.get("edges", [])
            if isinstance(e, dict) and e.get("id")
        }
        skipped = 0
        for op in ops[:400]:
            if not isinstance(op, dict):
                skipped += 1
                continue
            verb = op.get("op")
            if verb == "delete":
                oid = str(op.get("id", ""))
                if nodes.pop(oid, None) is None and edges.pop(oid, None) is None:
                    skipped += 1  # already gone (collab race) or hallucinated
            elif verb in ("add", "update"):
                obj = op.get("node")
                target = nodes
                if not isinstance(obj, dict):
                    obj = op.get("edge")
                    target = edges
                if not isinstance(obj, dict) or not obj.get("id"):
                    skipped += 1
                    continue
                oid = str(obj["id"])
                if verb == "add" and oid in target:
                    # Mint a fresh id rather than clobber an existing object.
                    base, k = oid, 1
                    while oid in target:
                        oid = f"{base}_{k}"
                        k += 1
                    obj = {**obj, "id": oid}
                if verb == "update":
                    if oid not in target:
                        skipped += 1
                        continue
                    obj = {**target[oid], **obj}
                target[oid] = obj
            else:
                skipped += 1
        if skipped:
            logger.info("edit_diagram: %d of %d ops skipped", skipped, len(ops))
        return self._normalize_full_diagram(
            {"nodes": list(nodes.values()), "edges": list(edges.values())}
        )

    @staticmethod
    def _normalize_full_diagram(diagram: dict) -> tuple[list, list]:
        """Defensive normalization of a model-produced FULL diagram.

        IMPORTANT: this must round-trip every field the editor UI writes
        (see web/src/editor-core/diagram/types.ts). Stripping a field here
        silently destroys user data on every AI edit — that is exactly how
        edge label blocks and z paint order used to vanish.
        """

        def num(v: object, dflt: float) -> float:
            return float(v) if isinstance(v, (int, float)) else dflt

        def opt_num(v: object) -> float | None:
            # bool is an int subclass — reject it explicitly
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                return float(v)
            return None

        def color(v: object, dflt: str) -> str:
            """CSS-paint whitelist. Models occasionally emit a corrupted value
            (e.g. a space inside a hex code — "#d4 e2ec"), and SVG renders any
            invalid paint as BLACK; whitespace inside a candidate hex/rgb is
            stripped, anything still unrecognizable falls back to the default.
            """
            if not isinstance(v, str):
                return dflt
            s = re.sub(r"\s+", "", v)[:32]
            if (
                re.fullmatch(r"#[0-9a-fA-F]{3,8}", s)
                or re.fullmatch(r"[a-zA-Z]{3,20}", s)  # named colors, transparent, none
                or re.fullmatch(r"(?:rgb|rgba|hsl|hsla)\([0-9.,%/]{1,24}\)", s)
            ):
                return s
            return dflt

        def speed(v: object) -> float | None:
            # 0.5 | 1 | 2 (legacy discrete FlowSpeed)
            f = opt_num(v)
            return f if f in (0.5, 1.0, 2.0) else None

        nodes: list[dict] = []
        seen: set[str] = set()
        raw_nodes = _listify_json_array(diagram.get("nodes"))
        if not raw_nodes and not isinstance(diagram.get("nodes"), list):
            raise AIBadOutput("'nodes' must be an array.")
        for i, n in enumerate(raw_nodes[:300]):
            if not isinstance(n, dict):
                continue
            nid = _safe_node_id(str(n.get("id", "")), i)
            base, k = nid, 1
            while nid in seen:
                nid = f"{base}_{k}"
                k += 1
            seen.add(nid)
            # The shape catalog lives in the frontend (shapeDefs) and keeps
            # growing — accept any identifier-shaped kind instead of coercing
            # catalog shapes (cylinder, sticky, offPage…) down to "rounded";
            # the renderer has a default case for kinds it doesn't know.
            raw_kind = n.get("kind")
            kind = (
                raw_kind
                if isinstance(raw_kind, str) and raw_kind.isidentifier() and len(raw_kind) <= 40
                else "rounded"
            )
            node: dict = {
                "id": nid,
                "kind": kind,
                "x": num(n.get("x"), 60 + (i % 3) * 220),
                "y": num(n.get("y"), 60 + (i // 3) * 150),
                "w": max(20.0, num(n.get("w"), 150)),
                "h": max(20.0, num(n.get("h"), 70)),
                "text": str(n.get("text", ""))[:200],
                "fill": color(n.get("fill"), _NODE_FILL),
                "stroke": color(n.get("stroke"), _NODE_STROKE),
                "strokeWidth": num(n.get("strokeWidth"), 2),
            }
            # Optional idle animation — passthrough with strict whitelist.
            if n.get("anim") in ("pulse", "glow", "breathe", "wobble"):
                node["anim"] = n["anim"]
                if speed(n.get("animSpeed")) is not None:
                    node["animSpeed"] = speed(n.get("animSpeed"))
            if n.get("sketch") is True:
                node["sketch"] = True
            rot = n.get("rotation")
            if isinstance(rot, (int, float)) and not isinstance(rot, bool) and float(rot) % 360:
                node["rotation"] = round(float(rot) % 360, 1)
            # Lucid-style format fields the UI writes — validated passthrough.
            fs = opt_num(n.get("fontSize"))
            if fs is not None:
                node["fontSize"] = min(200.0, max(6.0, fs))
            for flag in ("bold", "italic", "underline", "wrap"):
                if n.get(flag) is True:
                    node[flag] = True
            if isinstance(n.get("textColor"), str):
                node["textColor"] = color(n["textColor"], board_palette.INK)
            if n.get("textAlign") in ("left", "center", "right"):
                node["textAlign"] = n["textAlign"]
            # fontFamily is a TOKEN (sans|mono|serif) resolved to a real font
            # stack by the frontend; letterSpacing is clamped to sane tracking.
            if n.get("fontFamily") in ("sans", "mono", "serif"):
                node["fontFamily"] = n["fontFamily"]
            ls = opt_num(n.get("letterSpacing"))
            if ls is not None and -2 <= ls <= 8:
                node["letterSpacing"] = ls
            op = opt_num(n.get("opacity"))
            if op is not None:
                node["opacity"] = min(1.0, max(0.0, op))
            cr = opt_num(n.get("cornerRadius"))
            if cr is not None:
                node["cornerRadius"] = min(200.0, max(0.0, cr))
            if n.get("strokeDash") in ("solid", "dashed", "dotted"):
                node["strokeDash"] = n["strokeDash"]
            if isinstance(n.get("iconKey"), str):
                node["iconKey"] = n["iconKey"][:64]
            href = n.get("imageHref")
            if isinstance(href, str) and href.startswith("data:image/") and len(href) <= 500_000:
                node["imageHref"] = href
            if isinstance(n.get("groupId"), str):
                node["groupId"] = n["groupId"][:64]
            pts = n.get("points")
            if isinstance(pts, list) and 4 <= len(pts) <= 4000 and len(pts) % 2 == 0:
                # Pen stroke: flat [x0,y0,x1,y1,…] normalised to the node box.
                vals = [p for p in pts if isinstance(p, (int, float)) and not isinstance(p, bool)]
                if len(vals) == len(pts):
                    node["points"] = [min(1.0, max(0.0, float(p))) for p in vals]
            pen = n.get("pen")
            if isinstance(pen, dict):
                # Pen brush (render-time settings) — validated key by key.
                brush: dict = {}
                if pen.get("type") in ("pen", "marker", "highlighter"):
                    brush["type"] = pen["type"]
                for k in ("thinning", "smoothing", "softness"):
                    v = pen.get(k)
                    if isinstance(v, (int, float)) and not isinstance(v, bool):
                        brush[k] = min(1.0, max(0.0, float(v)))
                if isinstance(pen.get("taper"), bool):
                    brush["taper"] = pen["taper"]
                if brush:
                    node["pen"] = brush
            z = opt_num(n.get("z"))
            if z is not None:
                node["z"] = z
            # Semantic tags (role/tech/layer …) — bounded + sanitized, never
            # rendered; an AI edit must not strip an agent's annotations.
            node_meta = sanitize_object_meta(n.get("meta"))
            if node_meta:
                node["meta"] = node_meta
            nodes.append(node)

        def attachment(v: object) -> dict | None:
            if isinstance(v, str) and v in seen:
                return {"kind": "floating", "nodeId": v}
            if not isinstance(v, dict):
                return None
            kind = v.get("kind")
            if kind == "free":
                p = v.get("point")
                if isinstance(p, dict):
                    return {"kind": "free", "point": {"x": num(p.get("x"), 0), "y": num(p.get("y"), 0)}}
                return None
            nid = v.get("nodeId")
            if nid not in seen:
                return None
            if kind == "port":
                rel = v.get("rel")
                if isinstance(rel, dict):
                    return {
                        "kind": "port",
                        "nodeId": nid,
                        "rel": {"x": num(rel.get("x"), 0.5), "y": num(rel.get("y"), 0.5)},
                    }
            return {"kind": "floating", "nodeId": nid}

        edges: list[dict] = []
        raw_edges = _listify_json_array(diagram.get("edges"))
        eids: set[str] = set()
        for i, e in enumerate(raw_edges[:600]):
            if not isinstance(e, dict):
                continue
            src = attachment(e.get("source"))
            tgt = attachment(e.get("target"))
            if src is None or tgt is None:
                continue  # never emit dangling refs
            eid = _safe_node_id(str(e.get("id", "")), i) or f"e{i}"
            while eid in eids:
                eid += "x"
            eids.add(eid)
            edge: dict = {
                "id": eid,
                "source": src,
                "target": tgt,
                # "curved" must survive AI edits — dropping it would silently
                # re-route a user's curved arrows to elbow.
                "routing": e.get("routing") if e.get("routing") in ("straight", "elbow", "curved") else "elbow",
                "stroke": color(e.get("stroke"), board_palette.INK),
                "strokeWidth": num(e.get("strokeWidth"), 2),
                "endArrow": bool(e.get("endArrow", True)),
                "startArrow": bool(e.get("startArrow", False)),
                "animated": bool(e.get("animated", False)),
            }
            label = e.get("label")
            if isinstance(label, str) and label.strip():
                edge["label"] = label.strip()[:120]
                # A model sometimes sends the same text in `label` and in a
                # `labels[]` block; both would be drawn.
                dup = e.get("labels")
                if isinstance(dup, list) and any(
                    isinstance(x, dict) and str(x.get("text") or "").strip() == edge["label"]
                    for x in dup
                ):
                    del edge["label"]
            # Multi-label text blocks along the line (Lucid-style). These are
            # user content — dropping them here was the "text on the arrow
            # vanishes after an AI edit" bug.
            raw_labels = e.get("labels")
            if isinstance(raw_labels, list):
                blocks: list[dict] = []
                for j, b in enumerate(raw_labels[:12]):
                    if not isinstance(b, dict):
                        continue
                    btext = b.get("text")
                    if not isinstance(btext, str) or not btext.strip():
                        continue
                    t = opt_num(b.get("t"))
                    blocks.append(
                        {
                            "id": str(b.get("id") or f"l{j}")[:24],
                            "t": min(1.0, max(0.0, t if t is not None else 0.5)),
                            "text": btext[:300],
                        }
                    )
                if blocks:
                    edge["labels"] = blocks
            if e.get("flowStyle") in ("dash", "dots", "beam", "pulse"):
                edge["flowStyle"] = e["flowStyle"]
            # flowSpeed is continuous these days (UI slider maps to value/50);
            # the legacy 0.5|1|2 values fall inside the clamp too.
            fspeed = opt_num(e.get("flowSpeed"))
            if fspeed is not None and 0 < fspeed <= 10:
                edge["flowSpeed"] = fspeed
            if e.get("flowIntensity") in ("subtle", "normal", "strong"):
                edge["flowIntensity"] = e["flowIntensity"]
            if e.get("dash") in ("dashed", "dotted"):
                edge["dash"] = e["dash"]
            for side in ("endHead", "startHead"):
                if e.get(side) in ("none", "arrow", "triangle", "circle", "diamond"):
                    edge[side] = e[side]
            ez = opt_num(e.get("z"))
            if ez is not None:
                edge["z"] = ez
            edge_meta = sanitize_object_meta(e.get("meta"))
            if edge_meta:
                edge["meta"] = edge_meta
            wps = e.get("waypoints")
            if isinstance(wps, list) and wps:
                pts = [
                    {"x": num(p.get("x"), 0), "y": num(p.get("y"), 0)}
                    for p in wps[:24]
                    if isinstance(p, dict)
                ]
                if pts:
                    edge["waypoints"] = pts
            edges.append(edge)

        return nodes, edges
