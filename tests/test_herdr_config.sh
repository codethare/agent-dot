# Checks on the herdr config shipped in bootstrap/files/xdg/herdr/config.toml.
# `herdr config check` validates structure but not color values, so the palette
# is asserted here: every token must stay legible on every surface it paints.

herdr_config() { printf '%s\n' "$REPO/bootstrap/files/xdg/herdr/config.toml"; }

test_herdr_palette_keeps_text_and_icons_legible() {
  local got
  got=$(python3 - "$(herdr_config)" <<'PY' 2>&1
import re, sys
cfg = open(sys.argv[1]).read().split("[theme.custom]", 1)[1]
c = dict(re.findall(r'^(\w+)\s*=\s*"(#[0-9a-f]{6})"', cfg, re.M))

def lin(v):
    v /= 255
    return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4

def lum(h):
    r, g, b = (int(h[i:i + 2], 16) for i in (1, 3, 5))
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)

def ratio(a, b):
    hi, lo = sorted((lum(a), lum(b)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)

# Text tokens need WCAG AA for normal text; icons and status colors need 3.0.
rules = [("text", 4.5), ("subtext0", 4.5), ("overlay1", 4.5),
         ("overlay0", 3.0), ("accent", 3.0), ("green", 3.0), ("yellow", 3.0),
         ("red", 3.0), ("blue", 3.0), ("teal", 3.0), ("peach", 3.0), ("mauve", 3.0)]
bad = []
for bg in ("panel_bg", "sidebar_bg", "active_row_bg", "selection_bg"):
    for fg, need in rules:
        missing = [t for t in (bg, fg) if t not in c]
        if missing:
            bad.append("missing token %s" % ", ".join(missing))
            continue
        got = ratio(c[fg], c[bg])
        if got < need:
            bad.append("%s on %s %.2f < %.1f" % (fg, bg, got, need))
print("ok" if not bad else "; ".join(bad))
PY
)
  assert_eq "ok" "$got" "palette contrast"
}

test_herdr_footer_script_is_tracked_and_executable() {
  . "$REPO/bootstrap/lib.sh"
  assert_eq ".config/herdr/footer.sh" \
    "$(map_entries | awk -F'\t' '$2 == ".config/herdr/footer.sh" { print $2 }')" \
    "footer script is in the map"
  assert_eq "0755" "$(entry_mode .config/herdr/footer.sh)" "footer script mode"
  assert_eq "0" "$([ -f "$FILES_DIR/xdg/herdr/footer.sh" ] && echo 0 || echo 1)" \
    "footer script is in the payload"
}
