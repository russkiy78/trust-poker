#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Self-test of script/check-scenarios.sh on fixture matrices and test trees: covered, missing,
# duplicated and removed scenarios, and regression tests outside the scenario namespace.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECK="$HERE/check-scenarios.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0

# matrix <rows...>: a section 15 with the given "ID stage" pairs.
matrix() {
  {
    echo "## 15. Scenarios"
    echo
    echo "| ID | Scenario | Expected | Stage |"
    echo "|---|---|---|---|"
    local pair id stage
    for pair in "$@"; do
      read -r id stage <<< "$pair"
      echo "| $id | scenario | result | $stage |"
    done
    echo
    echo "## 16. Changelog"
    echo
    echo "| Z9 | outside section 15 | — | 1 |"
  } > "$WORK/PROTOCOL.md"
}

# tests <names...>: one Solidity file with the given test functions.
tests() {
  rm -rf "$WORK/test"
  mkdir -p "$WORK/test"
  {
    echo "contract T {"
    for name in "$@"; do echo "    function $name() public {}"; done
    echo "}"
  } > "$WORK/test/T.t.sol"
}

# expect <name> <exit code> <grep pattern or ""> [stage]
expect() {
  local name="$1" want="$2" pattern="$3" got out
  shift 3
  set +e
  out="$(PROTOCOL_MD="$WORK/PROTOCOL.md" SCENARIO_TEST_DIR="$WORK/test" bash "$CHECK" "$@" 2>&1)"
  got=$?
  set -e
  if [[ "$got" -ne "$want" ]]; then
    echo "FAIL $name: exit $got, expected $want"$'\n'"$out"
    failures=$((failures + 1))
  elif [[ -n "$pattern" ]] && ! grep -qE "$pattern" <<< "$out"; then
    echo "FAIL $name: output lacks /$pattern/"$'\n'"$out"
    failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

matrix "A1 3" "B2 5"
tests test_A1_one test_B2_two
expect "all covered" 0 "scenarios: 2 of 2 covered \(0 removed\)"

tests test_A1_one test_A1_again test_B2_two
expect "duplicate fails" 1 "duplicate: A1 has 2 tests"
expect "duplicate fails at any stage" 1 "duplicate: A1" 1

tests test_A1_one
expect "missing fails" 1 "B2 \(stage 5\)"
expect "missing beyond the stage passes" 0 "B2 \(stage 5\)" 4

tests test_A1_one test_review3_B2_finding test_B2x_notAnId
expect "other namespaces do not cover a scenario" 1 "B2 \(stage 5\)"

matrix "A1 3" "B2 —"
tests test_A1_one
expect "removed row needs no test" 0 "scenarios: 1 of 1 covered \(1 removed\)"

tests test_A1_one test_B2_stale
expect "removed row with a test fails" 1 "removed: B2 still has 1 test"

tests test_A1_one test_Z9_outside
expect "rows outside section 15 are ignored" 0 "1 of 1 covered"

if [[ "$failures" -gt 0 ]]; then
  echo "check-scenarios self-test: $failures failure(s)"
  exit 1
fi
echo "check-scenarios self-test: passed"
