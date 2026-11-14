# The herdr footer command lives outside config.toml but the tab bar entry that
# runs it does not: if the script stops being tracked, a fresh bootstrap leaves
# the entry pointing at nothing and the server logs a failure every interval.

test_herdr_footer_script_is_tracked_and_executable() {
  . "$REPO/bootstrap/lib.sh"
  assert_eq ".config/herdr/footer.sh" \
    "$(map_entries | awk -F'\t' '$2 == ".config/herdr/footer.sh" { print $2 }')" \
    "footer script is in the map"
  assert_eq "0755" "$(entry_mode .config/herdr/footer.sh)" "footer script mode"
  assert_eq "0" "$([ -f "$FILES_DIR/xdg/herdr/footer.sh" ] && echo 0 || echo 1)" \
    "footer script is in the payload"
}
