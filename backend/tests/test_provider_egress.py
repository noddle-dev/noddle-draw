"""A custom AI provider's base URL is user input: only https to public addresses,
over a pinned address, without redirects, and nothing it answers is quoted."""
from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.security import egress
from app.security.egress import EgressRefused, ProviderTransport, check_provider_url
from app.services.ai import AIBadOutput, AIRetryable, AIService, AIUnavailable, ProviderSettings

SECRET = "internal-secret-value"
OK = json.dumps({"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]}).encode()


class Upstream:
    """A local HTTP server that records what reaches it."""

    def __init__(self):
        self.hits: list[str] = []
        self.status, self.headers, self.body, self.chunks = 200, {}, OK, None
        outer = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                outer.hits.append(self.path)
                self.rfile.read(int(self.headers.get("content-length") or 0))
                self.send_response(outer.status)
                for k, v in outer.headers.items():
                    self.send_header(k, v)
                self.end_headers()
                try:
                    for c in outer.chunks or [(0, outer.body)]:
                        time.sleep(c[0])
                        self.wfile.write(c[1])
                        self.wfile.flush()
                except OSError:
                    pass

            do_GET = do_POST

            def log_message(self, *a):
                pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()


@pytest.fixture()
def upstream():
    u = Upstream()
    yield u
    u.srv.shutdown()


@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.delenv("AI_ALLOW_PRIVATE_BASE_URL", raising=False)
    return TestClient(create_app(Settings(storage_dir=tmp_path, database_url=None)))


def _headers(base):
    return {"X-AI-Provider": "custom", "X-AI-Key": "k", "X-AI-Model": "m", "X-AI-Base": base}


@pytest.mark.parametrize("base", [
    "http://127.0.0.1:{port}/v1", "http://localhost:{port}/v1", "https://127.0.0.1:{port}/v1",
    "http://127.0.0.1:{port}/admin#", "http://127.0.0.1:{port}/admin?x=",
    "http://api.example.com/v1", "https://10.0.0.8/v1", "https://169.254.169.254/latest",
    "https://[::1]/v1", "https://[::ffff:127.0.0.1]/v1", "https://u:p@api.example.com/v1",
    "https://api.example.com/v1#", "https://api.example.com/?a=", "file:///etc/passwd", "gopher://x/",
])
def test_a_refused_base_url_is_a_400_on_every_ai_route(client, upstream, base):
    h = _headers(base.format(port=upstream.port))
    png = {"file": ("a.png", b"\x89PNG", "image/png")}
    for r in (
        client.post("/api/ai/test-key", headers=h),
        client.post("/api/ai/text-to-diagram", headers=h, json={"text": "a -> b", "format": "text"}),
        client.post("/api/ai/edit-diagram", headers=h,
                    json={"instruction": "x", "diagram": {"nodes": [], "edges": []}}),
        client.post("/api/ai/image-to-svg", headers=h, files=png),
        client.post("/api/ai/jobs/image-to-svg", headers={**h, "X-Client-Id": "c"}, files=png),
    ):
        assert r.status_code == 400 and r.json()["detail"] == egress.PROVIDER_URL_REFUSED, r.text
    assert upstream.hits == []


def test_what_a_custom_provider_answers_is_not_in_the_422(client, upstream, monkeypatch):
    monkeypatch.setenv("AI_ALLOW_PRIVATE_BASE_URL", "1")
    upstream.body = json.dumps({"choices": [{"message": {"content": SECRET}}]}).encode()
    r = client.post("/api/ai/text-to-diagram", json={"text": "a", "format": "text"},
                    headers=_headers(f"http://127.0.0.1:{upstream.port}/v1"))
    assert r.status_code == 422 and SECRET not in r.text


@pytest.mark.parametrize("answers", [["10.1.2.3"], ["93.184.216.34", "127.0.0.1"], ["fd00::1"], []])
def test_a_name_that_resolves_to_a_private_address_is_refused(answers):
    t = ProviderTransport(lambda h, p: answers)
    with pytest.raises(EgressRefused) as e:
        t.post("https://rebind.example.com/v1", {}, b"{}", idle_timeout_s=1)
    assert str(e.value) == egress.PROVIDER_URL_REFUSED  # same words for every reason


def _local(**kw):
    return ProviderTransport(lambda h, p: ["127.0.0.1"], allow_private=True, **kw)


def _ask(transport, port, base="http://model.lan:{port}/v1", key="k"):
    svc = AIService()
    svc.provider_transport = transport
    return svc.test_key(ProviderSettings(provider="custom", api_key=key, model="m",
                                         api_base=base.format(port=port)))


def test_operator_switch_allows_a_local_model_server(upstream, monkeypatch):
    monkeypatch.setenv("AI_ALLOW_PRIVATE_BASE_URL", "1")
    assert _ask(None, upstream.port, "http://127.0.0.1:{port}/v1") == "m"
    assert upstream.hits == ["/v1/chat/completions"]
    for meta in ("http://169.254.169.254/v1", "http://[::ffff:169.254.169.254]/v1"):
        with pytest.raises(AIUnavailable):
            _ask(None, 0, meta)


@pytest.mark.parametrize("status, exc", [
    (400, AIBadOutput), (404, AIBadOutput), (401, AIUnavailable), (429, AIRetryable), (500, AIRetryable),
])
def test_upstream_error_text_is_not_passed_on(upstream, status, exc):
    upstream.status = status
    upstream.body = json.dumps({"error": {"message": SECRET}}).encode()
    with pytest.raises(exc) as e:
        _ask(_local(), upstream.port)
    assert str(status) in str(e.value) and SECRET not in str(e.value)
    assert not getattr(e.value, "raw", "")


@pytest.mark.parametrize("body", [SECRET.encode(), json.dumps({SECRET: SECRET}).encode(),
                                  json.dumps([SECRET]).encode()])
def test_an_unexpected_answer_is_not_quoted(upstream, body):
    upstream.body = body
    with pytest.raises(AIBadOutput) as e:
        _ask(_local(), upstream.port)
    assert SECRET not in str(e.value) and e.value.raw == ""


def test_redirects_are_not_followed(upstream):
    upstream.status, upstream.headers = 302, {"Location": f"http://127.0.0.1:{upstream.port}/next"}
    with pytest.raises(AIBadOutput):
        _ask(_local(), upstream.port)
    assert upstream.hits == ["/v1/chat/completions"]


def test_slow_answers_get_an_idle_timeout_and_a_deadline(upstream):
    upstream.chunks = [(0.3, b" ")] * 5 + [(0.3, OK)]  # 1.8 s in all, never idle for 1 s
    r = _local().post(f"http://m.lan:{upstream.port}/v1", {}, b"{}", idle_timeout_s=1)
    assert json.loads(r.body)["choices"]
    with pytest.raises(TimeoutError):
        _local(deadline_s=0.8).post(f"http://m.lan:{upstream.port}/v1", {}, b"{}", idle_timeout_s=1)
    upstream.chunks = [(2, OK)]
    with pytest.raises(TimeoutError):
        _local().post(f"http://m.lan:{upstream.port}/v1", {}, b"{}", idle_timeout_s=0.5)


def test_the_answer_size_is_capped(upstream):
    upstream.body = b" " * 5000 + OK
    with pytest.raises(AIBadOutput):
        _ask(_local(max_response_bytes=4096), upstream.port)
    assert _ask(_local(), upstream.port) == "m"


def test_a_key_that_is_no_header_value_is_a_clean_error(upstream):
    for key in ("a\r\nX-Evil: 1", "ключ"):
        with pytest.raises(AIUnavailable):
            _ask(_local(), upstream.port, key=key)
    assert upstream.hits == []


def test_public_shapes_are_accepted():
    t = check_provider_url("https://API.Example.com:8443/v1")
    assert (t.scheme, t.host, t.port, t.path) == ("https", "api.example.com", 8443, "/v1")
