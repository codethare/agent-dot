"""herdr-bar — a floating agent bar drawn by a herdr plugin popup.

The layout follows the reference panel: a letterspaced eyebrow, a bold title
with a count badge and a mode pill, then one four-line block per agent with a
state tile, a bold name and a muted "agent · tab" line, closed by a summary row
and keyboard chips.

Colors mirror ~/.config/herdr/config.toml, so the popup matches the rest of the
UI. Nothing here reads that file: keep the values in sync by hand.
"""

import json
import os
import select
import shutil
import signal
import subprocess
import sys
import termios
import time
import tty
import unicodedata

PALETTE = {
    "text": "#f5f5f7",       # primary label
    "subtext": "#c7c7cc",    # secondary label
    "muted": "#b3b3b8",
    "dim": "#98989d",        # eyebrow, hints
    "panel": "#1e1e1e",
    "sidebar": "#232325",
    "row": "#2b2b30",        # unselected block fill
    "row_sel": "#2f2f36",    # selected block fill
    "surface": "#3a3a3c",    # dividers, pill borders
    "accent": "#0a84ff",
    "green": "#32d74b",
    "yellow": "#ffd60a",
    "red": "#ff453a",
    "blue": "#0a84ff",
    "gray": "#8e8e93",
}

STATUS = {
    "working": ("◐", "Running", "yellow"),
    "blocked": ("✗", "Blocked", "red"),
    "done": ("✓", "Done", "blue"),
    "idle": ("○", "Idle", "green"),
    "unknown": ("●", "Unknown", "gray"),
}
STATUS_ORDER = {"blocked": 0, "working": 1, "done": 2, "idle": 3, "unknown": 4}
# The summary reads as verbs, the way the footer of the reference panel does.
SUMMARY_WORD = {"done": "done", "working": "running", "idle": "idle", "blocked": "blocked"}

RESET = "\x1b[0m"


def _rgb(hex_color):
    r, g, b = (int(hex_color[i:i + 2], 16) for i in (1, 3, 5))
    return f"{r};{g};{b}"


def st(fg=None, bg=None, bold=False, dim=False):
    """SGR prefix for one run of text."""
    bits = []
    if bold:
        bits.append("1")
    if dim:
        bits.append("2")
    if fg:
        bits.append("38;2;" + _rgb(fg))
    if bg:
        bits.append("48;2;" + _rgb(bg))
    return "\x1b[" + ";".join(bits) + "m" if bits else ""


def dwidth(text):
    return sum(
        2 if unicodedata.east_asian_width(c) in ("W", "F") else 1
        for c in text
        if c not in "\x1b"
    )


def clip(text, room):
    """Trim text to room columns, marking the cut with an ellipsis."""
    if dwidth(text) <= room:
        return text
    out = ""
    for ch in text:
        if dwidth(out + ch) > room - 1:
            break
        out += ch
    return out + "…"


def line(parts, width, fill):
    """Assemble styled segments into exactly `width` columns."""
    out, used = [], 0
    for text, s in parts:
        room = width - used
        if room <= 0:
            break
        text = clip(text, room)
        out.append(s + text + RESET)
        used += dwidth(text)
    if used < width:
        out.append(st(bg=fill) + " " * (width - used) + RESET)
    return "".join(out)


def pill(label, fg, bg, width=None):
    """Rounded status chip: padding, tinted background, coloured label."""
    label = clip(label, (width or 99) - 2)
    return [(" ", st(fg=fg, bg=bg)), (label, st(fg=fg, bg=bg, bold=True)), (" ", st(fg=fg, bg=bg))]


def tint(hex_fg, hex_bg, ratio=0.22):
    """Blend fg into bg, for pill backgrounds that read as the status colour."""
    f = [int(hex_fg[i:i + 2], 16) for i in (1, 3, 5)]
    b = [int(hex_bg[i:i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(b[i] + (f[i] - b[i]) * ratio):02x}" for i in range(3))


def sort_agents(agents, sort_mode):
    if sort_mode == "status":
        return sorted(agents, key=lambda a: (STATUS_ORDER.get(a["status"], 9), a["name"].lower()))
    return sorted(agents, key=lambda a: (a["name"].lower(), STATUS_ORDER.get(a["status"], 9)))


def render_screen(agents, width, height, selected=0, sort_mode="workspace"):
    """Return exactly `height` lines, each exactly `width` columns wide."""
    panel, row, row_sel = PALETTE["panel"], PALETTE["row"], PALETTE["row_sel"]
    agents = sort_agents(agents, sort_mode)
    lines = []

    # Eyebrow + title row.
    eyebrow = " ".join("HERDR") + "   " + " ".join("BAR")
    lines.append(line([(eyebrow, st(fg=PALETTE["dim"]))], width, panel))

    mode = "Workspace" if sort_mode == "workspace" else "Status"
    mode_pill = pill(f"↑↓ {mode}", PALETTE["subtext"], PALETTE["row"], width)
    title = [("Agents", st(fg=PALETTE["text"], bold=True)), ("  ", st())]
    title += pill(f" {len(agents)} ", PALETTE["subtext"], PALETTE["row"], width)
    used = sum(dwidth(t) for t, _ in title) + sum(dwidth(t) for t, _ in mode_pill)
    title += [(" " * max(width - used - 2, 1), st())] + mode_pill
    lines.append(line(title, width, panel))
    lines.append(line([("─" * width, st(fg=PALETTE["surface"]))], width, panel))

    # Body: four lines per entry, so block heights never shift when the
    # selection moves. Only the selected block draws its border.
    body_height = max(height - 6, 4)
    per_row = 4
    visible = max(body_height // per_row, 1)
    first = max(0, min(selected - visible + 1, len(agents) - visible))
    if first < 0:
        first = 0
    window = agents[first:first + visible]

    for offset, agent in enumerate(window):
        is_sel = first + offset == selected
        fill = row_sel if is_sel else row
        edge = PALETTE["accent"] if is_sel else fill
        glyph, label, color_key = STATUS.get(agent["status"], STATUS["unknown"])
        color = PALETTE[color_key]
        inner = width - 2

        lines.append(line([
            ("╭" + "─" * max(inner, 0) + "╮", st(fg=edge, bg=fill)) if is_sel
            else (" " * width, st(bg=fill))
        ], width, fill))

        tile_fill = st(bg=tint(color, fill, 0.20))
        name = [("│" if is_sel else " ", st(fg=edge, bg=fill)),
                (" ", st(bg=fill)),
                ("  ", tile_fill),
                (" " + glyph + " ", st(fg=color, bg=tint(color, fill, 0.20), bold=True)),
                (" ", st(bg=fill)),
                (clip(agent["name"], max(inner - 24, 4)), st(fg=PALETTE["text"], bg=fill, bold=True))]
        status_pill = pill(label, color, tint(color, row_sel if is_sel else row, 0.20), width)
        used = sum(dwidth(t) for t, _ in name) + sum(dwidth(t) for t, _ in status_pill)
        name.append((" " * max(width - used - (2 if is_sel else 1), 1), st(bg=fill)))
        name += status_pill
        if is_sel:
            name.append(("↗ ", st(fg=PALETTE["accent"], bg=fill)))
        else:
            name.append((" ", st(bg=fill)))
        lines.append(line(name, width, fill))

        detail = " · ".join(x for x in (agent["agent"], ("▢ " + agent["tab"]) if agent["tab"] else "") if x)
        lines.append(line([
            ("│" if is_sel else " ", st(fg=edge, bg=fill)),
            (" ", st(bg=fill)),
            ("    ", st(bg=fill)),
            (" " + clip(detail, max(width - 8, 4)), st(fg=PALETTE["muted"], bg=fill)),
        ], width, fill))

        lines.append(line([
            ("╰" + "─" * max(inner, 0) + "╯", st(fg=edge, bg=fill)) if is_sel
            else (" " * width, st(bg=fill))
        ], width, fill))

    while len(lines) < height - 3:
        lines.append(line([(" ", st(bg=panel))], width, panel))
    if not agents:
        lines[height - 4] = line([("no agents running", st(fg=PALETTE["dim"]))], width, panel)
    lines.append(line([("─" * width, st(fg=PALETTE["surface"]))], width, panel))

    # Footer: summary, live dot, keyboard chips.
    counts = {}
    for agent in agents:
        counts[agent["status"]] = counts.get(agent["status"], 0) + 1
    summary = []
    for key in ("done", "working", "idle", "blocked"):
        if counts.get(key):
            glyph, label, color_key = STATUS[key]
            summary += [(f" {counts[key]} {SUMMARY_WORD[key]}", st(fg=PALETTE[color_key]))]
            summary.append((" ·", st(fg=PALETTE["surface"])))
    if summary:
        summary = summary[:-1] or summary
    live = [("● ", st(fg=PALETTE["green"])), ("Live ", st(fg=PALETTE["muted"]))]
    used = sum(dwidth(t) for t, _ in summary) + sum(dwidth(t) for t, _ in live)
    lines.append(line(summary + [(" " * max(width - used - 2, 1), st())] + live, width, panel))

    chips = []
    for keys, label in (("↑↓", "Select"), ("↵", "Open"), ("esc", "Close"), ("⇥", "Sort")):
        chips += [(" " + keys + " ", st(fg=PALETTE["subtext"], bg=PALETTE["row"])),
                  (" " + label + "  ", st(fg=PALETTE["dim"]))]
    lines.append(line(chips, width, panel))

    return [l for l in lines[:height]]


def load_agents(sort_mode="workspace"):
    """Read the live session snapshot into bar rows."""
    binary = os.environ.get("HERDR_BIN_PATH") or shutil.which("herdr") or "herdr"
    try:
        raw = subprocess.run([binary, "api", "snapshot"], capture_output=True, text=True, timeout=5).stdout
        snapshot = json.loads(raw)["result"]["snapshot"]
    except Exception:
        return []

    workspaces = {w["workspace_id"]: w for w in snapshot.get("workspaces", [])}
    tabs = {t["tab_id"]: t for t in snapshot.get("tabs", [])}
    rows = []
    for agent in snapshot.get("agents", []):
        workspace = workspaces.get(agent.get("workspace_id"), {})
        tab = tabs.get(agent.get("tab_id"), {})
        rows.append({
            "name": workspace.get("label") or agent.get("workspace_id") or "?",
            "agent": agent.get("agent") or "agent",
            "tab": tab.get("label") or (str(tab.get("number")) if tab.get("number") else ""),
            "status": agent.get("agent_status") or "unknown",
            "pane": agent.get("pane_id") or "",
        })
    return rows


def focus(agent_row):
    binary = os.environ.get("HERDR_BIN_PATH") or shutil.which("herdr") or "herdr"
    subprocess.run([binary, "agent", "focus", agent_row["pane"]], capture_output=True, timeout=5)


def draw(agents, selected, sort_mode):
    size = shutil.get_terminal_size(fallback=(80, 24))
    frame = render_screen(agents, size.columns, size.lines, selected, sort_mode)
    sys.stdout.write("\x1b[H" + "\n".join(frame) + RESET)
    sys.stdout.flush()


def components(keys, stdin):
    for _ in range(keys):
        if not select.select([stdin], [], [], 0.12)[0]:
            continue
        return True
    return False


def read_key(stdin):
    ch = os.read(stdin, 1)
    if ch == b"\x1b":
        seq = b""
        while select.select([stdin], [], [], 0.02)[0]:
            seq += os.read(stdin, 1)
        return {b"[A": "up", b"[B": "down", b"OA": "up", b"OB": "down"}.get(seq, "esc")
    return {b"k": "up", b"j": "down", b"\r": "enter", b"\n": "enter",
            b"q": "esc", b"\t": "sort"}.get(ch, ch.decode("utf-8", "ignore"))


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--render":
        width, height = (int(n) for n in sys.argv[2].split("x"))
        agents = load_agents()
        sys.stdout.write("\n".join(render_screen(agents, width, height, 0, "workspace")) + "\n")
        return 0

    # Smoke-test path: draw one frame in place and leave, so the popup can be
    # opened from a script without seizing the keyboard.
    if os.environ.get("HERDR_BAR_SELFTEST"):
        draw(load_agents(), 0, "workspace")
        time.sleep(float(os.environ["HERDR_BAR_SELFTEST"] or 1.0))
        sys.stdout.write(RESET)
        return 0

    stdin = sys.stdin.fileno()
    agents, selected, sort_mode = load_agents(), 0, "workspace"
    dirty = {"resize": True}
    signal.signal(signal.SIGWINCH, lambda *_: dirty.update(resize=True))

    saved = termios.tcgetattr(stdin)
    tty.setraw(stdin)
    sys.stdout.write("\x1b[?1049h\x1b[?25l")
    try:
        while True:
            if dirty.pop("resize", False):
                draw(agents, selected, sort_mode)
            if not select.select([stdin], [], [], 0.25)[0]:
                continue
            key = read_key(stdin)
            if key == "esc":
                break
            if key == "up":
                selected = max(selected - 1, 0)
            elif key == "down":
                selected = min(selected + 1, max(len(agents) - 1, 0))
            elif key == "sort":
                sort_mode = "status" if sort_mode == "workspace" else "workspace"
            elif key == "enter" and agents:
                rows = sort_agents(agents, sort_mode)
                if selected < len(rows):
                    focus(rows[selected])
                break
            draw(sort_agents(agents, sort_mode), selected, sort_mode)
    finally:
        sys.stdout.write("\x1b[?25h\x1b[?1049l" + RESET)
        sys.stdout.flush()
        termios.tcsetattr(stdin, termios.TCSADRAIN, saved)
    return 0


if __name__ == "__main__":
    sys.exit(main())
