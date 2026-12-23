"""Per-address limits count the address the edge saw, not one the caller wrote;
live rooms only accept our own pages."""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.config import Settings
from app.main import create_app
from app.services.ai import AIService
from app.services.pool import FreePool, PoolLimited


@pytest.fixture()
def make(tmp_path, monkeypatch):
    monkeypatch.setattr(AIService, "pool_available", staticmethod(lambda: False))
    monkeypatch.setattr(AIService, "text_to_diagram", lambda *a, **k: {"nodes": [], "edges": []})

    def _make(trust=False):
        app = create_app(Settings(storage_dir=tmp_path, database_url=None, trust_x_real_ip=trust))
        app.state.free_pool._key, app.state.free_pool.rpm_per_ip = "k", 3
        app.state.free_pool._turnstile_secret = ""
        return TestClient(app)

    return _make


def _ask(c, **headers):
    return c.post("/api/ai/text-to-diagram", json={"text": "a"},
                  headers={k.replace("_", "-"): v for k, v in headers.items()}).status_code


@pytest.mark.parametrize("trust", [True, False])
def test_forwarded_for_never_buys_a_fresh_limit(make, trust):
    c = make(trust)
    assert [_ask(c, X_Forwarded_For=f"203.0.113.{i}") for i in range(4)] == [200] * 3 + [429]


def test_real_ip_is_used_only_where_the_edge_sets_it(make):
    c = make(True)
    assert [_ask(c, X_Real_IP=f"203.0.113.{i}") for i in range(6)] == [200] * 6
    c = make(False)
    assert [_ask(c, X_Real_IP=f"203.0.113.{i}") for i in range(4)][-1] == 429
    c = make(True)
    assert [_ask(c, X_Real_IP=f"nonsense-{i}") for i in range(4)][-1] == 429


def test_one_ipv6_subscriber_is_one_visitor():
    pool = FreePool()
    pool._turnstile_secret, pool.rpm_per_ip = "", 1
    pool.check("2001:db8:1:2::1", None)
    with pytest.raises(PoolLimited):
        pool.check("2001:db8:1:2:ffff::9", None)
    pool.check("2001:db8:1:3::1", None)


def test_baseline_headers(make):
    c = make()
    r = c.get("/api/health")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["referrer-policy"] == "strict-origin-when-cross-origin"
    assert "strict-transport-security" not in r.headers
    assert "strict-transport-security" in c.get("/api/health", headers={"X-Forwarded-Proto": "https"}).headers


@pytest.mark.parametrize("headers, ok", [
    ({}, True),  # agents and scripts send no Origin
    ({"origin": "https://draw.example"}, True),
    ({"origin": "http://127.0.0.1:8000"}, True),  # default NODDLE_ALLOWED_ORIGINS
    ({"origin": "https://evil.example"}, False),
    ({"origin": "https://draw.example.evil.example"}, False),
    ({"origin": "null"}, False),
    ({"origin": "http://localhost:5173"}, False),  # loopback page, public host
    ({"origin": "http://localhost:5173", "host": "127.0.0.1:8000"}, True),  # Vite proxy
    ({"origin": "https://pub.example", "host": "app:8000", "x-forwarded-host": "pub.example"}, True),
])
def test_only_our_own_pages_join_a_room(make, headers, ok):
    c = make()
    doc = c.post("/api/documents/new", json={"name": "b"}).json()["id"]
    headers = {"host": "draw.example", **headers}

    def join():
        with c.websocket_connect(f"/ws/documents/{doc}", headers=headers) as ws:
            ws.send_json({"t": "hello", "name": "A", "color": "#112233"})
            return ws.receive_json()["t"]

    if ok:
        assert join() == "init"
    else:
        with pytest.raises(WebSocketDisconnect) as e:
            join()
        assert e.value.code == 4403


def test_the_image_does_not_let_uvicorn_rewrite_the_address():
    cmd = next(line for line in (Path(__file__).parents[2] / "Dockerfile").read_text().splitlines()
               if line.startswith("CMD"))
    assert "--no-proxy-headers" in cmd and "--forwarded-allow-ips" not in cmd
