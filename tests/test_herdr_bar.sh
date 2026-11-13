# The plugin popup is a Python TUI; its renderer carries the layout invariants
# (fixed height, exact column widths, visible selection, truncation).

test_herdr_bar_renderer_passes_its_own_suite() {
  out=$(cd "$REPO/plugins/herdr-bar" && python3 test_render.py 2>&1)
  assert_contains "$out" "passed: " "renderer suite ran"
  assert_not_contains "$out" "AssertionError" "no failing assertion"
  assert_not_contains "$out" "Traceback" "no failing assertion"
}

test_herdr_bar_manifest_is_linked_ready() {
  local manifest="$REPO/plugins/herdr-bar/herdr-plugin.toml"
  assert_eq "dot.herdr-bar" "$(python3 - "$manifest" <<'PY'
import sys, tomllib
print(tomllib.load(open(sys.argv[1], "rb"))["id"])
PY
)" "plugin id"
  assert_eq "popup" "$(python3 - "$manifest" <<'PY'
import sys, tomllib
print(tomllib.load(open(sys.argv[1], "rb"))["panes"][0]["placement"])
PY
)" "popup placement"
}
