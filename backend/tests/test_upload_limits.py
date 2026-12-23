"""Uploads and compressed imports use a bounded amount of memory."""
from __future__ import annotations

import base64
import time
import tracemalloc
import urllib.parse
import zlib

import pytest
from fastapi.testclient import TestClient

from app.api.body_limit import MB, limit_for
from app.config import Settings
from app.main import create_app
from app.services.drawio import InvalidDrawio, drawio_to_diagram

MODEL = ("<mxGraphModel><root><mxCell id='0'/><mxCell id='1' parent='0'/>"
         "<mxCell id='a' value='Hi' vertex='1' parent='1' style=''>"
         "<mxGeometry x='0' y='0' width='80' height='40' as='geometry'/></mxCell></root></mxGraphModel>")


def _pack(data: bytes) -> str:
    c = zlib.compressobj(9, zlib.DEFLATED, -15)
    return base64.b64encode(c.compress(data) + c.flush()).decode()


def _file(*pages: str) -> str:
    return "<mxfile>" + "".join(f"<diagram>{p}</diagram>" for p in pages) + "</mxfile>"


@pytest.fixture()
def client(tmp_path):
    return TestClient(create_app(Settings(storage_dir=tmp_path, database_url=None)))


def test_a_normal_compressed_file_still_imports(client):
    good = _file(*[_pack(urllib.parse.quote(MODEL).encode())] * 3)
    r = client.post("/api/documents/import", files={"file": ("a.drawio", good)})
    assert r.status_code == 200, r.text
    assert len(client.get(f"/api/documents/{r.json()['id']}").json()["diagram"]["pages"]) == 3


@pytest.mark.parametrize("pages", [1, 40])
def test_inflating_stops_at_the_budget(pages):
    """One huge page, or many that only add up."""
    size = 200_000_000 if pages == 1 else 1_000_000
    good = urllib.parse.quote(MODEL).encode()
    page = _pack(b" " * size if pages == 1 else good + b" " * size)
    xml = _file(*[page] * pages)
    tracemalloc.start()
    t0 = time.monotonic()
    with pytest.raises(InvalidDrawio):
        drawio_to_diagram(xml)
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert peak < 80_000_000 and time.monotonic() - t0 < 10


def test_document_types_and_truncated_pages_are_refused():
    with pytest.raises(InvalidDrawio):
        drawio_to_diagram("<!DOCTYPE m [<!ENTITY a 'b'>]>" + MODEL)
    with pytest.raises(InvalidDrawio):
        drawio_to_diagram(_file(_pack(b"x" * 5000)[:12]))


def test_declared_oversize_is_refused_before_the_handler(client):
    big = b"x" * (9 * MB + 1)
    r = client.post("/api/documents/import", files={"file": ("a.drawio", big)})
    assert r.status_code == 413 and "large" in r.json()["detail"]
    assert client.post("/api/documents", files={"file": ("a.svg", b"x" * (16 * MB + 1))}).status_code == 413
    big_json = {"content": b"x" * (2 * MB + 1), "headers": {"content-type": "application/json"}}
    assert client.post("/api/unknown", **big_json).status_code == 413


@pytest.mark.parametrize("path, typ", [
    ("/api/documents/import", "multipart/form-data; boundary=b"),
    ("/api/ai/text-to-diagram", "application/json"),
])
def test_a_body_of_undeclared_length_is_cut_off(client, path, typ):
    sent = 0

    def chunks():
        nonlocal sent
        yield b'--b\r\nContent-Disposition: form-data; name="file"; filename="a"\r\n\r\n'
        for _ in range(12):
            sent += MB
            yield b"x" * MB

    r = client.post(path, content=chunks(), headers={"content-type": typ})
    assert r.status_code == 413, r.text


def test_every_limit_leaves_room_for_what_the_editor_sends():
    assert limit_for("/api/documents/0123456789ab") == 16 * MB
    assert limit_for("/api/ai/jobs/image-to-svg") > 8 * MB  # the image rule itself
