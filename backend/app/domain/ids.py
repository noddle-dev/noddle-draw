"""Document id minting + validation.

Ids are minted as ``uuid4().hex[:12]`` and every id-bearing route validates the
shape ``^[0-9a-f]{12}$`` before it ever touches the filesystem, so a caller can
never smuggle path separators / traversal (or an IDOR-shaped id) into storage.
"""
from __future__ import annotations

import re
import uuid

ID_RE = re.compile(r"^[0-9a-f]{12}$")


def new_id() -> str:
    """Mint a fresh document id."""
    return uuid.uuid4().hex[:12]


def is_valid_id(doc_id: str) -> bool:
    """True iff ``doc_id`` matches the minted id shape exactly."""
    return ID_RE.fullmatch(doc_id) is not None


_HEX_COLOR = re.compile(r"#[0-9a-fA-F]{3,8}")


def clean_color(v: object, fallback: str) -> str:
    """A hex colour or the fallback: these land in other people's inline styles,
    where anything richer than a colour could load a remote URL."""
    return v if isinstance(v, str) and _HEX_COLOR.fullmatch(v) else fallback
