#!/usr/bin/env bash
# What ley-line-open's daemon does in a container (a measurement, not merged).
set -uo pipefail
IMG=ghcr.io/agentic-research/ley-line-open@sha256:5f6d824c6bcd5cf257ab2c28dea7034d5fb0c09c452d48edd392ca03bb0eef09
WORK=$(mktemp -d)
ME="$(id -u):$(id -g)"
docker pull -q "$IMG"
docker image inspect "$IMG" --format '{{json .Config.User}} {{json .Config.Env}} {{json .Config.Entrypoint}} {{json .Config.Cmd}} {{json .Config.Volumes}}'

ask() { # ask <port> <method> <params>
  curl -sS --max-time 60 -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\",\"params\":$3}" "http://127.0.0.1:$1/mcp"
}
listens() { # listens <port>: the seconds until it answers, or that it never did
  local start; start=$(date +%s%N)
  for _ in $(seq 1 600); do
    if ask "$1" ping '{}' >/dev/null 2>&1; then echo "answers after $(( ($(date +%s%N) - start) / 1000000 )) ms"; return 0; fi
    sleep 0.1
  done
  echo "no answer in 60 s"; return 1
}
state() { docker inspect "$1" --format 'state: {{.State.Status}} exit {{.State.ExitCode}} oom {{.State.OOMKilled}}'; }

run() { # run <name> <port> <workspace> <docker args...> -- <daemon args...>
  local name=$1 port=$2 ws=$3; shift 3
  local before=()
  while [ "$1" != -- ]; do before+=("$1"); shift; done; shift
  docker run -d --name "$name" -p "127.0.0.1:$port:8384" -v "$ws:/work" "${before[@]}" "$IMG" \
    daemon --source /work --mcp-port 8384 --mcp-bind 0.0.0.0 --mcp-allow-public --mcp-no-auth "$@" >/dev/null || exit 1
}

small() { mkdir -p "$1"; chmod 0700 "$1"; printf 'package greet\n\n// Greet says hello.\nfunc Greet() string { return "hello" }\n' > "$1/greet.go"; }

echo "=== A. as the workspace's owner ($ME), a workspace of mode 0700"
small "$WORK/a"; run case-a 18384 "$WORK/a" --user "$ME" --
listens 18384; state case-a
ask 18384 initialize '{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"measure","version":"0"}}'; echo
ask 18384 tools/list '{}' | python3 -c 'import json,sys; t=json.load(sys.stdin)["result"]["tools"]; print(len(t), "tools:", " ".join(x["name"] for x in t))'
for call in '{"name":"status","arguments":{}}' '{"name":"find_defs","arguments":{"token":"Greet"}}' '{"name":"read_source","arguments":{"path":"greet.go"}}' \
  '{"name":"query","arguments":{"sql":"select id from nodes limit 20"}}' \
  '{"name":"propose","arguments":{"writes":[{"kind":"create","path":"hello.txt","base":"absent","content":"hello\n"}]}}' \
  '{"name":"get_db_path","arguments":{}}' '{"name":"llo_execution_capabilities","arguments":{}}' '{"name":"lsp_symbols","arguments":{"file":"greet.go"}}' '{"name":"enrich","arguments":{"pass":"lsp"}}'; do
  echo "--- $call"; ask 18384 tools/call "$call" | cut -c1-900; echo
done
ls -la "$WORK/a"
echo "--- a file changed from outside: is it seen without a reparse, and with one?"
printf 'package greet\n\nfunc Farewell() string { return "bye" }\n' > "$WORK/a/bye.go"; sleep 6
ask 18384 tools/call '{"name":"find_defs","arguments":{"token":"Farewell"}}' | cut -c1-500; echo
ask 18384 tools/call '{"name":"reparse","arguments":{}}' | cut -c1-500; echo
ask 18384 tools/call '{"name":"find_defs","arguments":{"token":"Farewell"}}' | cut -c1-500; echo
echo "--- what it keeps in /tmp"; docker cp case-a:/tmp - | tar tvf - | head -40
echo "--- its log"; docker logs case-a 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-260 | head -60

echo "=== B. killed outright, and started again as compose does"
docker kill case-a >/dev/null; state case-a; docker start case-a >/dev/null; sleep 3; state case-a
listens 18384 | head -1; docker logs --tail 12 case-a 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-500
echo "=== C. asked to stop, and started again"
docker rm -f case-a >/dev/null; small "$WORK/c"; run case-c 18385 "$WORK/c" --user "$ME" --; listens 18385
time docker stop case-c >/dev/null; state case-c; docker start case-c >/dev/null; listens 18385; state case-c
echo "=== D. a tmpfs at /tmp, killed and started again"
small "$WORK/d"; run case-d 18386 "$WORK/d" --user "$ME" --tmpfs /tmp:mode=1777 --; listens 18386
docker kill case-d >/dev/null; docker start case-d >/dev/null; listens 18386; state case-d
echo "=== E. a root filesystem it cannot write, but for that tmpfs"
small "$WORK/e"; run case-e 18387 "$WORK/e" --user "$ME" --read-only --tmpfs /tmp:mode=1777 --; listens 18387; state case-e
docker logs --tail 8 case-e 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-300
echo "=== F. its image's user, a workspace of mode 0777"
small "$WORK/f"; chmod 0777 "$WORK/f"; run case-f 18388 "$WORK/f" --; listens 18388; state case-f
ask 18388 tools/call '{"name":"propose","arguments":{"writes":[{"kind":"create","path":"hello.txt","base":"absent","content":"hello\n"}]}}' | cut -c1-400; echo; ls -la "$WORK/f"
echo "=== G. its image's user, a workspace of mode 0700 it does not own"
small "$WORK/g"; run case-g 18389 "$WORK/g" --; listens 18389; state case-g; docker logs --tail 8 case-g 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | cut -c1-300
echo "=== H. this checkout as the workspace: how long until it answers, and what it holds"
git clone -q --depth 1 "file://$PWD" "$WORK/h"; du -sh "$WORK/h" | cut -f1
run case-h 18390 "$WORK/h" --user "$ME" --
for _ in $(seq 1 5); do listens 18390 && break; done; state case-h
ask 18390 tools/call '{"name":"status","arguments":{}}' | cut -c1-900; echo
ask 18390 tools/call '{"name":"find_defs","arguments":{"token":"composeUp"}}' | cut -c1-400; echo
docker stats --no-stream --format '{{.MemUsage}} {{.CPUPerc}}' case-h
docker cp case-h:/tmp - | tar tvf - | head -20
echo "=== I. an empty workspace"
mkdir "$WORK/i"; run case-i 18391 "$WORK/i" --user "$ME" --; listens 18391; state case-i
echo "=== the end"; docker rm -f case-c case-d case-e case-f case-g case-h case-i >/dev/null
