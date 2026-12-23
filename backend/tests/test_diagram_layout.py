"""services/diagram_layout.repair_layout — geometry repair for AI-made boards.

Deterministic repair of the usual defects: overlapping labeled boxes and labeled edges whose endpoint gap
is narrower than the label chip. The repairer must be conservative — figurative
art (unlabeled overlapping shapes) and containment (a box inside its frame)
are overlap BY DESIGN and must never move.
"""
from __future__ import annotations

import copy

from app.domain import diagram_metrics
from app.services.diagram_layout import GAP, repair_layout


def box(nid, x, y, w=160, h=64, text="Box", fill="#e8e4f0", stroke="#2d3142", **kw):
    return {"id": nid, "kind": "rect", "x": x, "y": y, "w": w, "h": h,
            "text": text, "fill": fill, "stroke": stroke, "strokeWidth": 1, **kw}


def rect(n):
    return n["x"], n["y"], n["w"], n["h"]


def gap_between(a, b):
    ax, ay, aw, ah = rect(a)
    bx, by, bw, bh = rect(b)
    return max(bx - (ax + aw), ax - (bx + bw)), max(by - (ay + ah), ay - (by + bh))


def test_overlapping_labeled_boxes_get_separated():
    nodes = [box("a", 100, 100), box("b", 180, 110)]  # heavy x-overlap
    fixes = repair_layout(nodes, [])
    assert fixes
    gx, gy = gap_between(nodes[0], nodes[1])
    assert max(gx, gy) >= GAP - 0.01
    for n in nodes:  # coords stay on the grid
        assert n["x"] % diagram_metrics.GRID == 0 and n["y"] % diagram_metrics.GRID == 0


def test_unlabeled_figurative_overlaps_are_untouched():
    # A cat: body ellipse + head ellipse overlap on purpose. No text ⇒ no move.
    nodes = [
        {"id": "body", "kind": "ellipse", "x": 100, "y": 100, "w": 200, "h": 120,
         "text": "", "fill": "#f4a261", "stroke": "#2d3142", "strokeWidth": 1},
        {"id": "head", "kind": "ellipse", "x": 240, "y": 60, "w": 100, "h": 90,
         "text": "", "fill": "#f4a261", "stroke": "#2d3142", "strokeWidth": 1},
    ]
    before = copy.deepcopy(nodes)
    assert repair_layout(nodes, []) == []
    assert nodes == before


def test_containment_is_never_reported_or_moved():
    frame = {"id": "frame", "kind": "rect", "x": 0, "y": 0, "w": 600, "h": 400,
             "text": "Group", "fill": "transparent", "stroke": "#4f5d75",
             "strokeWidth": 1}
    child = box("child", 40, 40)
    nodes = [frame, child]
    before = copy.deepcopy(nodes)
    assert repair_layout(nodes, []) == []
    assert nodes == before


def test_children_separate_inside_and_container_grows_to_fit():
    frame = {"id": "frame", "kind": "rect", "x": 0, "y": 0, "w": 400, "h": 160,
             "text": "", "fill": "transparent", "stroke": "#4f5d75", "strokeWidth": 1}
    a = box("a", 20, 40, w=180)
    b = box("b", 150, 48, w=180)  # overlaps a inside the frame
    nodes = [frame, a, b]
    fixes = repair_layout(nodes, [])
    assert any("overlap" in f for f in fixes)
    gx, gy = gap_between(a, b)
    assert max(gx, gy) >= GAP - 0.01
    # both children still inside the (possibly grown) frame
    fx, fy, fw, fh = rect(frame)
    for n in (a, b):
        x, y, w, h = rect(n)
        assert x >= fx and y >= fy and x + w <= fx + fw and y + h <= fy + fh


def test_straddler_vs_other_group_moves_whole_groups():
    # "Memory Store" half-out of its frame overlapping another frame's child:
    # the repair lifts the pair to same-level representatives, so the FRAME
    # (with its child aboard) and the straddler move apart rigidly.
    frame = {"id": "frame", "kind": "rect", "x": 300, "y": 0, "w": 300, "h": 300,
             "text": "", "fill": "transparent", "stroke": "#4f5d75", "strokeWidth": 1}
    inner = box("inner", 340, 100)
    straddler = box("mem", 220, 110, w=200)  # overlaps `inner`, not inside frame
    nodes = [frame, inner, straddler]
    child_offset = (inner["x"] - frame["x"], inner["y"] - frame["y"])
    fixes = repair_layout(nodes, [])
    assert fixes
    gx, gy = gap_between(inner, straddler)
    assert max(gx, gy) >= GAP - 0.01
    # the frame's child kept its relative position (group moved rigidly)
    assert (inner["x"] - frame["x"], inner["y"] - frame["y"]) == child_offset


def test_labeled_edge_gap_widens_to_fit_the_chip():
    label = "Observability"
    a = box("a", 0, 0)
    b = box("b", 200, 0)  # 40px gap — legal spacing, too narrow for the chip
    edges = [{"id": "e1", "source": {"kind": "floating", "nodeId": "a"},
              "target": {"kind": "floating", "nodeId": "b"},
              "label": label, "routing": "elbow"}]
    fixes = repair_layout([a, b], edges)
    assert any("label gap" in f for f in fixes)
    gx, gy = gap_between(a, b)
    assert max(gx, gy) >= diagram_metrics.min_gap_for_label(label) - diagram_metrics.GRID


def test_unlabeled_edge_endpoints_still_count_as_semantic():
    # Real generations often build an entity as an EMPTY solid circle with a
    # transparent text node inside; the circles overlap and carry no text of
    # their own. Being an edge endpoint is the evidence they are boxes.
    a = box("a", 100, 100, text="")
    b = box("b", 180, 110, text="")
    edges = [{"id": "e1", "source": {"kind": "floating", "nodeId": "a"},
              "target": {"kind": "floating", "nodeId": "b"}}]
    assert repair_layout([a, b], edges)
    gx, gy = gap_between(a, b)
    assert max(gx, gy) >= GAP - 0.01


def test_rigid_group_move_never_grows_the_container():
    # An icon flush with its circle's rim is a design choice; a rigid group
    # move must not trigger padding growth (which would re-narrow the gaps
    # the separation just widened).
    circle = box("circle", 300, 100, w=120, h=120, text="")
    icon = box("icon", 302, 102, w=40, h=40, text="DB")  # 2px from the rim
    other = box("other", 380, 110)  # overlaps circle → groups separate
    edges = [{"id": "e1", "source": {"kind": "floating", "nodeId": "circle"},
              "target": {"kind": "floating", "nodeId": "other"}}]
    fixes = repair_layout([circle, icon, other], edges)
    assert fixes
    assert not any("grown" in f for f in fixes)
    assert (circle["w"], circle["h"]) == (120, 120)


def test_straight_edge_label_slides_off_a_third_box():
    a = box("a", 0, 200)
    b = box("b", 800, 200)
    # a third box parked exactly under the midpoint chip
    blocker = box("blocker", 400, 140, w=200, h=120)
    edges = [{"id": "e1", "source": {"kind": "floating", "nodeId": "a"},
              "target": {"kind": "floating", "nodeId": "b"},
              "label": "QUERY", "routing": "straight"}]
    fixes = repair_layout([a, b, blocker], edges)
    assert any("slid" in f for f in fixes)
    e = edges[0]
    assert "label" not in e and e["labels"][0]["text"] == "QUERY"
    assert e["labels"][0]["t"] != 0.5


def test_duplicate_legacy_label_is_dropped_not_doubled():
    a = box("a", 0, 200)
    b = box("b", 800, 200)
    blocker = box("blocker", 400, 140, w=200, h=120)
    edges = [{"id": "e1", "source": {"kind": "floating", "nodeId": "a"},
              "target": {"kind": "floating", "nodeId": "b"},
              "label": "QUERY", "routing": "straight",
              "labels": [{"id": "l0", "t": 0.5, "text": "QUERY"}]}]
    repair_layout([a, b, blocker], edges)
    e = edges[0]
    assert "label" not in e
    assert [blk["text"] for blk in e["labels"]] == ["QUERY"]


def test_repair_is_idempotent():
    nodes = [box("a", 100, 100), box("b", 180, 110), box("c", 120, 140)]
    repair_layout(nodes, [])
    settled = copy.deepcopy(nodes)
    assert repair_layout(nodes, []) == []
    assert nodes == settled


def test_never_raises_on_garbage():
    assert repair_layout([{"id": "x"}, "junk", {"id": None}], [{"bad": True}]) == []


def test_semantic_box_moves_off_a_legend_swatch_which_stays_put():
    # llm-bg poking into the legend row (real generation): the circle moves,
    # the 20px swatch — and the legend group it sits in — never does.
    big = box("big", 0, 400, w=236, h=160, text="")
    swatch = box("sw", 120, 548, w=20, h=20, text="")
    edges = [{"id": "e1", "source": {"kind": "floating", "nodeId": "big"},
              "target": {"kind": "floating", "nodeId": "sw2"}}]
    other = box("sw2", 600, 400)
    before_swatch = (swatch["x"], swatch["y"])
    fixes = repair_layout([big, swatch, other], edges)
    assert fixes
    assert (swatch["x"], swatch["y"]) == before_swatch
    gx, gy = gap_between(big, swatch)
    assert max(gx, gy) >= GAP - 0.01


# --- edit flows: only the objects THIS edit added may move (movable=) ---------


def test_movable_new_box_moves_off_existing_one_alone():
    old, new = box("old", 100, 100), box("new", 180, 110)
    repair_layout([old, new], [], movable={"new"})
    assert (old["x"], old["y"]) == (100, 100)  # the user's shape never moves
    gx, gy = gap_between(old, new)
    assert max(gx, gy) >= GAP - 0.01


def test_movable_never_touches_two_existing_boxes():
    a, b, n = box("a", 100, 100), box("b", 180, 110), box("n", 900, 900)
    fixes = repair_layout([a, b, n], [], movable={"n"})
    assert (a["x"], b["x"]) == (100, 180) and not fixes  # overlap may be intent


def test_movable_two_new_boxes_split_like_generation():
    a, b = box("a", 100, 100), box("b", 180, 110)
    repair_layout([a, b], [], movable={"a", "b"})
    gx, gy = gap_between(a, b)
    assert max(gx, gy) >= GAP - 0.01
    assert (a["x"], a["y"]) != (100, 100) and (b["x"], b["y"]) != (180, 110)  # both shared the push


def test_edit_diagram_repairs_only_what_it_added(monkeypatch):
    import json as _json

    from app.services.ai import AIService

    board = {"nodes": [box("a", 100, 100), box("b", 180, 110)], "edges": []}  # user overlap
    ops = [{"op": "add", "node": box("c", 104, 104, text="Cache")}]
    monkeypatch.setattr(AIService, "_chat", lambda self, *a, **k: _json.dumps({"message": "ok", "ops": ops}))
    out = AIService().edit_diagram(copy.deepcopy(board), "add a cache", [])
    by = {n["id"]: n for n in out["nodes"]}
    assert (by["a"]["x"], by["b"]["x"]) == (100, 180)  # untouched
    for other in ("a", "b"):
        gx, gy = gap_between(by["c"], by[other])
        assert max(gx, gy) > 0  # the new box no longer overlaps either (a small
        # unlabeled gap is legal — GAP is the push for an OVERLAP, not a floor)
