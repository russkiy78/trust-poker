#!/usr/bin/env bash
# SPDX-License-Identifier: MIT OR Apache-2.0
# Lists the scenario IDs of docs/PROTOCOL.md section 15 that have no test named
# `test_<ID>_...` under contracts/test, and IDs with more than one such test
# (docs/ARCHITECTURE.md section 9: exactly one test per scenario). A row whose stage is
# `—` is a removed scenario: it needs no test, and a test that still carries its ID fails.
#
#   script/check-scenarios.sh            report; exit 1 if any ID is missing or duplicated
#   script/check-scenarios.sh <stage>    exit 1 only for missing IDs of stages <= <stage>
#
# PROTOCOL_MD and SCENARIO_TEST_DIR override the matrix and the test tree
# (script/check-scenarios.test.sh runs the script on fixtures).
set -euo pipefail

CONTRACTS="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROTOCOL="${PROTOCOL_MD:-$CONTRACTS/../docs/PROTOCOL.md}"
TESTS="${SCENARIO_TEST_DIR:-$CONTRACTS/test}"
MAX_STAGE="${1:-999}"

# Rows of the section 15 tables: "| ID | ... | stage |".
rows="$(awk '/^## 15\./{on=1; next} /^## /{on=0} on && /^\| [A-Z][0-9]+ \|/' "$PROTOCOL")"
if [[ -z "$rows" ]]; then
  echo "check-scenarios: no scenario rows found in $PROTOCOL" >&2
  exit 2
fi

names="$(grep -rhoE 'function test_[A-Z][0-9]+_[A-Za-z0-9_]*' "$TESTS" | sed 's/function //' || true)"

total=0
covered=0
removed=0
fail=0
missing_list=""
while IFS= read -r row; do
  id="$(echo "$row" | awk -F'|' '{gsub(/ /, "", $2); print $2}')"
  stage="$(echo "$row" | awk -F'|' '{gsub(/ /, "", $(NF-1)); print $(NF-1)}')"
  n="$(echo "$names" | grep -cE "^test_${id}_" || true)"
  if [[ "$stage" == "—" ]]; then
    removed=$((removed + 1))
    if [[ "$n" -gt 0 ]]; then
      echo "removed: $id still has $n test(s)"
      fail=1
    fi
    continue
  fi
  total=$((total + 1))
  if [[ "$n" -eq 0 ]]; then
    missing_list+="  $id (stage $stage)"$'\n'
    if [[ "$stage" =~ ^[0-9]+$ ]] && (( stage <= MAX_STAGE )); then fail=1; fi
  else
    covered=$((covered + 1))
    if [[ "$n" -gt 1 ]]; then
      echo "duplicate: $id has $n tests"
      fail=1
    fi
  fi
done <<< "$rows"

echo "scenarios: $covered of $total covered ($removed removed)"
if [[ -n "$missing_list" ]]; then
  echo "missing:"
  printf '%s' "$missing_list"
fi
exit "$fail"
