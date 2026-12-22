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
  ( AGENT_DOT_REPO="$FIX/repo" \
    AGENT_BOOTSTRAP_HOME="$FIX/home" \
    XDG_RUNTIME_DIR="$FIX/run" \
    PATH="$FIX/bin:$PATH" \
    FAKE_PI_INSTALLED="$FIX/pi-installed.txt" \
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
