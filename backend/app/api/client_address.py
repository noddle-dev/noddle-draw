"""Who is calling, and over which scheme, behind the hosting edge (pure ASGI).

Every per-address limit reads ``request.client.host``. That is the socket peer,
unless the app runs behind an edge that overwrites ``X-Real-IP`` with the address
it saw (Railway does): only then is that header used. ``X-Forwarded-For`` is
never read, because its first entries are whatever the caller sent.

``X-Forwarded-Proto`` only decides the scheme of the caller's own responses
(redirect URLs, HSTS), so it is honoured everywhere. Run
uvicorn with ``--no-proxy-headers``: this replaces it.
"""
from __future__ import annotations

import ipaddress


class ClientAddressMiddleware:
    def __init__(self, app, trust_real_ip: bool = False) -> None:
        self.app = app
        self.trust_real_ip = trust_real_ip

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] in ("http", "websocket"):
            scope = dict(scope)
            proto = _one(scope, b"x-forwarded-proto").split(",")[0].strip()
            if proto in ("http", "https", "ws", "wss"):
                base = "ws" if scope["type"] == "websocket" else "http"
                scope["scheme"] = base + ("s" if proto in ("https", "wss") else "")
            if self.trust_real_ip:
                try:
                    ip = ipaddress.ip_address(_one(scope, b"x-real-ip"))
                    scope["client"] = (str(getattr(ip, "ipv4_mapped", None) or ip), 0)
                except ValueError:
                    pass  # missing or malformed: keep the socket peer
        await self.app(scope, receive, send)


def _one(scope, name: bytes) -> str:
    """The header's value, or "" when it is absent or repeated."""
    values = [v for k, v in scope["headers"] if k == name]
    return values[0].decode("latin-1").strip().lower() if len(values) == 1 else ""
