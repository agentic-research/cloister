// A measurement, on the measuring branch alone: what each of rosary's tools
// answers in the default cluster, asked at its port from its own network.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const PYTHON = /const PYTHON = "([^"]+)"/.exec(readFileSync("dev/compose-serves.mjs", "utf8"))[1];
const network = execFileSync("docker", ["network", "ls", "--quiet", "--filter", "label=com.docker.compose.network=edge-cloister-router-rosary"], { encoding: "utf8" }).trim();
const ASK = `
import json, urllib.request, urllib.error
URL = "http://rosary:8383/mcp"
session = None
def ask(body, timeout=25):
    global session
    headers = {"content-type": "application/json", "accept": "application/json, text/event-stream"}
    if session: headers["mcp-session-id"] = session
    request = urllib.request.Request(URL, json.dumps(body).encode(), headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as answer:
            session = answer.headers.get("mcp-session-id") or session
            text = answer.read().decode()
    except urllib.error.HTTPError as error:
        return {"http": error.code, "text": error.read().decode()[:200]}
    except Exception as error:
        return {"failed": repr(error)}
    for line in text.split("\\n"):
        if line.startswith("data:"): text = line[5:]
    return json.loads(text) if text.strip() else {}
print("initialize", json.dumps(ask({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "measure", "version": "0"}}}))[:300])
ask({"jsonrpc": "2.0", "method": "notifications/initialized"})
tools = ask({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"]
made = json.loads(ask({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "rsry_bead_create", "arguments": {"repo_path": "/work", "title": "Measured", "files": ["greet.go"]}}})["result"]["content"][0]["text"])
KNOWN = {"repo_path": "/work", "title": "Measured", "files": ["greet.go"], "bead_id": made["id"], "id": made["id"], "query": "Measured", "body": "said", "comment": "said", "text": "said", "status": "open", "from": made["id"], "to": made["id"]}
def value(name, schema):
    if name in KNOWN: return KNOWN[name]
    if schema.get("enum"): return schema["enum"][0]
    kind = schema.get("type")
    if isinstance(kind, list): kind = kind[0]
    return {"string": "measured", "integer": 1, "number": 1, "boolean": False, "array": [], "object": {}}.get(kind, "measured")
for number, tool in enumerate(tools):
    schema = tool["inputSchema"]
    properties = schema.get("properties", {})
    arguments = {name: value(name, properties.get(name, {})) for name in schema.get("required", [])}
    if "repo_path" in properties: arguments["repo_path"] = "/work"
    answer = ask({"jsonrpc": "2.0", "id": 10 + number, "method": "tools/call", "params": {"name": tool["name"], "arguments": arguments}})
    result = answer.get("result", {})
    said = " ".join((result.get("content") or [{}])[0].get("text", json.dumps(answer)).split())
    print("TOOL", tool["name"], "error" if result.get("isError") or "result" not in answer else "ok", "|", json.dumps(arguments)[:140], "|", said[:230])
`;
console.log(execFileSync("docker", ["run", "--rm", "--network", network, PYTHON, "python3", "-c", ASK], { encoding: "utf8", maxBuffer: 1 << 26 }));
