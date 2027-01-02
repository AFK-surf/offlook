#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PRUNE="$SCRIPT_DIR/prune-caches.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

NOW="2027-01-02T08:00:00Z"
PIN="0000000000000000000000000000000000000000"
OLD="9999999999999999999999999999999999999999"
NEW="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
H1="1111111111111111111111111111111111111111111111111111111111111111"
H2="2222222222222222222222222222222222222222222222222222222222222222"
H3="3333333333333333333333333333333333333333333333333333333333333333"
H4="4444444444444444444444444444444444444444444444444444444444444444"
H5="5555555555555555555555555555555555555555555555555555555555555555"
H6="6666666666666666666666666666666666666666666666666666666666666666"
PASS=0

assert_contains() {
  local haystack="$1" needle="$2" msg="$3"
  if ! printf '%s\n' "$haystack" | grep -qF -- "$needle"; then
    echo "FAIL: $msg (missing: $needle)" >&2
    printf '%s\n' "$haystack" >&2
    exit 1
  fi
}

assert_not_contains() {
  local haystack="$1" needle="$2" msg="$3"
  if printf '%s\n' "$haystack" | grep -qF -- "$needle"; then
    echo "FAIL: $msg (unexpected: $needle)" >&2
    printf '%s\n' "$haystack" >&2
    exit 1
  fi
}

ok() { PASS=$((PASS + 1)); echo "ok - $1"; }

# 1. Core retention rules (slurped multi-page snapshot, fractional seconds)
cat > "$TMP/cases.json" <<EOF
[
  {"total_count": 26, "actions_caches": [
    {"id": 1, "ref": "refs/heads/main", "key": "pion-linux-x86_64-${PIN}", "size_in_bytes": 5000000, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2026-12-20T00:00:00Z"},
    {"id": 2, "ref": "refs/heads/main", "key": "pion-macos-arm64-${PIN}-mt15.0", "size_in_bytes": 5000000, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2026-12-20T00:00:00Z"},
    {"id": 3, "ref": "refs/heads/main", "key": "pion-windows-x86_64-${PIN}", "size_in_bytes": 5000000, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2026-12-20T00:00:00Z"},
    {"id": 4, "ref": "refs/heads/main", "key": "pion-linux-x86_64-${OLD}", "size_in_bytes": 5000000, "created_at": "2026-12-28T00:00:00Z", "last_accessed_at": "2027-01-01T07:59:59Z"},
    {"id": 5, "ref": "refs/heads/main", "key": "pion-macos-arm64-${OLD}-mt15.0", "size_in_bytes": 5000000, "created_at": "2026-12-30T00:00:00Z", "last_accessed_at": "2027-01-01T08:00:00Z"},
    {"id": 6, "ref": "refs/heads/main", "key": "pion-macos-arm64-${PIN}-mt14.0", "size_in_bytes": 5000000, "created_at": "2026-12-28T00:00:00Z", "last_accessed_at": "2026-12-30T00:00:00.250000Z"},
    {"id": 7, "ref": "refs/heads/main", "key": "pion-windows-x86_64-${OLD}", "size_in_bytes": 5000000, "created_at": "2026-12-28T00:00:00Z", "last_accessed_at": "2026-12-31T00:00:00Z"},
    {"id": 8, "ref": "refs/pull/9/merge", "key": "pion-linux-x86_64-${PIN}", "size_in_bytes": 5000000, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2026-12-20T00:00:00Z"},
    {"id": 11, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${NEW}-${H1}-${H1}", "size_in_bytes": 100000000, "created_at": "2027-01-01T00:00:00Z", "last_accessed_at": "2027-01-02T07:50:00.123456Z"},
    {"id": 12, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${NEW}-${H2}-${H2}", "size_in_bytes": 100000000, "created_at": "2027-01-01T01:00:00Z", "last_accessed_at": "2027-01-02T07:30:00Z"},
    {"id": 13, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${NEW}-${H3}-${H3}", "size_in_bytes": 100000000, "created_at": "2027-01-01T02:00:00Z", "last_accessed_at": "2027-01-02T07:00:00Z"},
    {"id": 14, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${PIN}-${H4}-${H4}", "size_in_bytes": 100000000, "created_at": "2026-12-30T00:00:00Z", "last_accessed_at": "2027-01-02T04:00:00Z"},
    {"id": 15, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${PIN}-${H5}-${H5}", "size_in_bytes": 100000000, "created_at": "2026-12-29T00:00:00Z", "last_accessed_at": "2027-01-02T03:00:00Z"}
  ]},
  {"total_count": 26, "actions_caches": [
    {"id": 16, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${OLD}-${H6}-${H6}", "size_in_bytes": 100000000, "created_at": "2027-01-02T05:00:00Z", "last_accessed_at": "2027-01-02T06:00:00Z"},
    {"id": 17, "ref": "refs/heads/main", "key": "pion-cas-macos-arm64-${PIN}-mt15.0-${H1}-${H1}", "size_in_bytes": 150000000, "created_at": "2027-01-01T00:00:00Z", "last_accessed_at": "2027-01-02T07:00:00Z"},
    {"id": 18, "ref": "refs/heads/main", "key": "pion-cas-macos-arm64-${PIN}-mt15.0-${H2}-${H2}", "size_in_bytes": 150000000, "created_at": "2027-01-01T01:00:00Z", "last_accessed_at": "2027-01-02T06:30:00Z"},
    {"id": 19, "ref": "refs/heads/main", "key": "pion-cas-macos-arm64-${PIN}-mt15.0-${H3}-${H3}", "size_in_bytes": 150000000, "created_at": "2027-01-01T02:00:00Z", "last_accessed_at": "2027-01-02T06:00:00Z"},
    {"id": 20, "ref": "refs/heads/main", "key": "pion-cas-macos-arm64-${PIN}-mt15.0-${H4}-${H4}", "size_in_bytes": 150000000, "created_at": "2027-01-01T03:00:00Z", "last_accessed_at": "2027-01-02T05:59:59.900Z"},
    {"id": 21, "ref": "refs/heads/main", "key": "pion-cas-windows-${PIN}-${H1}-${H1}", "size_in_bytes": 170000000, "created_at": "2027-01-01T00:00:00Z", "last_accessed_at": "2027-01-02T07:00:00Z"},
    {"id": 22, "ref": "refs/heads/main", "key": "pion-cas-windows-${PIN}-${H2}-${H2}", "size_in_bytes": 170000000, "created_at": "2027-01-01T01:00:00Z", "last_accessed_at": "2027-01-02T06:30:00Z"},
    {"id": 23, "ref": "refs/heads/main", "key": "pion-cas-windows-${PIN}-${H3}-${H3}", "size_in_bytes": 170000000, "created_at": "2027-01-01T02:00:00Z", "last_accessed_at": "2027-01-02T06:00:00Z"},
    {"id": 24, "ref": "refs/heads/main", "key": "pion-cas-windows-${PIN}-${H4}-${H4}", "size_in_bytes": 170000000, "created_at": "2027-01-01T03:00:00Z", "last_accessed_at": "2027-01-02T05:00:00Z"},
    {"id": 25, "ref": "refs/heads/main", "key": "offlook-jsign-Windows-${PIN}", "size_in_bytes": 1871342, "created_at": "2026-12-01T00:00:00Z", "last_accessed_at": "2026-12-01T00:00:00Z"},
    {"id": 26, "ref": "refs/pull/9/merge", "key": "offlook-jsign-Windows-${PIN}", "size_in_bytes": 1871342, "created_at": "2026-12-01T00:00:00Z", "last_accessed_at": "2026-12-01T00:00:00Z"},
    {"id": 27, "ref": "refs/pull/8/merge", "key": "pion-cas-linux-x86_64-${PIN}-${H1}-${H2}", "size_in_bytes": 90000000, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2027-01-01T07:59:59Z"},
    {"id": 28, "ref": "refs/pull/8/merge", "key": "pion-cas-windows-${PIN}-${H1}-${H2}", "size_in_bytes": 90000000, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2027-01-01T08:00:00Z"}
  ]}
]
EOF

OUT="$(bash "$PRUNE" --input "$TMP/cases.json" --pin "$PIN" --macos-mt mt15.0 --now "$NOW")"
assert_contains "$OUT" "dry_run=true" "offline forces dry-run"
assert_contains "$OUT" "total=26 keep=19 delete=7 deferred=0 unrecognized=2" "exact counts"
assert_contains "$OUT" "Candidate 4 [old_toolchain]" "old linux toolchain >24h deleted"
assert_contains "$OUT" "Candidate 6 [old_toolchain]" "old macos mt tag toolchain >24h deleted"
assert_contains "$OUT" "Candidate 7 [old_toolchain]" "old windows toolchain >24h deleted"
assert_contains "$OUT" "Candidate 15 [old_cas]" "older current-pin cas beyond top3+newest deleted"
assert_contains "$OUT" "Candidate 20 [old_cas]" "excess macos cas >2h deleted"
assert_contains "$OUT" "Candidate 24 [old_cas]" "excess windows cas >2h deleted"
assert_contains "$OUT" "Candidate 27 [non_main]" "non-main recognized cas >24h deleted"
for kept_id in 1 2 3 5 8 11 12 13 14 16 17 18 19 21 22 23 25 26 28; do
  assert_not_contains "$OUT" "Candidate ${kept_id} " "id ${kept_id} must be kept"
done
ok "top-3 retention, current-pin guard, offlook-jsign & unrecognized skip, fractional timestamps, TTLs"

# 2. Single-page object input, workflow PION_SHA auto-detection, flag & ref guards
EXPECTED_PIN="$(awk '/^[[:space:]]*PION_SHA:[[:space:]]*/ { gsub(/["'\''[:space:]]/, "", $2); print $2; exit }' "$SCRIPT_DIR/../workflows/ci.yml")"
cat > "$TMP/single.json" <<EOF
{"total_count": 2, "actions_caches": [
  {"id": 51, "ref": "refs/heads/main", "key": "pion-macos-arm64-${EXPECTED_PIN}-mt15.0", "size_in_bytes": 5000000, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2026-12-20T00:00:00Z"},
  {"id": 52, "ref": "refs/heads/main", "key": "unknown-custom-v1", "size_in_bytes": 12345, "created_at": "2026-12-20T00:00:00Z", "last_accessed_at": "2026-12-20T00:00:00Z"}
]}
EOF
SINGLE_OUT="$(bash "$PRUNE" --input "$TMP/single.json" --now "$NOW")"
assert_contains "$SINGLE_OUT" "pin=${EXPECTED_PIN} macos_mt=mt15.0" "auto-detected PION_SHA and macos_mt"
assert_contains "$SINGLE_OUT" "total=2 keep=2 delete=0 deferred=0 unrecognized=1" "single page kept"
if bash "$PRUNE" --input "$TMP/single.json" --apply >/dev/null 2>&1; then
  echo "FAIL: --apply with --input must fail" >&2
  exit 1
fi
if bash "$PRUNE" --dry-run --apply >/dev/null 2>&1; then
  echo "FAIL: --dry-run with --apply must fail" >&2
  exit 1
fi
if GITHUB_REPOSITORY="AFK-surf/offlook" GITHUB_REF="refs/pull/1/merge" bash "$PRUNE" --pin "$PIN" >/dev/null 2>&1; then
  echo "FAIL: live mode on PR ref must fail" >&2
  exit 1
fi
ok "single-page object input, workflow PION_SHA/mt auto-detection, safety guards"

# 3. Fake gh shim tests: dry-run never deletes; busy defers toolchain; stale queued ignored; verify skips changed; 404 ignored
mkdir -p "$TMP/bin"
cat > "$TMP/fake_caches.json" <<EOF
[
  {"total_count": 6, "actions_caches": [
    {"id": 101, "ref": "refs/heads/main", "key": "pion-linux-x86_64-${OLD}", "size_in_bytes": 5000000, "created_at": "2026-12-28T00:00:00Z", "last_accessed_at": "2026-12-29T00:00:00Z"},
    {"id": 102, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${OLD}-${H1}-${H1}", "size_in_bytes": 100000000, "created_at": "2026-12-27T00:00:00Z", "last_accessed_at": "2026-12-28T00:00:00Z"},
    {"id": 103, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${OLD}-${H2}-${H2}", "size_in_bytes": 100000000, "created_at": "2026-12-27T00:00:00Z", "last_accessed_at": "2026-12-28T00:00:00Z"},
    {"id": 104, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${OLD}-${H3}-${H3}", "size_in_bytes": 100000000, "created_at": "2026-12-27T00:00:00Z", "last_accessed_at": "2026-12-28T00:00:00Z"},
    {"id": 105, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${OLD}-${H4}-${H4}", "size_in_bytes": 100000000, "created_at": "2026-12-27T00:00:00Z", "last_accessed_at": "2026-12-28T00:00:00Z"},
    {"id": 106, "ref": "refs/heads/main", "key": "pion-cas-linux-x86_64-${OLD}-${H5}-${H5}", "size_in_bytes": 100000000, "created_at": "2026-12-27T00:00:00Z", "last_accessed_at": "2026-12-28T00:00:00Z"}
  ]}
]
EOF
cat > "$TMP/bin/gh" <<'SHIM'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
if [ "$1" = "api" ] && [ "${2:-}" = "--paginate" ] && printf '%s' "${3:-}" | grep -q 'actions/caches?per_page='; then
  cat "$FAKE_CACHES"
elif [ "$1" = "api" ] && [ "${2:-}" = "-X" ] && [ "${3:-}" = "DELETE" ]; then
  if printf '%s' "$4" | grep -q '/102$'; then
    echo "gh: Not Found (HTTP 404)" >&2; exit 1
  fi
  echo "{}"
elif [ "$1" = "api" ] && printf '%s' "$2" | grep -q 'status=in_progress'; then
  if [ "${FAKE_BUSY:-0}" = "1" ]; then
    echo '{"workflow_runs":[{"id":999,"created_at":"2027-01-02T07:55:00Z","updated_at":"2027-01-02T07:55:00Z"}]}'
  else
    echo '{"workflow_runs":[]}'
  fi
elif [ "$1" = "api" ] && printf '%s' "$2" | grep -q 'status=queued'; then
  if [ "${FAKE_STALE_QUEUED:-0}" = "1" ]; then
    echo '{"workflow_runs":[{"id":888,"created_at":"2026-12-30T00:00:00Z","updated_at":"2026-12-30T00:00:00Z"}]}'
  elif [ "${FAKE_FRESH_QUEUED:-0}" = "1" ]; then
    echo '{"workflow_runs":[{"id":777,"created_at":"2027-01-02T07:50:00Z","updated_at":"2027-01-02T07:50:00Z"}]}'
  else
    echo '{"workflow_runs":[]}'
  fi
elif [ "$1" = "api" ] && [ "${2:-}" = "--paginate" ] && printf '%s' "${3:-}" | grep -q 'actions/caches?ref='; then
  if printf '%s' "$3" | grep -q "pion-linux-x86_64-${OLD}"; then
    echo '[{"total_count":1,"actions_caches":[{"id":101,"ref":"refs/heads/main","key":"pion-linux-x86_64-'"$OLD"'","size_in_bytes":5000000,"created_at":"2026-12-28T00:00:00Z","last_accessed_at":"2026-12-29T00:00:00Z"}]}]'
  elif printf '%s' "$3" | grep -q "$H2"; then
    # Simulate cache touched concurrently -> must skip delete
    echo '[{"total_count":1,"actions_caches":[{"id":103,"ref":"refs/heads/main","key":"pion-cas-linux-x86_64-'"$OLD"'-'"$H2"'-'"$H2"'","size_in_bytes":100000000,"created_at":"2026-12-27T00:00:00Z","last_accessed_at":"2027-01-02T07:59:00Z"}]}]'
  else
    echo '[{"total_count":1,"actions_caches":[{"id":102,"ref":"refs/heads/main","key":"pion-cas-linux-x86_64-'"$OLD"'-'"$H1"'-'"$H1"'","size_in_bytes":100000000,"created_at":"2026-12-27T00:00:00Z","last_accessed_at":"2026-12-28T00:00:00Z"}]}]'
  fi
else
  echo "unexpected gh call: $*" >&2; exit 2
fi
SHIM
chmod +x "$TMP/bin/gh"

: > "$TMP/gh.log"
DRY_OUT="$(PATH="$TMP/bin:$PATH" FAKE_LOG="$TMP/gh.log" FAKE_CACHES="$TMP/fake_caches.json" OLD="$OLD" H1="$H1" H2="$H2" \
  DRY_RUN=false bash "$PRUNE" --dry-run --pin "$PIN" --macos-mt mt15.0 --now "$NOW")"
assert_contains "$DRY_OUT" "dry_run=true" "--dry-run overrides DRY_RUN=false"
assert_not_contains "$(cat "$TMP/gh.log")" "-X DELETE" "dry-run must never issue DELETE"
ok "dry-run never sends DELETE"

: > "$TMP/gh.log"
APPLY_OUT="$(PATH="$TMP/bin:$PATH" FAKE_LOG="$TMP/gh.log" FAKE_CACHES="$TMP/fake_caches.json" FAKE_BUSY=1 OLD="$OLD" H1="$H1" H2="$H2" \
  GITHUB_REPOSITORY="AFK-surf/offlook" GITHUB_REF="refs/heads/main" GITHUB_RUN_ID="1" \
  DRY_RUN=false bash "$PRUNE" --pin "$PIN" --macos-mt mt15.0 --now "$NOW")"
assert_contains "$APPLY_OUT" "deferred=1" "busy run defers old toolchain"
assert_contains "$APPLY_OUT" "Already removed 102" "404 on DELETE is ignored"
assert_contains "$APPLY_OUT" "Cache 103 changed or vanished, skipping" "modified cache skipped"
assert_not_contains "$(cat "$TMP/gh.log")" "/101" "deferred toolchain not deleted"
assert_not_contains "$(cat "$TMP/gh.log")" "/103" "modified cache not deleted"
ok "busy deferral, pre-delete verification, and 404 handling"

: > "$TMP/gh.log"
FRESH_Q_OUT="$(PATH="$TMP/bin:$PATH" FAKE_LOG="$TMP/gh.log" FAKE_CACHES="$TMP/fake_caches.json" FAKE_FRESH_QUEUED=1 OLD="$OLD" H1="$H1" H2="$H2" \
  GITHUB_REPOSITORY="AFK-surf/offlook" GITHUB_REF="refs/heads/main" GITHUB_RUN_ID="1" \
  DRY_RUN=false bash "$PRUNE" --pin "$PIN" --macos-mt mt15.0 --now "$NOW")"
assert_contains "$FRESH_Q_OUT" "deferred=1" "fresh queued run defers old toolchain"
assert_not_contains "$(cat "$TMP/gh.log")" "/101" "toolchain deferred under fresh queued run"
ok "fresh queued run defers toolchain deletion"

: > "$TMP/gh.log"
STALE_Q_OUT="$(PATH="$TMP/bin:$PATH" FAKE_LOG="$TMP/gh.log" FAKE_CACHES="$TMP/fake_caches.json" FAKE_STALE_QUEUED=1 OLD="$OLD" H1="$H1" H2="$H2" \
  GITHUB_REPOSITORY="AFK-surf/offlook" GITHUB_REF="refs/heads/main" GITHUB_RUN_ID="1" \
  DRY_RUN=false bash "$PRUNE" --pin "$PIN" --macos-mt mt15.0 --now "$NOW")"
assert_contains "$STALE_Q_OUT" "deferred=0" "stale queued run (>24h) does not defer toolchain"
assert_contains "$STALE_Q_OUT" "Removed 101 [old_toolchain]" "old toolchain deleted when only stale queued run exists"
ok "stale queued run ignored for toolchain deferral"

echo "PASS: ${PASS} test groups"
