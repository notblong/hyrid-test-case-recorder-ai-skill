#!/usr/bin/env bash
# End-to-end test: runs the demo specs headless, simulates the human login over CDP,
# and checks that each failure is classified correctly.
set -u
cd "$(dirname "$0")/.."
RUN=skills/hybrid-test-recorder/scripts/run.mjs
OUT=test-output; rm -rf "$OUT"; mkdir -p "$OUT"
node examples/demo-app/server.mjs > "$OUT/server.log" 2>&1 & SERVER=$!
trap 'kill $SERVER 2>/dev/null' EXIT
sleep 1
fail=0
check() { # spec expected_exit expected_text
  local spec=$1 want_exit=$2 want=$3 log="$OUT/$1.log"
  node $RUN examples/demo-app/$spec.yaml --headless --cdp-port 9444 --out "$OUT/$spec" > "$log" 2>&1 & local pid=$!
  for _ in $(seq 1 40); do grep -q '\[\[MANUAL' "$log" && break; sleep 0.5; done
  node test/fake-human-login.mjs
  wait $pid; local code=$?
  if [ "$code" = "$want_exit" ] && grep -q "$want" "$log"; then echo "ok   $spec ($want)"; else echo "FAIL $spec: exit=$code, expected '$want'"; cat "$log"; fail=1; fi
}
check pass 0 'RESULT PASS'
check api-failure 1 'cause: NETWORK'
check js-error 1 'cause: JAVASCRIPT'
check test-mismatch 1 'cause: TEST'
if ! ls "$OUT"/*/report.md >/dev/null 2>&1; then echo "FAIL no reports produced"; fail=1; elif grep -q "password=x" "$OUT"/*/report.md; then echo "FAIL secret leaked into report"; fail=1; else echo "ok   secrets redacted"; fi
node test/check-sync.mjs || fail=1
exit $fail
