"""Request-body caps, enforced while the body arrives (pure ASGI).

A handler that reads an upload into memory cannot protect itself: by the time it
can look at the size, the bytes are already here. Declared lengths over the cap
are refused before reading; chunked bodies are cut off at the cap.
"""
from __future__ import annotations

import json

MB = 1024 * 1024

# First matching prefix wins. A board save carries the SVG, the diagram (1 MB
# cap) and the base diagram; the handlers keep their own 8 MB rule for files.
LIMITS: tuple[tuple[str, int], ...] = (
    ("/api/documents/import", 9 * MB),
    ("/api/documents", 16 * MB),
    ("/api/ai/", 10 * MB),
)
DEFAULT_LIMIT = 2 * MB


def limit_for(path: str) -> int:
    return next((n for prefix, n in LIMITS if path.startswith(prefix)), DEFAULT_LIMIT)


class _TooLarge(Exception):
    pass


class BodyLimitMiddleware:
    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        limit = limit_for(scope["path"])
        for name, value in scope["headers"]:
            if name == b"content-length" and value.isdigit() and int(value) > limit:
                await self._refuse(send, limit)
                return
        seen, over, started = 0, False, False

        async def counted():
            nonlocal seen, over
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body") or b"")
                if seen > limit:
                    over = True
                    raise _TooLarge()
            return message

        async def guarded(message):
            nonlocal started
            if over and not started:
                return  # whatever the app made of the cut-off read, we answer 413
            started = True
            await send(message)

        try:
            await self.app(scope, counted, guarded)
        except Exception:
            if not over or started:
                raise
        if over and not started:
            await self._refuse(send, limit)

    @staticmethod
    async def _refuse(send, limit: int) -> None:
        size = f"{limit // MB} MB"
        body = json.dumps({"detail": f"That is too large (the limit here is {size})."}).encode()
        await send({"type": "http.response.start", "status": 413, "headers": [
            (b"content-type", b"application/json"),
            (b"content-length", str(len(body)).encode()),
            (b"connection", b"close"),
        ]})
        await send({"type": "http.response.body", "body": body})
