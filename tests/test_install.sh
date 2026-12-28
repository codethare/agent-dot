# Install fixtures: run every install test against a sandbox HOME with fakes
# for the tools install.sh shells out to.

make_install_bin() {
  mkdir -p "$FIX/bin"
  cp "$REPO/tests/fixtures/fake-pi" "$FIX/bin/pi"
  chmod +x "$FIX/bin/pi"
  local tool
  for tool in bun mise herdr; do
    cat > "$FIX/bin/$tool" <<SH
#!/usr/bin/env bash
[ -n "\${FAKE_LOG:-}" ] && printf '$tool %s\n' "\$*" >> "\$FAKE_LOG"
case "\${1:-}" in
  --version) echo "$tool fake 1.0" ;;
esac
exit 0
SH
    chmod +x "$FIX/bin/$tool"
  done
  cat > "$FIX/bin/sudo" <<'SH'
#!/usr/bin/env bash
exec "$@"
SH
  cat > "$FIX/bin/pacman" <<'SH'
#!/usr/bin/env bash
[ -n "${FAKE_LOG:-}" ] && printf 'pacman %s\n' "$*" >> "$FAKE_LOG"
cat >/dev/null
SH
  cat > "$FIX/bin/systemctl" <<'SH'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "${FAKE_LOG:-/dev/null}"
if [ "${2:-}" = is-enabled ] && [ -n "${FAKE_TIMER_DISABLED:-}" ]; then exit 1; fi
exit 0
SH
  cat > "$FIX/bin/id" <<'SH'
#!/usr/bin/env bash
if [ -n "${FAKE_ROOT:-}" ] && [ "${1:-}" = -u ]; then echo 0; exit 0; fi
exec /usr/bin/id "$@"
SH
  chmod +x "$FIX/bin/sudo" "$FIX/bin/pacman" "$FIX/bin/systemctl" "$FIX/bin/id"
}

# Capture a complete repo from the fixture home, then hand install an empty
# home so every restore is observable.
prepare_install() {
  make_fixture
  populate_home_from_map
  make_fake_tools
  run_capture >/dev/null 2>&1
  rm -rf "$FIX/home"
  mkdir -p "$FIX/home"
  rm -rf "$FIX/bin"
  make_install_bin
  : > "$FIX/pi-state.txt"
  : > "$FIX/log"
}

run_install() {
  ( cd "$FIX/repo" && \
    AGENT_BOOTSTRAP_HOME="$FIX/home" \
    PATH="$FIX/bin:$PATH" \
    FAKE_STATE="$FIX/pi-state.txt" \
    FAKE_SETTINGS="$FIX/home/.pi/agent/settings.json" \
    FAKE_LOG="$FIX/log" \
    OS_RELEASE_FILE="${OS_RELEASE_FILE:-}" \
    FAKE_INSTALL_NOOP="${FAKE_INSTALL_NOOP:-}" \
    bash bootstrap/install.sh "$@" )
}

test_install_dry_run_changes_nothing() {
  prepare_install
  out=$(run_install --dry-run 2>&1); rc=$?
  assert_eq "0" "$rc" "dry run exit"
  assert_contains "$out" "would run:"
  assert_eq "0" "$(find "$FIX/home" -mindepth 1 | wc -l | tr -d ' ')" "nothing written"
}

test_install_prepends_bun_and_mise_paths() {
  prepare_install
  run_install --only report >/dev/null 2>&1
  log=$(cat "$FIX/log")
  assert_contains "$log" "PATH=$FIX/home/.bun/bin"
  assert_contains "$log" "$FIX/home/.local/share/mise/shims"
  assert_contains "$log" "PI_CODING_AGENT_DIR=$FIX/home/.pi/agent"
}

test_install_backs_up_existing_file() {
  prepare_install
  mkdir -p "$FIX/home/.pi/agent"
  printf '{"old":true}\n' > "$FIX/home/.pi/agent/settings.json"
  run_install --only pifiles >/dev/null 2>&1
  assert_eq "0" "$?" "exit"
  assert_eq '{"old":true}' "$(cat "$FIX"/home/.pi/agent/settings.json.pre-restore.*)" "backup content"
  assert_eq "$(cat "$FIX/repo/bootstrap/files/pi/settings.json")" "$(cat "$FIX/home/.pi/agent/settings.json")" "settings restored"
}

test_install_restores_empty_ntfy_topic() {
  prepare_install
  run_install --only pifiles >/dev/null 2>&1
  assert_eq "" "$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['topic'])" "$FIX/home/.pi/agent/pi-ntfy.json")" "topic blank"
}

test_install_chmods_skills_pull() {
  prepare_install
  run_install --only pifiles >/dev/null 2>&1
  assert_eq "755" "$(stat -c %a "$FIX/home/.local/bin/skills-pull")" "exec bit"
}

test_install_chmods_agent_dot_backup() {
  prepare_install
  run_install --only pifiles >/dev/null 2>&1
  assert_eq "755" "$(stat -c %a "$FIX/home/.local/bin/agent-dot-backup")" "exec bit"
}

test_install_pipackages_falls_back_and_keeps_filters() {
  prepare_install
  run_install --only pipackages >/dev/null 2>&1
  assert_eq "0" "$?" "exit"
  assert_contains "$(cat "$FIX/log")" "pi install npm:a"
  assert_contains "$(cat "$FIX/log")" "pi install npm:b"
  assert_eq "1" "$(python3 - "$FIX/home/.pi/agent/settings.json" <<'PY'
import json, sys
obj = json.load(open(sys.argv[1]))
print(sum(1 for e in obj["packages"] if isinstance(e, dict) and e.get("extensions") == ["-index.ts"]))
PY
)" "object entry with filters survives"
}

test_install_fails_when_package_stays_missing() {
  prepare_install
  out=$(FAKE_INSTALL_NOOP=1 run_install --only pipackages 2>&1); rc=$?
  assert_eq "1" "$rc" "exit"
  assert_contains "$out" "packages missing after install"
}

test_install_skips_existing_skills_dir() {
  prepare_install
  mkdir -p "$FIX/home/skills/foo"
  printf 'marker\n' > "$FIX/home/skills/foo/marker"
  run_install --only skills >/dev/null 2>&1
  assert_eq "marker" "$(cat "$FIX/home/skills/foo/marker")" "existing repo untouched"
  assert_eq "1" "$(ls -A "$FIX/home/skills/foo" | wc -l | tr -d ' ')" "nothing cloned into it"
}

test_install_enables_timer() {
  prepare_install
  run_install --only timer >/dev/null 2>&1
  log=$(cat "$FIX/log")
  assert_contains "$log" "systemctl --user enable --now skills-pull.timer"
  assert_contains "$log" "systemctl --user enable --now agent-dot-backup.timer"
}

test_install_skips_backup_timer_without_git_identity() {
  prepare_install
  git -C "$FIX/repo" config --unset user.name
  git -C "$FIX/repo" config --unset user.email
  out=$(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null run_install --only timer 2>&1); rc=$?
  log=$(cat "$FIX/log")
  assert_eq "0" "$rc" "install continues"
  assert_contains "$out" "not enabling agent-dot-backup.timer"
  assert_contains "$log" "systemctl --user enable --now skills-pull.timer"
  assert_not_contains "$log" "enable --now agent-dot-backup.timer"
}

test_install_refuses_root() {
  prepare_install
  out=$(FAKE_ROOT=1 run_install --only preflight 2>&1); rc=$?
  assert_eq "1" "$rc" "exit"
  assert_contains "$out" "do not run as root"
}

test_install_refuses_symlinked_target() {
  prepare_install
  mkdir -p "$FIX/home/.pi/agent" "$FIX/real"
  printf 'real\n' > "$FIX/real/settings.json"
  ln -s "$FIX/real/settings.json" "$FIX/home/.pi/agent/settings.json"
  out=$(run_install --only pifiles 2>&1); rc=$?
  assert_eq "1" "$rc" "symlink target refused"
  assert_contains "$out" "symlink"
  assert_eq "real" "$(cat "$FIX/real/settings.json")" "linked file untouched"
}

test_install_stops_on_permission_denied() {
  [ "$(id -u)" -eq 0 ] && { echo "skip: running as root"; return 0; }
  prepare_install
  mkdir -p "$FIX/home/.config/ponytail"
  printf '{}\n' > "$FIX/home/.config/ponytail/config.json"
  chmod 0500 "$FIX/home/.config/ponytail"
  out=$(run_install --only pifiles 2>&1); rc=$?
  chmod 0755 "$FIX/home/.config/ponytail"
  assert_eq "1" "$rc" "stops"
  assert_contains "$out" "ponytail"
}

test_install_preflight_warns_on_non_arch() {
  prepare_install
  printf 'ID=debian\n' > "$FIX/os-release"
  out=$(OS_RELEASE_FILE="$FIX/os-release" run_install --only preflight 2>&1); rc=$?
  assert_eq "0" "$rc" "warn only"
  assert_contains "$out" "not Arch Linux"
}

test_install_dry_run_without_tools() {
  prepare_install
  out=$(cd "$FIX/repo" && AGENT_BOOTSTRAP_HOME="$FIX/home" PATH="$FIX/bin:/usr/bin:/bin" \
    FAKE_STATE="$FIX/pi-state.txt" FAKE_LOG="$FIX/log" \
    bash bootstrap/install.sh --only pipackages --dry-run 2>&1); rc=$?
  assert_eq "0" "$rc" "preview works before pi exists"
  assert_contains "$out" "would run: pi update --extensions"
}

test_install_expands_shiori_home_placeholder() {
  prepare_install
  printf 'inventory:\n  roots:\n    - $HOME/.agents/skills\n' > "$FIX/repo/bootstrap/files/pi/skill-shiori.yml"
  run_install --only pifiles >/dev/null 2>&1
  assert_eq "0" "$?" "exit"
  assert_contains "$(cat "$FIX/home/.pi/agent/skill-shiori.yml")" "$FIX/home/.agents/skills"
  assert_not_contains "$(cat "$FIX/home/.pi/agent/skill-shiori.yml")" '$HOME'
}
