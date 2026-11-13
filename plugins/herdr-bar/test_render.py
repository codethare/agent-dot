"""Render tests for the herdr-bar drawer. Run: python3 test_render.py"""

import re
import unicodedata

import bar

ANSI = re.compile(r"\x1b\[[0-9;]*m")


def dwidth(s):
    return sum(
        2 if unicodedata.east_asian_width(c) in ("W", "F") else 1
        for c in ANSI.sub("", s)
    )


def screen(**kw):
    agents = [
        {"name": "claude-meter", "agent": "claude", "tab": "main", "status": "working", "pane": "w1:p1"},
        {"name": "jeweidotnet", "agent": "claude", "tab": "writer", "status": "idle", "pane": "w2:p1"},
        {"name": "herdr-bar", "agent": "codex", "tab": "1", "status": "done", "pane": "w3:p1"},
    ]
    opts = dict(width=60, height=24, selected=1, sort_mode="workspace")
    opts.update(kw)
    return bar.render_screen(agents if "agents" not in kw else kw["agents"], **{k: v for k, v in opts.items() if k != "agents"})


def plain(line):
    return ANSI.sub("", line)


def test_every_line_fills_the_width():
    for width in (40, 60, 100):
        for height in (12, 24, 40):
            lines = screen(width=width, height=height)
            assert len(lines) == height, f"height {height} -> {len(lines)} lines"
            for i, line in enumerate(lines):
                assert dwidth(line) == width, f"w={width} h={height} line {i} width {dwidth(line)}: {plain(line)!r}"


def test_header_shows_label_title_and_count():
    text = "\n".join(map(plain, screen()))
    assert "H E R D R   B A R" in text, text
    assert "Agents" in text
    assert " 3 " in text or "(3)" in text or " 3" in text  # count badge


def test_rows_carry_name_glyph_and_status_pill():
    text = "\n".join(map(plain, screen()))
    for fragment in ("claude-meter", "claude ·", "Running", "Idle", "Done", "▢ main"):
        assert fragment in text, f"missing {fragment!r}"


def test_selected_row_is_the_only_bordered_block():
    lines = [plain(l) for l in screen(selected=1)]
    tops = [l for l in lines if "╭" in l and "╮" in l and "HERDR" not in l and "Agents" not in l]
    # header pill, selected block, or key chips share the corner glyphs; the
    # selected block is the one line that starts at column 0 with a corner.
    blocks = [l for l in tops if l.startswith("╭")]
    assert len(blocks) == 1, f"expected exactly one selected block, got {blocks}"


def test_long_names_are_truncated_not_wrapped():
    long = [{"name": "x" * 80, "agent": "claude", "tab": "t" * 40, "status": "idle", "pane": "w1:p1"}]
    lines = screen(agents=long, width=40)
    assert all(dwidth(l) == 40 for l in lines)
    assert "…" in "\n".join(map(plain, lines))


def test_empty_list_keeps_the_frame():
    lines = screen(agents=[], width=60, height=16)
    assert len(lines) == 16
    assert all(dwidth(l) == 60 for l in lines)
    assert "no agents" in "\n".join(map(plain, lines)).lower()


def test_more_agents_than_lines_keeps_the_selection_on_screen():
    many = [
        {"name": f"a{i}", "agent": "claude", "tab": str(i), "status": "idle", "pane": f"w{i}:p1"}
        for i in range(20)
    ]
    lines = screen(agents=many, width=60, height=20, selected=15)
    assert all(dwidth(l) == 60 for l in lines)
    expected = bar.sort_agents(many, "workspace")[15]["name"]
    text = "\n".join(map(plain, lines))
    assert expected in text, "selection must stay visible"
    assert " 20 " in text, "count badge reports the full list, so overflow is visible"


def test_footer_summary_counts_states():
    text = "\n".join(map(plain, screen()))
    assert "1 done" in text and "1 running" in text and "1 idle" in text, text


def test_sort_mode_is_announced():
    assert "Workspace" in "\n".join(map(plain, screen(sort_mode="workspace")))
    assert "Status" in "\n".join(map(plain, screen(sort_mode="status")))


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for t in tests:
        t()
        print(f"ok   {t.__name__}")
    print(f"passed: {len(tests)}")
