"""The shape catalog must not drift between the editor and the backend.

`web/src/editor-core/diagram/types.ts` owns the NodeKind union; two backend
places mirror it — the KINDS whitelist inside `_normalize_full_diagram` and the
kind list inside the `_BOARD_MODEL` prompt. Add a shape to types.ts, forget the
whitelist, and every AI-generated board silently degrades that shape to a plain
"rounded" box: no error, no log, just a wrong-looking board. These tests fail
loudly instead.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from app.services import ai as ai_module
from app.services.ai import AIService

TYPES_TS = (
    Path(__file__).resolve().parents[2]
    / "web"
    / "src"
    / "editor-core"
    / "diagram"
    / "types.ts"
)


def editor_kinds() -> set[str]:
    """The NodeKind string-literal union from the editor's types.ts."""
    src = TYPES_TS.read_text("utf-8")
    body = re.search(r"export type NodeKind =(.*?);", src, re.S)
    assert body, "NodeKind union not found — did types.ts move?"
    return set(re.findall(r'"([A-Za-z]+)"', body.group(1)))


@pytest.fixture()
def svc() -> AIService:
    return AIService()


@pytest.mark.skipif(not TYPES_TS.exists(), reason="editor sources not present")
def test_every_editor_kind_survives_normalization(svc: AIService) -> None:
    """A kind the editor knows must come back unchanged, not coerced to rounded."""
    coerced = []
    for kind in sorted(editor_kinds()):
        nodes, _ = svc._normalize_full_diagram(
            {
                "nodes": [
                    {
                        "id": "n1",
                        "kind": kind,
                        "x": 10.0,
                        "y": 10.0,
                        "w": 140.0,
                        "h": 80.0,
                        "text": "t",
                        "fill": "#eef4ff",
                        "stroke": "#2563eb",
                        "strokeWidth": 2.0,
                    }
                ],
                "edges": [],
            }
        )
        if nodes[0]["kind"] != kind:
            coerced.append(kind)
    assert not coerced, (
        "these editor kinds are missing from KINDS in _normalize_full_diagram "
        f"and would silently render as boxes: {coerced}"
    )


@pytest.mark.skipif(not TYPES_TS.exists(), reason="editor sources not present")
def test_board_prompt_offers_every_kind() -> None:
    """The prompt must advertise the same catalog the whitelist accepts —
    a kind the model is never told about is a shape it will never pick."""
    prompt = ai_module._BOARD_MODEL
    # User-only kinds the model must NEVER emit: a pen stroke is the user's
    # own ink — the normalizer preserves it through edits, the prompt
    # deliberately never offers it.
    prompt_exempt = {"freedraw"}
    missing = [k for k in sorted(editor_kinds() - prompt_exempt) if k not in prompt]
    assert not missing, f"kinds absent from the _BOARD_MODEL prompt: {missing}"


def test_normalizer_drops_legacy_label_duplicated_in_blocks() -> None:
    """A model emitting the same text in `label` AND a `labels[]` block used
    to double-render the chip (EdgeView draws both). Different texts keep
    both fields — that is two genuine labels."""
    base = {
        "nodes": [
            {"id": "a", "kind": "rect", "x": 0, "y": 0, "w": 100, "h": 50},
            {"id": "b", "kind": "rect", "x": 300, "y": 0, "w": 100, "h": 50},
        ],
    }
    dup = dict(base, edges=[{
        "id": "e1", "source": "a", "target": "b",
        "label": "QUERY", "labels": [{"id": "l0", "t": 0.3, "text": "QUERY"}],
    }])
    _, edges = ai_module.AIService._normalize_full_diagram(dup)
    assert "label" not in edges[0]
    assert [b["text"] for b in edges[0]["labels"]] == ["QUERY"]

    distinct = dict(base, edges=[{
        "id": "e1", "source": "a", "target": "b",
        "label": "QUERY", "labels": [{"id": "l0", "t": 0.3, "text": "RESPONSE"}],
    }])
    _, edges = ai_module.AIService._normalize_full_diagram(distinct)
    assert edges[0]["label"] == "QUERY"
    assert [b["text"] for b in edges[0]["labels"]] == ["RESPONSE"]
