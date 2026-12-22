"""draw.io import (services/drawio.py) — robustness + fidelity guards."""
from __future__ import annotations

import json

import pytest

from app.services.drawio import InvalidDrawio, drawio_to_diagram


def _model(cells: str) -> str:
    return (
        "<mxGraphModel><root><mxCell id='0'/><mxCell id='1' parent='0'/>"
        f"{cells}</root></mxGraphModel>"
    )


def test_garbage_geometry_is_a_clean_import_not_a_500():
    xml = _model(
        "<mxCell id='a' vertex='1' parent='1' style='rounded=1;strokeWidth=thick'>"
        "<mxGeometry x='abc' y='NaN' width='inf' height='' as='geometry'/></mxCell>"
    )
    page = drawio_to_diagram(xml)["pages"][0]
    n = page["nodes"][0]
    assert (n["x"], n["y"], n["w"], n["h"], n["strokeWidth"]) == (0.0, 0.0, 120.0, 60.0, 2.0)
    json.dumps(page, allow_nan=False)  # strict JSON — the client must parse it


def test_nested_containers_keep_document_order():
    xml = _model(
        "<mxCell id='outer' vertex='1' parent='1' style='swimlane'>"
        "<mxGeometry x='0' y='0' width='400' height='300' as='geometry'/></mxCell>"
        "<mxCell id='inner' vertex='1' parent='outer' style='swimlane'>"
        "<mxGeometry x='20' y='40' width='200' height='120' as='geometry'/></mxCell>"
        "<mxCell id='box' vertex='1' parent='inner' style=''>"
        "<mxGeometry x='10' y='30' width='80' height='40' as='geometry'/></mxCell>"
    )
    nodes = drawio_to_diagram(xml)["pages"][0]["nodes"]
    assert [n["id"] for n in nodes] == ["outer", "inner", "box"]
    assert (nodes[2]["x"], nodes[2]["y"]) == (30.0, 70.0)


def test_edge_points_inside_a_group_are_made_absolute():
    xml = _model(
        "<mxCell id='g' vertex='1' parent='1' style='group'>"
        "<mxGeometry x='100' y='200' width='300' height='200' as='geometry'/></mxCell>"
        "<mxCell id='a' vertex='1' parent='g' style=''>"
        "<mxGeometry x='0' y='0' width='80' height='40' as='geometry'/></mxCell>"
        "<mxCell id='e' edge='1' parent='g' source='a' style=''>"
        "<mxGeometry relative='1' as='geometry'>"
        "<mxPoint x='150' y='20' as='targetPoint'/>"
        "<Array as='points'><mxPoint x='120' y='20'/></Array>"
        "</mxGeometry></mxCell>"
    )
    edge = drawio_to_diagram(xml)["pages"][0]["edges"][0]
    assert edge["waypoints"] == [{"x": 220.0, "y": 220.0}]
    assert edge["target"] == {"kind": "free", "point": {"x": 250.0, "y": 220.0}}


def test_none_colors_and_text_cells_stay_transparent():
    xml = _model(
        "<mxCell id='t' value='Hello' vertex='1' parent='1' "
        "style='text;html=1;strokeColor=none;fillColor=none;'>"
        "<mxGeometry x='0' y='0' width='80' height='20' as='geometry'/></mxCell>"
        "<mxCell id='hidden' vertex='1' parent='1' visible='0' style=''>"
        "<mxGeometry x='0' y='0' width='80' height='20' as='geometry'/></mxCell>"
    )
    nodes = drawio_to_diagram(xml)["pages"][0]["nodes"]
    assert len(nodes) == 1
    assert nodes[0]["kind"] == "rect"
    assert nodes[0]["fill"] == "transparent" and nodes[0]["stroke"] == "transparent"
    assert nodes[0]["text"] == "Hello"


def test_not_drawio_fails_closed():
    with pytest.raises(InvalidDrawio):
        drawio_to_diagram("<html/>")
