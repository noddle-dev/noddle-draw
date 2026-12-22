"""A stored SVG never makes a viewer's browser contact another site."""
from __future__ import annotations

import pytest

from app.security.svg_sanitizer import clean_css, sanitize_svg

NS = 'xmlns="http://www.w3.org/2000/svg"'
EVIL = [
    "url(https://evil.example/x)",
    "url( 'https://evil.example/x' )",
    "URL(//evil.example/x)",
    r"u\72l(https://evil.example/x)",
    r"\75\72\6c(https://evil.example/x)",
    r"\000075rl(https://evil.example/x)",
    r"u\72 l(https://evil.example/x)",
    r"\u\r\l(https://evil.example/x)",
    "u/**/rl(https://evil.example/x)",
    r"url(\68ttps://evil.example/x)",
    "url(https://evil.example/x",
    "url('#a)b' ) url(https://evil.example/x)",
    'image-set("https://evil.example/x" 1x)',
    r'-webkit-image-set("https://evil.example/x" 1x)',
    'src("https://evil.example/x")',
    "font-family:'/*';fill:url(https://evil.example/x);x:'*/'",
    r"u\5c 72l(https://evil.example/x)",
]


@pytest.mark.parametrize("css", EVIL)
def test_no_remote_reference_survives(css):
    q = css.replace("&", "&amp;").replace('"', "&quot;")
    for svg in (
        f'<svg {NS}><rect style="fill:{q}"/></svg>',
        f'<svg {NS}><rect fill="{q}"/></svg>',
        f'<svg {NS}><g filter="{q}"/></svg>',
        f"<svg {NS}><style>.a{{fill:{css}}}</style></svg>",
    ):
        out = sanitize_svg(svg)
        assert "evil.example" not in out, out
        assert sanitize_svg(out) == out


@pytest.mark.parametrize("css", [
    '@import "https://evil.example/x.css";', r'@\69mport "https://evil.example/x.css";',
    '@import url(https://evil.example/x.css)', '@im/**/port "https://evil.example/x.css";',
])
def test_no_imports(css):
    assert "evil.example" not in sanitize_svg(f"<svg {NS}><style>{css} .a{{fill:red}}</style></svg>")


def test_a_rule_cannot_be_split_over_child_elements():
    out = sanitize_svg(f"<svg {NS}><style>.a{{fill:u<title>x</title>rl(https://evil.example/x)}}</style></svg>")
    assert "url(https" not in out


@pytest.mark.parametrize("css", [
    "fill:url(#grad);stroke:url('#g2')", 'fill:url("#a b")', "fill: #fff; stroke-width: 2px",
    "background:url(data:image/png;base64,AAAA+/=)", r"content:'\201C'; font-family:'Inter', sans-serif",
    "/* note */ .cls-1{fill:#0f0}",
])
def test_ordinary_css_is_untouched(css):
    assert clean_css(css) == css
    assert css.replace('"', "&quot;").split("url")[0][:6] in sanitize_svg(
        f'<svg {NS}><rect style="{css.replace(chr(34), "&quot;")}"/></svg>')


def test_local_references_keep_working():
    svg = (f'<svg {NS} viewBox="0 0 9 9"><defs><linearGradient id="g"/></defs>'
           '<rect fill="url(#g)" clip-path="url(#c)" marker-end="url(#m)" style="mask:url(#k)"/></svg>')
    out = sanitize_svg(svg)
    for ref in ("url(#g)", "url(#c)", "url(#m)", "url(#k)"):
        assert ref in out


def test_removing_one_piece_cannot_build_another():
    # What is left is plain text, not a function a browser would run.
    assert "url(" not in clean_css("ururl(https://a)l(https://evil.example/x)")
    assert "url(" not in clean_css("url(url(https://a)https://evil.example/x)")
    assert "@import" not in clean_css('@im@import "a";port "https://evil.example/x";')


def test_board_json_and_live_frames_carry_no_remote_reference(tmp_path):
    from fastapi.testclient import TestClient

    from app.config import Settings
    from app.main import create_app

    c = TestClient(create_app(Settings(storage_dir=tmp_path, database_url=None)))
    bad = {"id": "n1", "kind": "image", "x": 0, "y": 0, "w": 9, "h": 9, "label": "url(https://evil.example/ok)",
           "fill": r"u\72l(https://evil.example/p)", "stroke": "#112233", "imageHref": "https://evil.example/p.png"}
    ok = {**bad, "id": "n2", "fill": "rgba(1, 2, 3, .5)", "imageHref": "data:image/png;base64,AAAA"}
    d = c.post("/api/documents/new", json={"name": "B", "diagram": {"nodes": [bad, ok], "edges": []}}).json()["id"]
    got = c.get(f"/api/documents/{d}").json()["diagram"]
    nodes = (got["pages"][0] if "pages" in got else got)["nodes"]
    assert nodes[0]["fill"] == "none" and not nodes[0]["imageHref"] and nodes[0]["label"] == bad["label"]
    assert nodes[1] == ok
    with c, c.websocket_connect(f"/ws/documents/{d}") as a, c.websocket_connect(f"/ws/documents/{d}") as b:
        b.send_json({"t": "hello"})
        while b.receive_json()["t"] != "presence":
            pass
        a.send_json({"t": "state", "diagram": {"nodes": [{**bad, "id": "n3"}], "edges": []}})
        while (m := b.receive_json())["t"] != "state":
            pass
        assert m["diagram"]["nodes"][0]["fill"] == "none" and "p.png" not in str(m)
    r = c.post(f"/api/documents/{d}/comments", json={"body": "hi", "anchor": {"kind": "point", "x": 1, "y": 1}, "guest_name": "A", "guest_color": "url(//evil.example)"})
    assert r.status_code == 200 and "evil" not in r.text
