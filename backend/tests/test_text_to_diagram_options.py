"""POST /api/ai/text-to-diagram and the image job route: reference image,
colour rules and the history thumbnail. The AI itself is a fake."""
from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.services.ai import AIService

IMG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="
KEY = {"X-AI-Provider": "openai", "X-AI-Key": "test-key", "X-Client-Id": "client-uuid-1"}
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 64


@pytest.fixture()
def app(tmp_path):
    return create_app(Settings(storage_dir=tmp_path, database_url=None))


@pytest.fixture()
def calls(monkeypatch) -> list[dict]:
    seen: list[dict] = []

    def fake(self, text, fmt, settings=None, image=None, palette="board"):  # noqa: ANN001
        seen.append({"text": text, "image": image, "palette": palette})
        return {"nodes": [], "edges": []}

    monkeypatch.setattr(AIService, "text_to_diagram", fake)
    return seen


def test_defaults_and_options_reach_the_service(app, calls):
    c = TestClient(app)
    assert c.post("/api/ai/text-to-diagram", json={"text": "a"}, headers=KEY).status_code == 200
    r = c.post("/api/ai/text-to-diagram", json={"text": "b", "image": IMG, "palette": "free"}, headers=KEY)
    assert r.status_code == 200
    assert calls == [
        {"text": "a", "image": None, "palette": "board"},
        {"text": "b", "image": IMG, "palette": "free"},
    ]


@pytest.mark.parametrize("image,status", [
    ("data:image/svg+xml;base64,PHN2Zz4=", 400),
    ("https://example.com/a.png", 400),
    ("data:image/png;base64," + "A" * 2_200_000, 413),
])
def test_bad_reference_image_never_reaches_the_model(app, calls, image, status):
    r = TestClient(app).post("/api/ai/text-to-diagram", json={"text": "x", "image": image}, headers=KEY)
    assert r.status_code == status and calls == []


def test_generated_board_is_normalized_and_repaired(monkeypatch):
    def box(nid, x):
        return {"id": nid, "kind": "cylinder", "x": x, "y": 100, "w": 160, "h": 64, "text": nid}

    reply = {"nodes": [box("a", 100), box("b", 180)], "edges": [{"id": "e", "source": "a", "target": "b"}]}
    prompts: list = []

    def fake_chat(self, messages, max_tokens, **_kw):
        prompts.append(messages)
        return json.dumps(reply)

    monkeypatch.setattr(AIService, "_chat", fake_chat)
    out = AIService().text_to_diagram("two databases", "text", image=IMG)
    a, b = out["nodes"]
    assert a["kind"] == "cylinder" and len(out["edges"]) == 1
    assert b["x"] >= a["x"] + a["w"] or b["y"] >= a["y"] + a["h"] or a["y"] >= b["y"] + b["h"] or a["x"] >= b["x"] + b["w"]
    assert IMG in json.dumps(prompts[0])  # the reference picture is sent along


@pytest.mark.parametrize("thumb,kept", [
    (IMG, True), ("https://example.com/p.png", False), ("data:image/svg+xml;base64,AAAA", False),
    ("data:image/png;base64," + "A" * 130_000, False),
])
def test_job_thumbnail_is_a_small_raster_or_nothing(app, monkeypatch, thumb, kept):
    seen: dict = {}

    def fake_submit(**kw):
        seen.update(kw)
        return {"id": "j1", "thumb": kw["thumb"]}

    monkeypatch.setattr(app.state.ai_jobs, "submit", fake_submit)
    r = TestClient(app).post("/api/ai/jobs/image-to-svg", headers=KEY, data={"thumb": thumb, "palette": "free"},
                             files={"file": ("s.png", PNG, "image/png")})
    assert r.status_code == 202, r.text
    assert (seen["thumb"] == thumb) is kept and (kept or seen["thumb"] == "")
    assert seen["palette"] == "free"


def test_a_job_that_cannot_be_queued_is_a_503(app, monkeypatch):
    def boom(**_kw):
        raise RuntimeError("store down")

    monkeypatch.setattr(app.state.ai_jobs, "submit", boom)
    r = TestClient(app).post("/api/ai/jobs/image-to-svg", headers=KEY, files={"file": ("s.png", PNG, "image/png")})
    assert r.status_code == 503 and "store down" not in r.text
