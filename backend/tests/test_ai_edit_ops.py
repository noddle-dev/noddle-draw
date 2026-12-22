"""_apply_ops — the ops protocol behind /api/ai/edit-diagram.

The model emits only the CHANGED objects (add/update/delete ops); the server
applies them onto the diagram it received and normalizes the merged result
through the same `_normalize_full_diagram` path the legacy full-board protocol
used. These tests are pure in-memory: no HTTP, no provider.
"""

from __future__ import annotations

import pytest

from app.services.ai import AIService


def _node(nid: str, **over) -> dict:
    base = {
        "id": nid,
        "kind": "rounded",
        "x": 60.0,
        "y": 60.0,
        "w": 150.0,
        "h": 70.0,
        "text": nid,
        "fill": "#eef4ff",
        "stroke": "#2563eb",
        "strokeWidth": 2.0,
    }
    base.update(over)
    return base


def _edge(eid: str, src: str, tgt: str, **over) -> dict:
    base = {
        "id": eid,
        "source": {"kind": "floating", "nodeId": src},
        "target": {"kind": "floating", "nodeId": tgt},
        "routing": "elbow",
        "stroke": "#475569",
        "strokeWidth": 2.0,
        "endArrow": True,
        "startArrow": False,
        "animated": False,
    }
    base.update(over)
    return base


@pytest.fixture()
def svc() -> AIService:
    return AIService()


@pytest.fixture()
def board() -> dict:
    return {
        "nodes": [_node("a"), _node("b", x=300.0)],
        "edges": [_edge("e1", "a", "b")],
    }


def _ids(items: list) -> set:
    return {o["id"] for o in items}


def test_empty_ops_returns_board_unchanged(svc, board):
    nodes, edges = svc._apply_ops(board, [])
    assert _ids(nodes) == {"a", "b"}
    assert _ids(edges) == {"e1"}
    # untouched objects survive byte-relevant fields (x kept, not re-defaulted)
    assert next(n for n in nodes if n["id"] == "b")["x"] == 300.0


def test_add_node_and_edge(svc, board):
    ops = [
        {"op": "add", "node": _node("c", x=600.0)},
        {"op": "add", "edge": _edge("e2", "b", "c")},
    ]
    nodes, edges = svc._apply_ops(board, ops)
    assert _ids(nodes) == {"a", "b", "c"}
    assert _ids(edges) == {"e1", "e2"}


def test_update_merges_onto_the_stored_object(svc, board):
    nodes, _ = svc._apply_ops(board, [{"op": "update", "node": {"id": "b", "text": "renamed"}}])
    b = next(n for n in nodes if n["id"] == "b")
    assert (b["text"], b["x"], b["fill"], b["stroke"]) == ("renamed", 300.0, "#eef4ff", "#2563eb")


def test_an_unreadable_full_board_never_reads_as_delete_everything(svc, board, monkeypatch):
    monkeypatch.setattr(AIService, "_chat", lambda self, *a, **k: '{"message":"ok","diagram":{"nodes":"?"}}')
    with pytest.raises(Exception) as ei:
        svc.edit_diagram(board, "tidy up", [])
    assert "nodes" in str(ei.value)


def test_update_replaces_named_fields(svc, board):
    ops = [{"op": "update", "node": _node("a", fill="#ff0000", text="renamed")}]
    nodes, _ = svc._apply_ops(board, ops)
    a = next(n for n in nodes if n["id"] == "a")
    assert a["fill"] == "#ff0000"
    assert a["text"] == "renamed"


def test_delete_node_cascades_touching_edges(svc, board):
    nodes, edges = svc._apply_ops(board, [{"op": "delete", "id": "a"}])
    assert _ids(nodes) == {"b"}
    assert edges == []  # e1 pointed at "a" — dropped by the normalizer


def test_delete_edge_only(svc, board):
    nodes, edges = svc._apply_ops(board, [{"op": "delete", "id": "e1"}])
    assert _ids(nodes) == {"a", "b"}
    assert edges == []


def test_add_with_existing_id_mints_fresh_id(svc, board):
    ops = [{"op": "add", "node": _node("a", text="impostor")}]
    nodes, _ = svc._apply_ops(board, ops)
    assert next(n for n in nodes if n["id"] == "a")["text"] == "a"  # original kept
    assert any(n["text"] == "impostor" and n["id"] != "a" for n in nodes)


def test_update_unknown_id_is_skipped_never_resurrects(svc, board):
    # A collaborator deleted the object mid-call — the stale update must not
    # bring it back.
    ops = [{"op": "update", "node": _node("ghost")}]
    nodes, _ = svc._apply_ops(board, ops)
    assert _ids(nodes) == {"a", "b"}


def test_garbage_ops_are_skipped(svc, board):
    ops = [
        "not-a-dict",
        {"op": "teleport", "id": "a"},
        {"op": "update"},
        {"op": "add", "node": {"kind": "rect"}},  # no id
        {"op": "delete", "id": "nope"},
    ]
    nodes, edges = svc._apply_ops(board, ops)
    assert _ids(nodes) == {"a", "b"}
    assert _ids(edges) == {"e1"}


def test_edge_to_added_node_survives_normalization(svc, board):
    # Order shouldn't matter: edge op before its node op within one batch.
    ops = [
        {"op": "add", "edge": _edge("e2", "a", "new")},
        {"op": "add", "node": _node("new")},
    ]
    _, edges = svc._apply_ops(board, ops)
    assert _ids(edges) == {"e1", "e2"}


def test_golden_parity_with_full_diagram_path(svc, board):
    """The same change expressed as ops and as a full board must normalize to
    the identical result — the ops path is a strict wrapper, not a fork."""
    changed_a = _node("a", fill="#00ff00")
    added_c = _node("c", x=600.0)
    via_ops = svc._apply_ops(
        board, [{"op": "update", "node": changed_a}, {"op": "add", "node": added_c}]
    )
    via_full = svc._normalize_full_diagram(
        {"nodes": [changed_a, _node("b", x=300.0), added_c], "edges": board["edges"]}
    )
    key = lambda o: o["id"]  # noqa: E731
    assert sorted(via_ops[0], key=key) == sorted(via_full[0], key=key)
    assert sorted(via_ops[1], key=key) == sorted(via_full[1], key=key)


def test_ops_list_is_capped(svc, board):
    # 400-op cap: op #401 (a delete of "a") must be ignored.
    ops = [{"op": "update", "node": _node("a")} for _ in range(400)]
    ops.append({"op": "delete", "id": "a"})
    nodes, _ = svc._apply_ops(board, ops)
    assert "a" in _ids(nodes)


# ---- partial-completion salvage from truncated output ----------
from app.services.ai import _extract_json_array_objects  # noqa: E402


def test_extract_recovers_complete_objects_from_truncated_array():
    # A response cut off mid-object: 2 complete ops + 1 truncated tail.
    s = ('{"message":"building","ops":[{"op":"add","node":{"id":"a","x":1}},'
         '{"op":"add","node":{"id":"b","x":2}},{"op":"add","node":{"id":"c","x')
    objs = _extract_json_array_objects(s, "ops")
    assert len(objs) == 2
    assert objs[0]["node"]["id"] == "a" and objs[1]["node"]["id"] == "b"


def test_extract_is_string_and_depth_aware():
    # braces inside a string value and nested objects must not fool the scanner
    s = '{"nodes":[{"id":"n","text":"a {weird} } label","rel":{"x":0.5}}]}'
    objs = _extract_json_array_objects(s, "nodes")
    assert len(objs) == 1 and objs[0]["text"] == "a {weird} } label"


def test_extract_missing_key_returns_empty():
    assert _extract_json_array_objects('{"foo":1}', "ops") == []


def test_normalize_tolerates_missing_edges(svc):
    # a salvaged payload may have nodes but no edges — must not raise
    nodes, edges = svc._normalize_full_diagram({"nodes": [_node("a")]})
    assert _ids(nodes) == {"a"} and edges == []


# --- expanded shape vocabulary + color hygiene ------------------


def test_normalize_passes_through_expanded_kinds(svc):
    # the full editor catalog must survive normalization — a database drawn
    # as a cylinder must stay a cylinder, never be coerced to a box
    for kind in ("cylinder", "queue", "document", "actor", "cloud",
                 "component", "umlClass", "hexagon", "parallelogram",
                 "icon", "image"):
        nodes, _ = svc._normalize_full_diagram({"nodes": [_node("a", kind=kind)]})
        assert nodes[0]["kind"] == kind


def test_normalize_rejects_unsafe_kinds(svc):
    for kind in ("<svg/>", "a b", 42, None):
        nodes, _ = svc._normalize_full_diagram({"nodes": [_node("a", kind=kind)]})
        assert nodes[0]["kind"] == "rounded"


def test_normalize_repairs_hex_color_with_stray_whitespace(svc):
    # seen in the wild: the model emitted "#d4 e2ec" — SVG renders any
    # invalid paint as black, so whitespace inside a hex code is stripped
    nodes, _ = svc._normalize_full_diagram(
        {"nodes": [_node("a", fill="#d4 e2ec", stroke=" #b9cdda ")]}
    )
    assert nodes[0]["fill"] == "#d4e2ec"
    assert nodes[0]["stroke"] == "#b9cdda"


def test_normalize_invalid_color_falls_back_to_default(svc):
    nodes, edges = svc._normalize_full_diagram(
        {
            "nodes": [_node("a", fill="url(javascript:x)", stroke="#12"),
                      _node("b", x=300.0, fill="transparent")],
            "edges": [_edge("e1", "a", "b", stroke="not a color!!")],
        }
    )
    assert nodes[0]["fill"] == "#ffffff" and nodes[0]["stroke"] == "#2d3142"
    assert nodes[1]["fill"] == "transparent"  # the container convention
    assert edges[0]["stroke"] == "#2d3142"  # ink


def test_normalize_parses_double_encoded_arrays(svc):
    # structured-output quirk (Sonnet): array fields arrive as JSON STRINGS
    import json as _json

    nodes, edges = svc._normalize_full_diagram(
        {
            "nodes": _json.dumps([_node("a"), _node("b", x=300.0)]),
            "edges": _json.dumps([_edge("e1", "a", "b")]),
        }
    )
    assert _ids(nodes) == {"a", "b"} and len(edges) == 1


def test_normalize_salvages_broken_double_encoded_array(svc):
    # inner string cut mid-object → keep the complete objects, drop the tail
    import json as _json

    good = _json.dumps(_node("a"))
    nodes, _ = svc._normalize_full_diagram(
        {"nodes": "[" + good + ', {"id":"b","kind":"re'}
    )
    assert _ids(nodes) == {"a"}


# --- pure-question replies + consultant ("ask") mode ----------------


def test_diagram_null_returns_message_only(svc, board, monkeypatch):
    """"diagram": null = the model judged it a question — the reply carries the
    full answer (cap 6000) and nodes/edges None so the client skips the merge."""
    monkeypatch.setattr(
        AIService,
        "_chat",
        lambda self, *a, **k: '{"message":"' + "x" * 7000 + '","diagram":null}',
    )
    out = svc.edit_diagram(board, "what do you think of this architecture?", [])
    assert out["nodes"] is None and out["edges"] is None
    assert len(out["message"]) == 6000


def test_missing_ops_and_diagram_still_raises(svc, board, monkeypatch):
    # absent keys (vs an explicit null) stay a 422 — garbage isn't a question
    monkeypatch.setattr(AIService, "_chat", lambda self, *a, **k: '{"message":"hi"}')
    with pytest.raises(Exception) as ei:
        svc.edit_diagram(board, "add a box", [])
    assert "ops" in str(ei.value)


def test_double_encoded_ops_are_decoded(svc, board, monkeypatch):
    """Structured-output quirk: "ops" arrives as a JSON STRING holding the
    array (seen on big "draw a whole system" edits) — decode it, don't 422."""
    import json as _json

    ops = [{"op": "add", "node": _node("cache", text="Cache")}]
    reply = _json.dumps({"message": "added", "ops": _json.dumps(ops)})
    monkeypatch.setattr(AIService, "_chat", lambda self, *a, **k: reply)
    out = svc.edit_diagram(board, "add a cache", [])
    assert any(n["id"] == "cache" for n in out["nodes"])


def test_broken_double_encoded_ops_salvage_complete_objects(svc, board, monkeypatch):
    """A truncated inner string still yields its COMPLETE ops."""
    import json as _json

    good = _json.dumps([{"op": "add", "node": _node("cache", text="Cache")}])
    broken = good[:-1] + ', {"op": "add", "node": {"id": "cu'
    reply = _json.dumps({"message": "added", "ops": broken})
    monkeypatch.setattr(AIService, "_chat", lambda self, *a, **k: reply)
    out = svc.edit_diagram(board, "add a cache", [])
    assert any(n["id"] == "cache" for n in out["nodes"])


def test_ask_mode_never_mutates_and_answers_long_form(svc, board, monkeypatch):
    seen: dict = {}

    def fake_chat(self, messages, max_tokens, **_kw):
        seen.update(messages=messages)
        return '{"message":"Here is my review."}'

    monkeypatch.setattr(AIService, "_chat", fake_chat)
    out = svc.edit_diagram(board, "review this design", [], mode="ask")
    assert out["nodes"] is None and out["edges"] is None
    assert out["message"] == "Here is my review."
    assert "CURRENT diagram JSON" in str(seen["messages"][-1]["content"])


def test_curved_routing_survives_normalization():
    """A user's curved arrow must not be re-routed to elbow by an AI edit."""
    nodes, edges = AIService._normalize_full_diagram({
        "nodes": [_node("a"), _node("b", x=400.0)],
        "edges": [_edge("e1", "a", "b", routing="curved")],
    })
    assert edges[0]["routing"] == "curved"
