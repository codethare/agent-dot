setup_backup_fixture() {
  make_fixture
  populate_home_from_map
  mkdir -p "$FIX/run"
  make_fake_tools
  git init -q --bare "$FIX/remote.git"
  local branch
  branch=$(git -C "$FIX/repo" symbolic-ref --short HEAD)
  git -C "$FIX/repo" remote add origin "$FIX/remote.git"
  git -C "$FIX/repo" push -q -u origin "$branch"
  git -C "$FIX/remote.git" symbolic-ref HEAD "refs/heads/$branch"
}

run_backup() {
  ( AGENT_DOT_REPO="${AGENT_DOT_REPO:-$FIX/repo}" \
    AGENT_BOOTSTRAP_HOME="$FIX/home" \
    XDG_RUNTIME_DIR="$FIX/run" \
    PATH="$FIX/bin:$PATH" \
    FAKE_PI_INSTALLED="$FIX/pi-installed.txt" \
    NTFY_TOPIC="${NTFY_TOPIC-}" \
    NTFY_SERVER="${NTFY_SERVER-}" \
    GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t \
    GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t \
    bash "$REPO/bootstrap/files/bin/agent-dot-backup" "$@" )
}

test_backup_commits_and_pushes_capture() {
  setup_backup_fixture
  out=$(run_backup 2>&1); rc=$?
  assert_eq "0" "$rc" "backup exit"
  assert_eq "chore(bootstrap): capture agent config" \
    "$(git --git-dir="$FIX/remote.git" log -1 --format=%s)" "pushed subject"
  assert_eq "" "$(git -C "$FIX/repo" status --porcelain -- bootstrap)" "clean after capture"
}

test_backup_noop_when_nothing_changed() {
  setup_backup_fixture
  run_backup >/dev/null 2>&1
  before=$(git -C "$FIX/repo" rev-parse HEAD)
  remote_before=$(git --git-dir="$FIX/remote.git" rev-parse HEAD)
  out=$(run_backup 2>&1); rc=$?
  assert_eq "0" "$rc" "second backup exit"
  assert_eq "$before" "$(git -C "$FIX/repo" rev-parse HEAD)" "no new commit"
  assert_eq "$remote_before" "$(git --git-dir="$FIX/remote.git" rev-parse HEAD)" "no new push"
  assert_contains "$out" "nothing to capture"
}

test_backup_fails_without_upstream() {
  make_fixture
  populate_home_from_map
  make_fake_tools
  out=$(run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "missing upstream fails"
  assert_contains "$out" "no upstream branch"
  assert_eq "1" "$(git -C "$FIX/repo" log --oneline | wc -l | tr -d ' ')" "no partial commit"
}

test_backup_aborts_before_push_on_leak() {
  setup_backup_fixture
  remote_before=$(git --git-dir="$FIX/remote.git" rev-parse HEAD)
  printf 'token ghp_%s\n' "0123456789012345678901234567890123" > "$FIX/home/.pi/agent/AGENTS.md"
  out=$(run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "leak is fatal"
  assert_contains "$out" "leak scan:"
  assert_eq "$remote_before" "$(git --git-dir="$FIX/remote.git" rev-parse HEAD)" "nothing pushed"
}

test_backup_requires_git_identity() {
  setup_backup_fixture
  git -C "$FIX/repo" config --unset user.name
  git -C "$FIX/repo" config --unset user.email
  out=$(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "missing identity fails"
  assert_contains "$out" "git user.name and user.email must be configured"
}

test_backup_accepts_linked_worktree() {
  make_fixture
  populate_home_from_map
  make_fake_tools
  mkdir -p "$FIX/run"
  git -C "$FIX/repo" worktree add -q --detach "$FIX/wt"
  out=$(AGENT_DOT_REPO="$FIX/wt" run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "worktree needs upstream"
  assert_contains "$out" "no upstream branch"
  assert_not_contains "$out" "not a git repository"
}

test_backup_treats_lock_contention_as_skip() {
  setup_backup_fixture
  printf '#!/bin/sh\nexit 1\n' > "$FIX/bin/flock"
  chmod +x "$FIX/bin/flock"
  before=$(git -C "$FIX/repo" rev-parse HEAD)
  out=$(run_backup 2>&1); rc=$?
  assert_eq "0" "$rc" "contention exits 0"
  assert_contains "$out" "another run is active"
  assert_eq "$before" "$(git -C "$FIX/repo" rev-parse HEAD)" "no work on contention"
}

test_backup_propagates_lock_error() {
  setup_backup_fixture
  printf '#!/bin/sh\nexit 2\n' > "$FIX/bin/flock"
  chmod +x "$FIX/bin/flock"
  out=$(run_backup 2>&1); rc=$?
  assert_eq "2" "$rc" "lock error propagated"
  assert_contains "$out" "cannot lock"
}

stub_curl() {
  local rc=${1:-0}
  cat > "$FIX/bin/curl" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$FIX/ntfy.log"
exit $rc
EOF
  chmod +x "$FIX/bin/curl"
}

alert_count() {
  if [ -f "$FIX/ntfy.log" ]; then
    wc -l < "$FIX/ntfy.log" | tr -d ' '
  else
    echo 0
  fi
}

test_backup_alerts_ntfy_on_failure() {
  setup_backup_fixture
  stub_curl
  git -C "$FIX/repo" branch --unset-upstream
  out=$(NTFY_TOPIC=testtopic NTFY_SERVER=http://ntfy.test run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "missing upstream fails"
  assert_eq "1" "$(alert_count)" "one alert sent"
  log=$(cat "$FIX/ntfy.log")
  assert_contains "$log" "http://ntfy.test/testtopic" "alert posts to topic URL"
  assert_contains "$log" "Title: agent-dot backup failed" "alert title"
  assert_contains "$log" "no upstream branch configured" "alert body"
}

test_backup_success_sends_no_alert() {
  setup_backup_fixture
  stub_curl
  out=$(NTFY_TOPIC=testtopic NTFY_SERVER=http://ntfy.test run_backup 2>&1); rc=$?
  assert_eq "0" "$rc" "backup succeeds"
  assert_eq "0" "$(alert_count)" "no alert on success"
}

test_backup_skips_alert_without_topic() {
  setup_backup_fixture
  stub_curl
  git -C "$FIX/repo" branch --unset-upstream
  out=$(NTFY_TOPIC= NTFY_SERVER=http://ntfy.test run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "missing upstream fails"
  assert_eq "0" "$(alert_count)" "no alert without topic"
}

test_backup_alert_hides_leak_match() {
  setup_backup_fixture
  stub_curl
  printf 'token ghp_%s\n' "0123456789012345678901234567890123" > "$FIX/home/.pi/agent/AGENTS.md"
  out=$(NTFY_TOPIC=testtopic NTFY_SERVER=http://ntfy.test run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "leak is fatal"
  assert_eq "1" "$(alert_count)" "one alert sent"
  assert_not_contains "$(cat "$FIX/ntfy.log")" "ghp_0123456789012345678901234567890123" "alert hides matched token"
}

test_backup_alert_curl_failure_keeps_exit() {
  setup_backup_fixture
  stub_curl 22
  git -C "$FIX/repo" branch --unset-upstream
  out=$(NTFY_TOPIC=testtopic NTFY_SERVER=http://ntfy.test run_backup 2>&1); rc=$?
  assert_eq "1" "$rc" "curl failure does not mask original failure"
}
