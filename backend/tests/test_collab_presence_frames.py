"""Live-room hardening + presence-only frames (follow / view / react / ink).

Covers: view-only visitors may react but never ink, invalid/NaN frames are
dropped (Python's json accepts NaN; browsers' JSON.parse would choke on the
relay), per-connection rate limits, the link-policy re-check on an open socket,
and the join race that split a room in two.
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.api import collab
from app.config import Settings
from app.main import create_app

BASE = "http://testserver"


def node(nid, **extra):
    return dict(id=nid, kind="rect", x=0, y=0, w=120, h=60, text="A", **extra)


def receive(ws, kind, limit=20):
    for _ in range(limit):
        msg = ws.receive_json()
        if msg["t"] == kind:
            return msg
    pytest.fail("Expected websocket frame " + kind)


@pytest.fixture()
def env(tmp_path):
    app = create_app(Settings(storage_dir=tmp_path, database_url=None))
    with TestClient(app, base_url=BASE) as ann:
        diagram = {"pages": [{"id": "p1", "name": "P", "nodes": [node("a")], "edges": []}]}
        doc = ann.post("/api/documents/new", json={"name": "Room", "diagram": diagram}).json()["id"]
        yield {"app": app, "ann": ann, "gus": TestClient(app, base_url=BASE), "doc": doc}


def set_policy(app, doc, policy):
    """No route changes the link policy in this edition; legacy rows carry it."""
    service = app.state.document_service
    stored = service.get(doc)
    stored.meta.link_policy = policy
    service._repo.save(stored)


def join(client, doc, **hello):
    ws = client.websocket_connect(f"/ws/documents/{doc}")
    sock = ws.__enter__()
    sock.send_json({"t": "hello", "pageId": "p1", **hello})
    init = receive(sock, "init")
    return ws, sock, init


def barrier(sender, receiver):
    """A valid cursor frame: once it arrives, everything sent before it was
    processed — so a frame that was dropped can be asserted as never seen."""
    sender.send_json({"t": "cursor", "x": 1, "y": 2, "pageId": "p1"})
    while True:
        msg = receiver.receive_json()
        if msg["t"] == "cursor":
            return
        assert msg["t"] in ("presence",), f"unexpected frame leaked: {msg}"


def test_view_only_visitor_can_react_but_not_ink(env):
    set_policy(env["app"], env["doc"], "view")
    a_ctx, ann, a_init = join(env["ann"], env["doc"])
    g_ctx, gus, g_init = join(env["gus"], env["doc"], name="Gus", color="#16a34a")
    try:
        assert a_init["may_edit"] is False and g_init["may_edit"] is False
        receive(ann, "presence")
        gus.send_json({"t": "react", "kind": "heart", "x": 10, "y": 20, "pageId": "p1"})
        r = receive(ann, "react")
        assert (r["kind"], r["x"], r["y"], r["name"], r["color"]) == ("heart", 10, 20, "Gus", "#16a34a")
        assert r["id"] == g_init["you"]
        # off-list kind, non-numeric coords, view-only ink — all dropped
        gus.send_json({"t": "react", "kind": "<script>", "x": 1, "y": 1})
        gus.send_json({"t": "react", "kind": "star", "x": "1", "y": 1})
        gus.send_text('{"t": "react", "kind": "star", "x": NaN, "y": 1}')
        gus.send_json({"t": "ink", "pageId": "p1", "nodeIds": ["a"], "edgeIds": []})
        barrier(gus, ann)
    finally:
        g_ctx.__exit__(None, None, None)
        a_ctx.__exit__(None, None, None)


def test_editor_ink_is_relayed_with_checked_ids(env):
    a_ctx, ann, a_init = join(env["ann"], env["doc"])
    g_ctx, gus, _ = join(env["gus"], env["doc"], name="Gus")
    try:
        ann.send_json({"t": "ink", "pageId": "p1", "nodeIds": ["a", 7, "x" * 500], "edgeIds": []})
        ink = receive(gus, "ink")
        assert ink["nodeIds"] == ["a"] and ink["id"] == a_init["you"]
    finally:
        g_ctx.__exit__(None, None, None)
        a_ctx.__exit__(None, None, None)


def test_follow_and_view_frames_relay_with_validation(env):
    o_ctx, ann, o_init = join(env["ann"], env["doc"])
    g_ctx, gus, g_init = join(env["gus"], env["doc"], name="Gus")
    try:
        receive(ann, "presence")
        gus.send_json({"t": "follow", "target": o_init["you"]})
        f = receive(ann, "follow")
        assert f == {"t": "follow", "id": g_init["you"], "target": o_init["you"]}
        # following yourself / a ghost / a bool target is refused
        gus.send_json({"t": "follow", "target": g_init["you"]})
        gus.send_json({"t": "follow", "target": 99999})
        gus.send_json({"t": "follow", "target": True})
        # degenerate or non-finite viewports are refused
        ann.send_json({"t": "view", "pageId": "p1", "x": 0, "y": 0, "w": 0, "h": 10})
        ann.send_text('{"t": "view", "pageId": "p1", "x": Infinity, "y": 0, "w": 5, "h": 10}')
        barrier(gus, ann)
        ann.send_json({"t": "view", "pageId": "p1", "x": -5, "y": 3.5, "w": 800, "h": 500})
        v = receive(gus, "view")
        assert (v["id"], v["x"], v["y"], v["w"], v["h"], v["pageId"]) == (o_init["you"], -5, 3.5, 800, 500, "p1")
        gus.send_json({"t": "follow", "target": None})
        assert receive(ann, "follow")["target"] is None
    finally:
        g_ctx.__exit__(None, None, None)
        o_ctx.__exit__(None, None, None)


def test_cursor_rejects_nan_and_caps_page_id(env):
    o_ctx, ann, _ = join(env["ann"], env["doc"])
    g_ctx, gus, _ = join(env["gus"], env["doc"], name="Gus")
    try:
        receive(ann, "presence")
        gus.send_text('{"t": "cursor", "x": NaN, "y": 1}')
        gus.send_json({"t": "cursor", "x": True, "y": 1})
        gus.send_json({"t": "cursor", "x": 3, "y": 4, "pageId": "p" * 5000})
        c = receive(ann, "cursor")
        assert (c["x"], c["y"], c["pageId"]) == (3, 4, None)
    finally:
        g_ctx.__exit__(None, None, None)
        o_ctx.__exit__(None, None, None)


def test_gus_color_must_be_hex(env):
    o_ctx, ann, _ = join(env["ann"], env["doc"])
    g_ctx, gus, _ = join(env["gus"], env["doc"], name="Gus", color="red;x:url(a)")
    try:
        users: list = []
        while not any(u["name"] == "Gus" for u in users):
            users = receive(ann, "presence")["users"]
        assert {u["color"] for u in users if u["name"] == "Gus"} == {"#2563eb"}
    finally:
        g_ctx.__exit__(None, None, None)
        o_ctx.__exit__(None, None, None)


def test_token_bucket_limits_then_refills():
    b = collab._Buckets({"react": (3, 1)})
    assert [b.allow("react", now=0.0) for _ in range(5)] == [True, True, True, False, False]
    assert b.allow("react", now=1.05) is True
    assert b.allow("react", now=1.06) is False


def test_reaction_flood_is_rate_limited(env):
    o_ctx, ann, _ = join(env["ann"], env["doc"])
    g_ctx, gus, _ = join(env["gus"], env["doc"], name="Gus")
    try:
        receive(ann, "presence")
        for _ in range(30):
            gus.send_json({"t": "react", "kind": "star", "x": 1, "y": 1})
        gus.send_json({"t": "cursor", "x": 1, "y": 2})
        seen = 0
        while True:
            msg = ann.receive_json()
            if msg["t"] == "cursor":
                break
            seen += msg["t"] == "react"
        burst = collab.RATE_LIMITS["react"][0]
        assert 1 <= seen <= burst + 1  # +1: refill during the loop
    finally:
        g_ctx.__exit__(None, None, None)
        o_ctx.__exit__(None, None, None)


def test_revoked_viewer_is_disconnected_on_acl_recheck(env, monkeypatch):
    app, doc = env["app"], env["doc"]
    g_ctx, gus, _ = join(env["gus"], doc, name="Gus")
    try:
        monkeypatch.setattr(collab, "ACL_TTL", 0.0)
        set_policy(app, doc, "private")
        gus.send_json({"t": "cursor", "x": 1, "y": 1})
        with pytest.raises(WebSocketDisconnect) as err:
            for _ in range(10):
                gus.receive_json()
        assert err.value.code == 4403
    finally:
        try:
            g_ctx.__exit__(None, None, None)
        except Exception:
            pass


def test_socket_is_in_room_before_begin_live_awaits(env, monkeypatch):
    """A peer leaving while a joiner waits on begin_live used to drop the
    room (no sockets yet) and split the board into two isolated rooms."""
    svc = env["app"].state.document_service
    seen: list[int] = []
    original = svc.begin_live

    def spy(doc_id):
        room = collab.manager.peek(doc_id)
        seen.append(len(room.sockets) if room else 0)
        return original(doc_id)

    monkeypatch.setattr(svc, "begin_live", spy)
    o_ctx, ann, _ = join(env["ann"], env["doc"])
    o_ctx.__exit__(None, None, None)
    assert seen == [1]


def test_removal_ids_are_never_capped_and_unknown_frames_share_a_bucket():
    ids = [f"n{i}" for i in range(1000)]
    assert collab._ids(ids) == ids
    assert len(collab._ids(ids, collab._MAX_INK_IDS)) == collab._MAX_INK_IDS
    b = collab._Buckets()
    for i in range(500):
        b.allow(f"made-up-{i}", now=1.0)
    assert len(b._state) == 1


def test_revoked_viewer_that_stays_silent_is_disconnected(env, monkeypatch):
    monkeypatch.setattr(collab, "ACL_TTL", 0.05)
    ctx, gus, _ = join(env["gus"], env["doc"], name="Gus")
    set_policy(env["app"], env["doc"], "private")
    with pytest.raises(WebSocketDisconnect) as exc:
        for _ in range(20):
            gus.receive_json()
    assert exc.value.code == 4403
