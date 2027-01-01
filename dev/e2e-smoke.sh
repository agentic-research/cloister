#!/usr/bin/env bash
# e2e-smoke.sh — a tool call from curl to leyline, and one to mache, through
#                the gateway in dev mode.
#
# Chain:
#   curl ──MCP──▶ cloister :8787 ──HTTP──▶ leyline :8384
#
# cloister runs under `wrangler dev`, which reaches each peer at a URL
# (LLO_MCP_URL, MACHE_MCP_URL) over TCP. A gateway that workerd serves dials
# each through its binding instead (ADR-0075 §14). What is verified is
# dispatch, not authorization: no authority is set, so the lease gate is off,
# and leyline asks its caller for no token.
#
# The gateway is the one of the checkout this script is in, serving what its
# cluster.toml declares now (ADR-0090 §4). leyline is the
# program LEYLINE names, or else the debug build of a ley-line-open checkout
# beside this one. mache is the one MACHE names, or else the one on PATH.
#
# Exit codes:
#   0  all assertions passed
#   1  any assertion failed; logs left at /tmp/cloister-e2e/*.log

set -euo pipefail

LLO_PORT="${LLO_PORT:-18384}"
CLST_PORT="${CLST_PORT:-18787}"
MACHE_PORT="${MACHE_PORT:-17532}"
WORK="${WORK:-/tmp/cloister-e2e}"
CLOISTER_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LEYLINE="${LEYLINE:-$CLOISTER_DIR/../ley-line-open/rs/target/debug/leyline}"
MACHE="${MACHE:-$(command -v mache 2>/dev/null || echo "${HOME}/.local/bin/mache")}"

# ── Setup ─────────────────────────────────────────────────────────────────

# Kill any stragglers from a previous failed run. Wrangler dev spawns a
# separate workerd subprocess that can outlive its parent, holding the port.
pkill -f "wrangler dev --port $CLST_PORT" 2>/dev/null || true
pkill -f "workerd serve.*$CLST_PORT" 2>/dev/null || true
pkill -f "mache serve --http localhost:$MACHE_PORT" 2>/dev/null || true
sleep 1

rm -rf "$WORK"
mkdir -p "$WORK"

if [[ ! -x "$LEYLINE" ]]; then
  echo "FAIL: leyline binary not found at $LEYLINE" >&2
  echo "  build it (task build) in a ley-line-open checkout beside this one, or name one: LEYLINE=/path/to/leyline" >&2
  exit 1
fi

if [[ ! -x "$MACHE" ]]; then
  echo "FAIL: mache binary not found at $MACHE" >&2
  echo "  install it (task build && task install) from a mache checkout, or name one: MACHE=/path/to/mache" >&2
  exit 1
fi

# wrangler bundles the declaration `cloister cluster generate` wrote,
# gateway/gateway.json, so one that is not what cluster.toml renders now would
# have this test another gateway than the one declared.
node --input-type=module -e '
  const { declarationDrift } = await import(process.argv[1]);
  const stale = await declarationDrift(process.argv[2]);
  if (stale !== null) {
    console.error("FAIL: " + stale);
    process.exitCode = 1;
  }
' "$CLOISTER_DIR/cli/lib/cluster/generate.mjs" "$CLOISTER_DIR" || exit 1

# ── Start backends ────────────────────────────────────────────────────────

echo "→ starting leyline daemon on :$LLO_PORT"
# --mcp-no-auth: the daemon defaults to an ADR-0022 shared-secret gate, reading
# a 32-byte token from the platform data dir and rejecting anything without
# `x-leyline-token`. Nothing gives the gateway that token: the vault sends a
# backend's over TLS alone, which the daemon does not speak
# (GETTING-STARTED.md §6c).
#
# So in this dev-mode harness the gate is relaxed on the DAEMON side rather than
# a credential being smuggled into a Worker — which is the flag's documented
# purpose ("pre-provisioned containers / CI smokes where no token file is
# mounted"). The daemon logs a warning at startup. Without it every upstream call
# here returns HTTP 401 and all lsp_*/lifecycle discovery silently yields zero
# tools.
"$LEYLINE" daemon \
  --arena   "$WORK/test.arena" \
  --control "$WORK/test.ctrl" \
  --mcp-port "$LLO_PORT" \
  --mcp-no-auth \
  --timeout 120s \
  > "$WORK/llo.log" 2>&1 &
LLO_PID=$!

# Tiny synthetic project for mache to ingest. Source files give the graph
# something to find and the test something concrete to assert against.
echo "→ preparing mache test corpus at $WORK/mache-src"
mkdir -p "$WORK/mache-src"
cat > "$WORK/mache-src/main.go" <<'GO'
package main

func main() { greet() }
func greet() { print("hi") }
GO

echo "→ starting mache MCP server on localhost:$MACHE_PORT"
# `--path` pins mache to one project, as cluster.compose.yaml runs it. Without
# it mache asks the connecting client for its roots. cloister answers that
# request from what a client declared on `initialize`, and this script's
# client, like most plain HTTP clients, declares none. A newer mache treats
# an empty answer as an error, where v0.19.0 fell back to a default.
"$MACHE" serve --http "localhost:$MACHE_PORT" --path "$WORK/mache-src" \
  > "$WORK/mache.log" 2>&1 &
MACHE_PID=$!

echo "→ starting cloister wrangler dev on :$CLST_PORT"
# The settings every launch of the gateway's Worker gives wrangler, read from
# where they are written. It binds the files it is named, each as written, and
# none of the variables of its own process (ENV_FILE_SETTINGS,
# wrangler-env-files.mjs), and its port answers as the Worker alone, unless
# this shell says otherwise (explorerSettings, wrangler-explorer.mjs).
WRANGLER_SETTINGS=()
while IFS= read -r setting; do WRANGLER_SETTINGS+=("$setting"); done < <(
  node --input-type=module -e '
    const { ENV_FILE_SETTINGS } = await import(process.argv[1] + "/wrangler-env-files.mjs");
    const { explorerSettings } = await import(process.argv[1] + "/wrangler-explorer.mjs");
    const settings = { ...explorerSettings(process.env), ...ENV_FILE_SETTINGS };
    for (const [name, value] of Object.entries(settings)) console.log(name + "=" + value);
  ' "$CLOISTER_DIR/cli/lib/dev"
)
if [[ ${#WRANGLER_SETTINGS[@]} -eq 0 ]]; then
  echo "✗ could not read wrangler's settings from $CLOISTER_DIR/cli/lib/dev"
  exit 1
fi
# The config wrangler is named, read from where it is written
# (checkoutWranglerConfig, cli/lib/dev/wrangler-config.mjs) before the
# subshell below changes directory: named none, wrangler reads one it finds
# from the directory it runs in, or from one above it.
WRANGLER_CONFIG="$(node --input-type=module -e '
  const { checkoutWranglerConfig } = await import(process.argv[1]);
  console.log(checkoutWranglerConfig(process.argv[2]));
' "$CLOISTER_DIR/cli/lib/dev/wrangler-config.mjs" "$CLOISTER_DIR")" || WRANGLER_CONFIG=""
if [[ -z "$WRANGLER_CONFIG" ]]; then
  echo "✗ could not read the checkout's wrangler config from $CLOISTER_DIR/cli/lib/dev/wrangler-config.mjs"
  exit 1
fi
# wrangler is named one file, empty, so it binds no file of the checkout
# (.dev.vars, .env, .env.local): the posture is the one stated below.
: > "$WORK/gateway.env"
(
  cd "$CLOISTER_DIR"
  # `--var key:value` overrides [vars] from wrangler.toml and every file it
  # binds. Plain env vars are silently ignored by wrangler dev.
  # Establish the dev-mode gate posture this script's header claims, rather
  # than inheriting whatever the developer's .env.local happens to hold.
  #
  # resolveLeaseGate (src/routes/lease-gate.ts, ADR-0053) has exactly ONE
  # "off" state: CLOISTER_MODE=dev AND no authority. Every other combination
  # enforces — including "no authority at all", which enforces and then fails
  # closed at resolveCABundle with -32005 "CA bundle unavailable".
  #
  # So clearing INTERLACE_ROOT_PUBKEY alone is NOT enough, and omitting both
  # is worst of all. Without both vars set here, this script dies at the first
  # tools/list on any machine whose .env.local sets a pubkey — which is every
  # machine that has run `task dev:setup`. The gate is behaving correctly;
  # the script was simply not declaring which posture it wanted.
  env "${WRANGLER_SETTINGS[@]}" pnpm exec wrangler dev \
    --port "$CLST_PORT" \
    --config "$WRANGLER_CONFIG" \
    --env-file "$WORK/gateway.env" \
    --local \
    --var "CLOISTER_MODE:dev" \
    --var "INTERLACE_ROOT_PUBKEY:" \
    --var "DEV_CA_MASTER:" \
    --var "LLO_MCP_URL:http://127.0.0.1:$LLO_PORT/mcp" \
    --var "MACHE_MCP_URL:http://127.0.0.1:$MACHE_PORT/mcp" \
    > "$WORK/clst.log" 2>&1
) &
CLST_PID=$!

# Run from the trap below, which ShellCheck does not follow, so it reads the
# function as unreachable (SC2317) and, from ShellCheck 0.11.0, as never
# invoked (SC2329).
# shellcheck disable=SC2317,SC2329
cleanup() {
  kill "$CLST_PID" "$LLO_PID" "$MACHE_PID" 2>/dev/null || true
  # workerd subprocess can outlive `pnpm exec wrangler dev` if SIGTERM races.
  pkill -f "workerd serve.*$CLST_PORT" 2>/dev/null || true
  pkill -f "wrangler dev --port $CLST_PORT" 2>/dev/null || true
  pkill -f "mache serve --http localhost:$MACHE_PORT" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Wait up to 30s for all three endpoints. mache uses Streamable HTTP and
# requires an MCP `initialize` to mint a session-id before any other method
# (including `ping`) is accepted; checking that any HTTP response comes back
# is enough as the readiness signal.
echo -n "→ waiting for backends "
for i in $(seq 1 30); do
  if curl -sS --max-time 1 "http://127.0.0.1:$CLST_PORT/health" >/dev/null 2>&1 \
     && curl -sS --max-time 1 -X POST "http://127.0.0.1:$LLO_PORT/mcp" \
        -H 'Content-Type: application/json' \
        -d '{"jsonrpc":"2.0","id":0,"method":"ping"}' >/dev/null 2>&1 \
     && curl -sS --max-time 1 -o /dev/null -w '%{http_code}' \
        -X POST "http://127.0.0.1:$MACHE_PORT/mcp" \
        -H 'Content-Type: application/json' \
        -H 'Accept: application/json, text/event-stream' \
        -d '{"jsonrpc":"2.0","id":0,"method":"ping"}' 2>/dev/null \
        | grep -qE '^[0-9]'; then
    echo " ready ($i s)"
    break
  fi
  echo -n "."
  sleep 1
  if [[ $i -eq 30 ]]; then
    echo
    echo "FAIL: backends did not become ready in 30s" >&2
    for L in llo clst mache; do echo "--- $L.log (last 30) ---" >&2; tail -n 30 "$WORK/$L.log" >&2 2>/dev/null || true; done
    exit 1
  fi
done

# ── Assertions ────────────────────────────────────────────────────────────

PASS=0
FAIL=0

# ── Known failures ────────────────────────────────────────────────────────
#
# Assertions that are EXPECTED to fail today because of a tracked defect, so
# this script can gate CI before every defect it finds is fixed.
#
# Each entry is a substring matched against the assertion label, and each must
# name its bead. The exit logic enforces two rules that keep this list honest:
#
#   1. An unexpected failure (not matching any entry) fails the run. Otherwise
#      the list would mask regressions.
#   2. An entry that PASSES fails the run. Otherwise a fixed defect leaves a
#      stale entry behind and the list only ever grows — which is how an
#      allowlist becomes permanent. Shrinking it is mandatory, not optional.
#
# Delete an entry the moment its bead closes; rule 2 will remind you.
# Assertions known to fail, each with the bead that owns the defect. Two rules
# make the list self-retiring: an unlisted failure fails the run, and a LISTED
# assertion that PASSES also fails the run — so a fixed defect cannot sit here
# quietly reading as still-broken.
#
# Emptied 2026-07-28: ley-line-open v0.11.3 fixed the Streamable HTTP session
# lifecycle (cloister-af794d), and all 18 mache_* tools now advertise and
# round-trip. The empty list is the strict state — every assertion must pass.
KNOWN_FAILING=()

UNEXPECTED=0
STALE_KNOWN=()

is_known_failing() {
  local label="$1" entry
  for entry in "${KNOWN_FAILING[@]}"; do
    [[ "$label" == *"$entry"* ]] && return 0
  done
  return 1
}

fail() {
  if is_known_failing "$1"; then
    echo "  ⊘ $1  [known: see KNOWN_FAILING]"
  else
    echo "  ✗ $1"
    UNEXPECTED=$((UNEXPECTED+1))
  fi
  FAIL=$((FAIL+1))
}

pass() {
  echo "  ✓ $1"
  PASS=$((PASS+1))
  if is_known_failing "$1"; then
    STALE_KNOWN+=("$1")
  fi
}

post_mcp() {
  local port="$1" body="$2" timeout="${3:-5}"
  curl -sS --max-time "$timeout" -X POST "http://127.0.0.1:$port/mcp" \
    -H 'Content-Type: application/json' \
    -d "$body"
}

echo
echo "── tools/list aggregates bead_* + lsp_* + lifecycle + mache_* ───────"
LIST=$(post_mcp "$CLST_PORT" '{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
COUNT=$(echo "$LIST" | python3 -c "import json,sys; print(len(json.load(sys.stdin)['result']['tools']))")
NAMES=$(echo "$LIST" | python3 -c "import json,sys; print(' '.join(t['name'] for t in json.load(sys.stdin)['result']['tools']))")

# Per-family counts, not a bare total. A `>= 25` threshold is satisfied by the
# statically-declared bead_* tools alone, so it passed green on 2026-07-28 while
# EVERY dynamically-discovered tool (lsp_*, mache_*, and the lifecycle trio) was
# absent because both upstreams were failing. A threshold that cannot tell
# "discovered" from "did not discover" reports success for the one condition
# this script exists to catch.
assert_family() {
  local label="$1" pattern="$2" want="$3" got
  got=$(echo " $NAMES " | tr ' ' '\n' | grep -cE "$pattern" || true)
  if [[ "$got" -ge "$want" ]]; then pass "tools/list has $got $label tool(s)"
  else fail "tools/list has $got $label tool(s), want >= $want — upstream discovery likely failed"; fi
}

pass "tools/list returned $COUNT tools total"
assert_family "bead_*"    '^bead_'                     6   # static, DO-backed
assert_family "lsp_*"     '^lsp_'                      5   # discovered from ley-line-open
assert_family "lifecycle" '^(reparse|enrich|status)$'  3   # discovered from ley-line-open
assert_family "mache_*"   '^mache_'                    3   # discovered from mache

for required in bead_create lsp_hover lsp_diagnostics reparse status mache_get_overview mache_find_callers mache_search; do
  if echo " $NAMES " | grep -q " $required "; then
    pass "tools/list includes $required"
  else
    fail "tools/list missing $required"
  fi
done

echo
echo "── tools/call status (success path) ────────────────────────────────"
STATUS=$(post_mcp "$CLST_PORT" \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"status","arguments":{}}}')
# MCP wraps the inner op response in {result: {content: [{type, text}]}}.
# `text` is itself stringified JSON for our ops; double-parse to read fields.
# A tool's own failure is a result too, with isError set (MCP CallToolResult).
PHASE=$(echo "$STATUS" | python3 -c "
import json, sys
r = json.load(sys.stdin)
if 'result' not in r:
    print('MISSING'); sys.exit(0)
if r['result'].get('isError'):
    print('TOOL_ERROR'); sys.exit(0)
text = r['result'].get('content', [{}])[0].get('text', '{}')
try:
    inner = json.loads(text)
    print(inner.get('phase', 'MISSING'))
except Exception:
    print('PARSE_ERROR')
")
if [[ "$PHASE" == "ready" ]]; then pass "status reports phase: ready"
else fail "status phase = '$PHASE' (raw: $STATUS)"; fi

echo
echo "── tools/call lsp_hover on empty db (the tool's own failure) ──────────"
# MCP has the model read a tool's own failure, so it is the tool's result with
# isError set, passed on as LLO wrote it, not a JSON-RPC error.
LSP=$(post_mcp "$CLST_PORT" \
  '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"lsp_hover","arguments":{"file":"/tmp/no.rs","line":1,"col":1}}}')
IS_ERROR=$(echo "$LSP" | python3 -c "import json,sys; r=json.load(sys.stdin); print('yes' if r.get('result',{}).get('isError') is True else 'no')")
if [[ "$IS_ERROR" == "yes" ]]; then pass "lsp_hover → a result with isError (LLO's own failure)"
else fail "lsp_hover did not pass isError on (got: $LSP)"; fi

echo
echo "── PostToolUse-shaped reparse on a single file ──────────────────────"
SRC="$WORK/src"
mkdir -p "$SRC"
cat > "$SRC/a.go" <<'GO'
package m

func A() {}
GO

# First reparse (cold) populates _file_index for the source dir.
COLD=$(post_mcp "$CLST_PORT" \
  "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"reparse\",\"arguments\":{\"source\":\"$SRC\"}}}")
COLD_OK=$(echo "$COLD" | python3 -c "
import json, sys
r = json.load(sys.stdin)
if r.get('result', {}).get('isError'):
    print('tool_error'); sys.exit(0)
text = r.get('result', {}).get('content', [{}])[0].get('text', '{}')
try:
    inner = json.loads(text)
    print('yes' if inner.get('ok') else 'no')
except Exception:
    print('parse_error')
")
if [[ "$COLD_OK" == "yes" ]]; then pass "cold reparse populated _file_index"
else fail "cold reparse failed (raw: $COLD)"; fi

# Edit, then reparse with single-file source (the hook shape).
sleep 0.1  # mtime bump
cat > "$SRC/a.go" <<'GO'
package m

func A() { /* edited */ }
GO

REPARSE=$(post_mcp "$CLST_PORT" \
  "{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/call\",\"params\":{\"name\":\"reparse\",\"arguments\":{\"source\":\"$SRC/a.go\"}}}")
PARSED=$(echo "$REPARSE" | python3 -c "
import json, sys
r = json.load(sys.stdin)
if 'result' not in r:
    print('NO_RESULT'); sys.exit(0)
if r['result'].get('isError'):
    print('TOOL_ERROR'); sys.exit(0)
text = r['result'].get('content', [{}])[0].get('text', '{}')
try:
    inner = json.loads(text)
    print(inner.get('parsed', 'MISSING'))
except Exception:
    print('PARSE_ERROR')
")
if [[ "$PARSED" == "1" ]]; then pass "reparse {source: <file>} auto-rewrites and parses 1 file"
else fail "single-file reparse parsed=$PARSED (raw: $REPARSE)"; fi

echo
echo "── tools/call mache_list_directory through dynamic backend ──────────"
# Drives the full chain ADR-0006 commits to: cloister sees mache_list_directory
# (Derived from upstream tools/list), strips the "mache_" prefix, and forwards
# list_directory with the captured Mcp-Session-Id. mache is pinned to one
# project with `--path` (see where it is started), so it has no need to ask
# for roots. The 30s timeout is headroom for a cold first call.
MACHE_OUT=$(post_mcp "$CLST_PORT" \
  '{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"mache_list_directory","arguments":{"path":"/"}}}' \
  30)
MACHE_OK=$(echo "$MACHE_OUT" | python3 -c "
import json, sys
r = json.load(sys.stdin)
if 'error' in r:
    print('ERROR:' + json.dumps(r['error']))
elif 'result' in r and r['result'].get('isError'):
    print('TOOL_ERROR:' + json.dumps(r['result']['content']))
elif 'result' in r and r['result'].get('content'):
    text = r['result']['content'][0].get('text', '')
    print('OK' if text else 'EMPTY')
else:
    print('NO_RESULT')
")
if [[ "$MACHE_OK" == "OK" ]]; then pass "mache_list_directory round-trips through cloister with stripPrefix + session-id"
else fail "mache_list_directory failed: $MACHE_OK (raw: $MACHE_OUT)"; fi

echo
echo "── unknown tool returns -32602 ──────────────────────────────────────"
UNK=$(post_mcp "$CLST_PORT" \
  '{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"does_not_exist","arguments":{}}}')
UNK_CODE=$(echo "$UNK" | python3 -c "import json,sys; r=json.load(sys.stdin); print(r.get('error',{}).get('code',''))")
if [[ "$UNK_CODE" == "-32602" ]]; then pass "unknown tool → -32602"
else fail "unknown tool got: $UNK"; fi

# ── Summary ───────────────────────────────────────────────────────────────

echo
echo "──────────────────────────────────────────────────────────────────────"
echo "  $PASS passed, $FAIL failed"
echo "──────────────────────────────────────────────────────────────────────"

KNOWN=$(( FAIL - UNEXPECTED ))
[[ "$KNOWN" -gt 0 ]] && echo "  ($KNOWN known failure(s) tolerated — see KNOWN_FAILING)"

dump_logs() {
  echo
  echo "Last 20 lines of LLO log:";      tail -n 20 "$WORK/llo.log"   2>/dev/null || true
  echo
  echo "Last 20 lines of mache log:";    tail -n 20 "$WORK/mache.log" 2>/dev/null || true
  echo
  echo "Last 20 lines of cloister log:"; tail -n 20 "$WORK/clst.log"  2>/dev/null || true
}

# Rule 2 before rule 1: a fixed defect must not leave a stale entry behind.
if [[ "${#STALE_KNOWN[@]}" -gt 0 ]]; then
  echo
  echo "FAIL: ${#STALE_KNOWN[@]} assertion(s) are listed in KNOWN_FAILING but PASSED:"
  printf '  - %s\n' "${STALE_KNOWN[@]}"
  echo
  echo "The defect is fixed. Remove the matching KNOWN_FAILING entry (and close"
  echo "its bead) so the list keeps shrinking instead of masking future breaks."
  exit 1
fi

if [[ "$UNEXPECTED" -gt 0 ]]; then
  echo
  echo "FAIL: $UNEXPECTED unexpected failure(s) — not covered by KNOWN_FAILING."
  dump_logs
  exit 1
fi

# Known failures still dump logs: green exit, but the evidence stays visible so
# a tolerated defect does not become an invisible one.
[[ "$FAIL" -gt 0 ]] && dump_logs

exit 0
