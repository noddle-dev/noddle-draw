"""The file adapter must not lose rows when requests write at the same time."""
from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

from app.domain.models import Document, DocumentMeta
from app.infrastructure.file_repository import FileDocumentRepository


def test_concurrent_saves_keep_every_board(tmp_path, monkeypatch):
    repo = FileDocumentRepository(tmp_path)
    load = repo._load_index

    def slow_load():
        idx = load()
        time.sleep(0.005)  # widen the read → write window
        return idx

    monkeypatch.setattr(repo, "_load_index", slow_load)
    ids = [f"{i:012x}" for i in range(12)]

    def write(i):
        repo.save(Document(meta=DocumentMeta(id=i, name=i, created_at=1.0, updated_at=1.0), svg="<svg/>"))

    with ThreadPoolExecutor(6) as pool:
        list(pool.map(write, ids))
    assert {m.id for m in repo.list()} == set(ids)
