"""Deterministic layout repair for boards the AI just drew.

Prompting alone does not get geometry right: models keep overlapping boxes and
leaving too little room for arrow labels. This module fixes both after the
model answered, at no extra AI cost, so a fresh board arrives readable. Freshly
generated boards are repaired whole; after a chat edit only the objects that
edit added may move, because shifting a user's shapes would fight the user.

What it fixes, conservatively:
* Two SEMANTIC solid boxes overlapping -> pushed apart to a clear gap. A box
  is semantic when it carries text, has an edge attached, or holds a labeled
  child. Figurative boards (a cat drawn from ellipses and curves) overlap BY
  DESIGN: their parts have no text and no edges, so they never move.
* A labeled edge whose endpoint boxes sit closer than its label needs -> the
  gap is widened to ``diagram_metrics.min_gap_for_label``.
* Containment is respected: a box inside a container is the container's child.
  Pairs that straddle groups separate as whole groups, children move with their
  parent, and a container whose children were displaced grows to keep them in.
"""
from __future__ import annotations

import logging
import math

from ..domain import diagram_metrics

logger = logging.getLogger(__name__)

#: Clear space two separated siblings end up with (a multiple of the grid).
GAP = 24.0
#: Padding a container keeps around its children when it has to grow.
CONTAINER_PAD = 16.0
#: Containment tolerance — a child flush with its container's border counts.
CONTAIN_TOL = 2.0
#: Separation passes before giving up on a pathological board.
MAX_PASSES = 60
#: Largest side of an unlabeled edge-less box still treated as decor
#: (legend swatch / tick / dot) that a semantic box must not sit on.
SWATCH_MAX = 48.0
#: Kinds that are strokes/decoration, never semantic boxes.
_STROKE_KINDS = {"line", "curve", "curveDown"}


def _rect(n: dict) -> tuple[float, float, float, float] | None:
    try:
        return float(n["x"]), float(n["y"]), float(n["w"]), float(n["h"])
    except (KeyError, TypeError, ValueError):
        return None


def _is_hairline(n: dict) -> bool:
    r = _rect(n)
    if not r:
        return False
    _, _, w, h = r
    return (0 < h <= diagram_metrics.HAIRLINE_MAX_H and w >= h * diagram_metrics.HAIRLINE_MIN_ASPECT) or (
        0 < w <= diagram_metrics.HAIRLINE_MAX_H and h >= w * diagram_metrics.HAIRLINE_MIN_ASPECT
    )


def _solid(n: dict) -> bool:
    """Mirrors the gate: transparent frames and text-only labels legitimately
    sit under/over other nodes and are never moved."""
    fill = str(n.get("fill") or "").strip().lower()
    stroke = str(n.get("stroke") or "").strip().lower()
    return fill not in ("transparent", "none", "") and stroke not in ("transparent", "none", "")


def _box_like(n: dict) -> bool:
    """A candidate semantic box — solid, not a hairline/stroke, has a rect.
    Whether it MOVES additionally requires evidence of meaning (its own text,
    an edge attached, or a labeled child inside) — models often compose an
    entity as an empty solid shape with a transparent text node inside it, so
    'has text' alone misses every box on such a board, while 'any solid shape'
    would rearrange figurative art (a cat's overlapping ellipses)."""
    return (
        n.get("kind") not in _STROKE_KINDS
        and _solid(n)
        and not _is_hairline(n)
        and _rect(n) is not None
    )


def _has_text(n: dict) -> bool:
    return bool(str(n.get("text") or "").strip())


def _contains(outer: tuple, inner: tuple) -> bool:
    ox, oy, ow, oh = outer
    ix, iy, iw, ih = inner
    if ow * oh <= iw * ih:
        return False
    t = CONTAIN_TOL
    return ix >= ox - t and iy >= oy - t and ix + iw <= ox + ow + t and iy + ih <= oy + oh + t


def _edge_label_texts(edge: dict) -> list[str]:
    out: list[str] = []
    if isinstance(edge.get("label"), str) and edge["label"].strip():
        out.append(edge["label"])
    for blk in edge.get("labels") or []:
        if isinstance(blk, dict) and isinstance(blk.get("text"), str) and blk["text"].strip():
            out.append(blk["text"])
    return out


def _snap(v: float) -> float:
    return round(v / diagram_metrics.GRID) * diagram_metrics.GRID


def repair_layout(
    nodes: list[dict],
    edges: list[dict],
    movable: set[str] | None = None,
) -> list[str]:
    """Separate overlapping/label-starved sibling boxes IN PLACE.

    ``movable`` (edit flows): ids of the objects THIS call added — only they
    may move. A conflict between a new and an existing box moves the new one
    alone; two existing boxes are never touched (overlap there may be the
    user's intent); containers grow only for an escaped NEW child; only new
    edges get their label chips slid. ``None`` = generation flows, where every
    object is new and anything may move.

    Returns human-readable findings (empty ⇒ the board was already clean).
    Never raises — a repair failure must not fail the generation.
    """
    try:
        return _repair(nodes, edges, movable)
    except Exception as e:  # noqa: BLE001 — best-effort post-pass only
        logger.warning("layout repair skipped after error: %s", e)
        return []


def _repair(nodes: list[dict], edges: list[dict], movable: set[str] | None = None) -> list[str]:
    by_id = {n.get("id"): n for n in nodes if isinstance(n, dict) and n.get("id")}

    # Parent = the SMALLEST node strictly containing this one (containers are
    # usually transparent frames, so containment runs over all nodes, movable
    # or not). Children separate only against siblings and travel with their
    # parent, which keeps groups intact.
    def parent_of(nid: str) -> str | None:
        r = _rect(by_id[nid])
        if not r:
            return None
        best: tuple[float, str] | None = None
        for oid, o in by_id.items():
            if oid == nid:
                continue
            orect = _rect(o)
            if orect and _contains(orect, r):
                area = orect[2] * orect[3]
                if best is None or area < best[0]:
                    best = (area, oid)
        return best[1] if best else None

    parent = {nid: parent_of(nid) for nid in by_id}

    def descendants(nid: str) -> list[str]:
        out = [k for k, p in parent.items() if p == nid]
        for k in list(out):
            out.extend(descendants(k))
        return out

    def shift(nid: str, dx: float, dy: float) -> None:
        for k in [nid, *descendants(nid)]:
            n = by_id[k]
            n["x"] = float(n["x"]) + dx
            n["y"] = float(n["y"]) + dy

    # A labeled edge between two boxes binds them to a wider minimum gap —
    # the chip needs room (the gate's persistent finding: 40-48px "legal"
    # gaps clipping an 88px chip).
    need_by_pair: dict[frozenset, float] = {}
    for e in edges:
        if not isinstance(e, dict):
            continue
        texts = _edge_label_texts(e)
        if not texts:
            continue
        s = (e.get("source") or {}).get("nodeId")
        t = (e.get("target") or {}).get("nodeId")
        if s in by_id and t in by_id and s != t:
            need = max(diagram_metrics.min_gap_for_label(x) for x in texts)
            key = frozenset((s, t))
            need_by_pair[key] = max(need_by_pair.get(key, 0.0), need)

    # Evidence of semantic meaning: the node's own text, an edge touching it,
    # or a text-bearing descendant (the label node inside an empty circle).
    endpoint_ids: set[str] = set()
    for e in edges:
        if not isinstance(e, dict):
            continue
        for side in ("source", "target"):
            nid = (e.get(side) or {}).get("nodeId") if isinstance(e.get(side), dict) else None
            if nid in by_id:
                endpoint_ids.add(nid)

    def semantic(nid: str) -> bool:
        return (
            _has_text(by_id[nid])
            or nid in endpoint_ids
            or any(_has_text(by_id[d]) for d in descendants(nid))
        )

    movable_ids = sorted(
        nid for nid, n in by_id.items() if _box_like(n) and semantic(nid)
    )
    findings: list[str] = []
    moved_ids: set[str] = set()

    def chain(nid: str) -> list[str]:
        out = [nid]
        while parent.get(out[-1]):
            out.append(parent[out[-1]])  # acyclic: parents strictly larger
        return out

    def reps_for(aid: str, bid: str) -> tuple[str, str] | None:
        """Lift the pair to SAME-LEVEL representatives (first ancestors that
        share a parent). A node half-out of a frame overlapping another
        group's box resolves as frame-vs-frame — whole groups move rigidly.
        One containing the other ⇒ None (containment is legitimate)."""
        ca, cb = chain(aid), chain(bid)
        if aid in cb or bid in ca:
            return None
        for x in ca:
            for y in cb:
                if x != y and parent.get(x) == parent.get(y):
                    return (x, y)
        return None

    # The pair list is static (the parent map never changes); the need for a
    # rep pair aggregates every labeled edge between members of the two groups.
    # Value: (min gap, mover) — mover None ⇒ both sides split the push;
    # mover set ⇒ ONLY that side moves (the small-decor rule below).
    rep_pairs: dict[tuple[str, str], tuple[float, str | None]] = {}
    for i in range(len(movable_ids)):
        for j in range(i + 1, len(movable_ids)):
            r = reps_for(movable_ids[i], movable_ids[j])
            if r is None:
                continue
            key = (min(r), max(r))
            need = need_by_pair.get(frozenset((movable_ids[i], movable_ids[j])), 0.0)
            prev = rep_pairs.get(key, (0.0, None))
            rep_pairs[key] = (max(prev[0], need), None)

    # Small unlabeled decor (a legend swatch, a tick, a dot — ≤ SWATCH_MAX on
    # both sides, no text, no edge) never moves, but a semantic box sitting ON
    # one is still a defect: the semantic side alone shifts away. Figurative
    # art stays safe — its large parts exceed the size cap, and its small
    # parts (an eye inside a head) are protected by containment.
    def small_decor(nid: str) -> bool:
        n = by_id[nid]
        r = _rect(n)
        return bool(
            r and _box_like(n) and not semantic(nid)
            and r[2] <= SWATCH_MAX and r[3] <= SWATCH_MAX
        )

    decor_ids = sorted(nid for nid in by_id if small_decor(nid))
    for m in movable_ids:
        for dnid in decor_ids:
            r = reps_for(m, dnid)
            if r is None:
                continue
            # The anchor is the decor's whole group (a legend strip with its
            # swatches and labels aboard) — the semantic side alone moves off
            # it; a legend never gets shoved around by the diagram.
            mover_rep, _anchor_rep = r
            key = (min(r), max(r))
            if key not in rep_pairs:
                rep_pairs[key] = (0.0, mover_rep)

    if movable is not None:
        # Edit flows: a pair involving no new object is the user's layout —
        # leave it; a mixed pair moves ONLY the new side.
        restricted: dict[tuple[str, str], tuple[float, str | None]] = {}
        for (aid, bid), (need, mover) in rep_pairs.items():
            a_new, b_new = aid in movable, bid in movable
            if mover is not None:
                if mover in movable:
                    restricted[(aid, bid)] = (need, mover)
            elif a_new and b_new:
                restricted[(aid, bid)] = (need, None)
            elif a_new or b_new:
                restricted[(aid, bid)] = (need, aid if a_new else bid)
        rep_pairs = restricted

    for _ in range(MAX_PASSES):
        moved = False
        for (aid, bid), (pair_need, mover) in sorted(rep_pairs.items()):
            ra, rb = _rect(by_id[aid]), _rect(by_id[bid])
            if not (ra and rb):
                continue
            ax, ay, aw, ah = ra
            bx, by_, bw, bh = rb
            gap_x = max(bx - (ax + aw), ax - (bx + bw))
            gap_y = max(by_ - (ay + ah), ay - (by_ + bh))
            overlap = gap_x < 0 and gap_y < 0
            need = pair_need
            if overlap:
                need = max(need, GAP)
            elif need <= 0 or max(gap_x, gap_y) >= need:
                continue  # clear of each other, and any chip has room
            # Push along the axis that needs the smaller move; the pair
            # splits the displacement so the layout drifts minimally. The
            # displacement rounds UP to the grid plus one grid step of slack —
            # the final coordinate snapping can pull each box up to half a
            # step back inward, and an under-shot gap would not re-trigger
            # (a small positive gap with no labeled edge is legal).
            disp_x, disp_y = need - gap_x, need - gap_y
            axis = "x" if disp_x <= disp_y else "y"
            raw_disp = max(disp_x if axis == "x" else disp_y, diagram_metrics.GRID)
            disp = (math.ceil(raw_disp / diagram_metrics.GRID) + 1) * diagram_metrics.GRID
            acx, acy = ax + aw / 2, ay + ah / 2
            bcx, bcy = bx + bw / 2, by_ + bh / 2
            if axis == "x":
                sign = 1.0 if bcx >= acx else -1.0
                if mover is None:
                    shift(aid, -sign * disp / 2, 0)
                    shift(bid, sign * disp / 2, 0)
                else:
                    away = -sign if mover == aid else sign
                    shift(mover, away * disp, 0)
            else:
                sign = 1.0 if bcy >= acy else -1.0
                if mover is None:
                    shift(aid, 0, -sign * disp / 2)
                    shift(bid, 0, sign * disp / 2)
                else:
                    away = -sign if mover == aid else sign
                    shift(mover, 0, away * disp)
            moved_ids.update((aid, bid) if mover is None else (mover,))
            findings.append(
                f"{'overlap' if overlap else 'label gap'}: pushed "
                f"{aid}↔{bid} {disp:.0f}px apart ({axis})"
            )
            moved = True
        if not moved:
            break

    # Snap every moved subtree to the grid via ONE delta per representative
    # (top-down). Snapping each node independently rounds a parent and its
    # child in different directions, which shears groups apart by a grid step
    # and made rigidly-moved containers "grow" for no reason.
    for nid in sorted(moved_ids, key=lambda k: len(chain(k))):
        n = by_id[nid]
        dx = _snap(float(n["x"])) - float(n["x"])
        dy = _snap(float(n["y"])) - float(n["y"])
        if dx or dy:
            shift(nid, dx, dy)

    # Containers grow ONLY when a child actually escaped (beyond the
    # containment tolerance) — rigid group moves preserve fit, and a model
    # may place an icon flush with a circle's rim on purpose; padding a
    # clean container out uninvited would distort the board AND re-narrow
    # gaps the passes above just widened.
    for pid in sorted({p for p in parent.values() if p}):
        kids = [k for k, p in parent.items() if p == pid]
        if movable is not None and not any(k in movable for k in kids):
            continue  # only a NEW child may make an existing container grow
        rects = [r for r in (_rect(by_id[k]) for k in kids) if r]
        pr = _rect(by_id[pid])
        if not rects or not pr:
            continue
        px, py, pw, ph = pr
        t = CONTAIN_TOL
        escaped = any(
            r[0] < px - t or r[1] < py - t
            or r[0] + r[2] > px + pw + t or r[1] + r[3] > py + ph + t
            for r in rects
        )
        if not escaped:
            continue
        minx = min(r[0] for r in rects) - CONTAINER_PAD
        miny = min(r[1] for r in rects) - CONTAINER_PAD
        maxx = max(r[0] + r[2] for r in rects) + CONTAINER_PAD
        maxy = max(r[1] + r[3] for r in rects) + CONTAINER_PAD
        nx, ny = min(px, minx), min(py, miny)
        nw, nh = max(px + pw, maxx) - nx, max(py + ph, maxy) - ny
        if (nx, ny, nw, nh) != (px, py, pw, ph):
            p = by_id[pid]
            p["x"], p["y"] = _snap(nx), _snap(ny)
            p["w"], p["h"] = _snap(nw), _snap(nh)
            findings.append(f"container {pid} grown to keep its children inside")

    findings.extend(_relocate_clipped_labels(
        by_id,
        edges if movable is None else [e for e in edges if isinstance(e, dict) and e.get("id") in movable],
    ))
    return findings


def _relocate_clipped_labels(by_id: dict, edges: list[dict]) -> list[str]:
    """Slide a straight edge's label along the line when its chip lands on a
    THIRD box (the gate's check 2b — a chip mask over a box renders as a text
    fragment on the box's border). Only straight routing: for an elbow the
    real polyline is decided by the client router, so the midpoint computed
    here is not where the chip actually goes. Mirrors the chip math in
    domain/diagram_metrics.py, which mirrors the renderer."""
    boxes = [
        (nid, _rect(n)) for nid, n in by_id.items()
        if _box_like(n) and _rect(n)
    ]
    findings: list[str] = []
    for e in edges:
        if not isinstance(e, dict) or e.get("routing") != "straight":
            continue
        s = (e.get("source") or {}).get("nodeId") if isinstance(e.get("source"), dict) else None
        t_ = (e.get("target") or {}).get("nodeId") if isinstance(e.get("target"), dict) else None
        ra = _rect(by_id[s]) if s in by_id else None
        rb = _rect(by_id[t_]) if t_ in by_id else None
        if not (ra and rb):
            continue
        acx, acy = ra[0] + ra[2] / 2, ra[1] + ra[3] / 2
        bcx, bcy = rb[0] + rb[2] / 2, rb[1] + rb[3] / 2
        others = [(oid, r) for oid, r in boxes if oid not in (s, t_)]
        ch = diagram_metrics.LABEL_CHIP_FONT_SIZE + 8

        def hit(text: str, t: float) -> str | None:
            odx, ody = diagram_metrics.label_chip_offset(text, bcx - acx, bcy - acy)
            cw = diagram_metrics.label_chip_width(text)
            cx0 = acx + (bcx - acx) * t + odx - cw / 2
            cy0 = acy + (bcy - acy) * t + ody - ch / 2
            for oid, (ox, oy, ow, oh) in others:
                if cx0 < ox + ow and ox < cx0 + cw and cy0 < oy + oh and oy < cy0 + ch:
                    return oid
            return None

        def clear_t(text: str, t0: float) -> float | None:
            # nearest clear position to where the model put the label
            cands = sorted(
                (round(0.15 + 0.05 * k, 2) for k in range(15)),
                key=lambda c: abs(c - t0),
            )
            return next((c for c in cands if hit(text, c) is None), None)

        # Legacy `label` renders pinned to the midpoint; relocating it means
        # converting it to a `labels[]` block, which carries its own t.
        label = e.get("label")
        if isinstance(label, str) and label.strip() and hit(label, 0.5):
            nt = clear_t(label, 0.5)
            if nt is not None:
                blocks = e.get("labels") or []
                # a same-text block already exists ⇒ the legacy label is a
                # duplicate chip — dropping it IS the fix
                if not any(
                    isinstance(b, dict) and b.get("text") == label for b in blocks
                ):
                    blocks.append({"id": f"l{len(blocks)}", "t": nt, "text": label})
                e["labels"] = blocks
                del e["label"]
                findings.append(
                    f"label {label!r} on edge {e.get('id')} slid to t={nt} "
                    f"clear of a third box"
                )
        for blk in e.get("labels") or []:
            if not (isinstance(blk, dict) and str(blk.get("text") or "").strip()):
                continue
            bt = blk.get("t")
            bt = float(bt) if isinstance(bt, (int, float)) else 0.5
            if hit(blk["text"], bt):
                nt = clear_t(blk["text"], bt)
                if nt is not None and nt != bt:
                    blk["t"] = nt
                    findings.append(
                        f"label {blk['text']!r} on edge {e.get('id')} slid "
                        f"t={bt}→{nt} clear of a third box"
                    )
    return findings
