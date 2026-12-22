"""Prompt thrift: the board JSON sent to the model strips default-valued
fields — LOSSLESSLY. The oracle is the normalizer itself: stripped and full
serializations must normalize to the same diagram, and the defaults table is
read off a probe object so it can never drift from `_normalize_full_diagram`.
"""

from __future__ import annotations

import json

from app.services.ai import AIService, _normalizer_defaults, _prompt_board_json

# A board exercising defaults AND non-defaults side by side.
RICH = {
    "nodes": [
        {  # everything at defaults → should slim down to the geometry core
            "id": "a1", "kind": "rect", "x": 10.0, "y": 20.0, "w": 100.0, "h": 50.0,
            "text": "", "fill": None, "stroke": None, "strokeWidth": 2.0,
        },
        {  # deliberate styling → every non-default must SURVIVE
            "id": "b2", "kind": "cylinder", "x": 300.25, "y": 40.0, "w": 120.0, "h": 90.0,
            "text": "DB", "fill": "#ecfeff", "stroke": "#0891b2", "strokeWidth": 4.0,
            "bold": True, "fontSize": 16.0, "z": 3.0,
        },
    ],
    "edges": [
        {
            "id": "e1", "source": "a1", "target": "b2",
            "routing": "elbow", "stroke": "#475569", "strokeWidth": 2.0,
            "endArrow": True, "startArrow": False, "animated": False,
        },
        {
            "id": "e2", "source": "b2", "target": "a1",
            "routing": "straight", "stroke": "#dc2626", "strokeWidth": 3.0,
            "endArrow": True, "startArrow": True, "animated": True,
            "label": "retry",
        },
    ],
}


def normalized(diagram_json: str):
    return AIService._normalize_full_diagram(json.loads(diagram_json))


def full_dump(d: dict) -> str:
    return json.dumps(
        {"nodes": d["nodes"], "edges": d["edges"]}, ensure_ascii=False, separators=(",", ":")
    )


def test_probe_defaults_include_the_boring_fields():
    nd, ed = _normalizer_defaults()
    assert nd["strokeWidth"] == 2 and nd["text"] == ""
    assert ed["routing"] == "elbow" and ed["endArrow"] is True and ed["animated"] is False


def rounded(objs: list) -> list:
    """Sub-pixel rounding is the ONE intended lossy step — normalize it away
    so the equality below asserts everything else survives exactly."""
    return [
        {
            k: (round(v, 1) if isinstance(v, (int, float)) and not isinstance(v, bool) else v)
            for k, v in o.items()
        }
        for o in objs
    ]


def test_thrift_is_lossless_through_the_normalizer():
    # First normalize RICH the way a stored board would be, then thrift that.
    nodes, edges = AIService._normalize_full_diagram(RICH)
    stored = {"nodes": nodes, "edges": edges}
    lean = _prompt_board_json(stored)
    a_nodes, a_edges = normalized(lean)
    b_nodes, b_edges = normalized(full_dump(stored))
    assert rounded(a_nodes) == rounded(b_nodes)
    assert rounded(a_edges) == rounded(b_edges)


def test_thrift_actually_saves_tokens_and_keeps_intent():
    nodes, edges = AIService._normalize_full_diagram(RICH)
    stored = {"nodes": nodes, "edges": edges}
    lean = _prompt_board_json(stored)
    full = full_dump(stored)
    assert len(lean) < len(full)  # it must actually shrink
    parsed = json.loads(lean)
    a1 = next(n for n in parsed["nodes"] if n["id"] == "a1")
    b2 = next(n for n in parsed["nodes"] if n["id"] == "b2")
    assert "strokeWidth" not in a1 and "text" not in a1  # defaults stripped
    assert b2["fill"] == "#ecfeff" and b2["bold"] is True  # intent kept
    e1 = next(e for e in parsed["edges"] if e["id"] == "e1")
    e2 = next(e for e in parsed["edges"] if e["id"] == "e2")
    assert "routing" not in e1 and "animated" not in e1
    assert e2["routing"] == "straight" and e2["label"] == "retry"


def test_thrift_never_breaks_on_junk_input():
    # Anything weird → fall back to a full dump, never raise.
    junk = {"nodes": "not-a-list", "edges": [{"id": 1}]}
    out = _prompt_board_json(junk)
    assert json.loads(out)  # valid JSON either way
