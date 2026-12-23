"""Label and grid measurements the layout repair shares with the renderer.

``label_chip_*`` mirrors ``web/src/features/diagram/typography.ts``: change both
together, or a repaired board leaves too little room for its arrow labels.
"""
from __future__ import annotations

#: Coordinates produced by the repair land on this grid.
GRID = 4

#: A rect this thin and this elongated is a rule or a separator, not a box.
HAIRLINE_MAX_H = 4
HAIRLINE_MIN_ASPECT = 50

LABEL_CHIP_FONT_SIZE = 12
LABEL_CHIP_PAD = 12
LABEL_CHIP_CHAR_RATIO = 0.62
LABEL_CHIP_MIN_W = 18

#: Clear canvas a label needs on each side before it touches a node.
LABEL_CHIP_MARGIN = 8


def label_chip_width(text: str) -> float:
    """The rendered width of an edge label, per the renderer's own formula."""
    return max(
        LABEL_CHIP_MIN_W,
        len(text) * LABEL_CHIP_FONT_SIZE * LABEL_CHIP_CHAR_RATIO + LABEL_CHIP_PAD,
    )


def min_gap_for_label(text: str) -> float:
    """Clear distance two nodes need between them to hold a labelled edge."""
    return label_chip_width(text) + 2 * LABEL_CHIP_MARGIN


def label_chip_offset(text: str, dx: float, dy: float) -> tuple[float, float]:
    """Labels sit on their path anchor for horizontal and vertical runs."""
    return 0.0, 0.0
