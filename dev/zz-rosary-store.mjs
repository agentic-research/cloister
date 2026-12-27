// A measurement, on the measuring branch alone: rosary given a configuration
// from its workspace, with a repository and a SQLite store, one whose file is
// there and one whose file is not.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PYTHON = /const PYTHON = "([^"]+)"/.exec(readFileSync("dev/compose-serves.mjs", "utf8"))[1];
const IMAGE = /image: (ghcr\.io\/agentic-research\/rosary@sha256:[0-9a-f]{64})/.exec(readFileSync("cluster.compose.yaml", "utf8"))[1];
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
docker("pull", "--quiet", IMAGE);
docker("pull", "--quiet", PYTHON);
docker("network", "create", "zz");
const ASK = `
import json, sys, time, urllib.request, urllib.error
URL = sys.argv[1]
session = None
def ask(body):
    global session
    headers = {"content-type": "application/json", "accept": "application/json, text/event-stream"}
    if session: headers["mcp-session-id"] = session
    with urllib.request.urlopen(urllib.request.Request(URL, json.dumps(body).encode(), headers), timeout=25) as answer:
        session = answer.headers.get("mcp-session-id") or session
        text = answer.read().decode()
    for line in text.split("\\n"):
        if line.startswith("data:"): text = line[5:]
    return json.loads(text) if text.strip() else {}
for attempt in range(20):
    try:
        ask({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "measure", "version": "0"}}})
        break
    except Exception as error:
        print("waiting", repr(error)); time.sleep(0.5)
ask({"jsonrpc": "2.0", "method": "notifications/initialized"})
for name, arguments in [
    ["rsry_repo_list", {}],
    ["rsry_bead_create", {"scope": "repo:work", "title": "By its name", "files": ["greet.go"]}],
    ["rsry_list_beads", {}],
    ["rsry_decade_create", {"id": "d1", "title": "A decade"}],
    ["rsry_decade_list", {}],
]:
    result = ask({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}).get("result", {})
    print("STORE", name, "error" if result.get("isError") else "ok", "|", " ".join((result.get("content") or [{}])[0].get("text", "").split())[:260])
`;
for (const made of [true, false]) {
  const work = mkdtempSync(join(tmpdir(), "zz-"));
  writeFileSync(join(work, "greet.go"), "package greet\n");
  writeFileSync(join(work, "rosary.toml"), '[[repo]]\nname = "work"\npath = "/work"\n\n[backend]\nprovider = "sqlite"\npath = "/work/.rsry/backend.db"\n');
  mkdirSync(join(work, ".rsry"));
  chmodSync(join(work, ".rsry"), 0o777);
  if (made) {
    writeFileSync(join(work, ".rsry/backend.db"), "");
    chmodSync(join(work, ".rsry/backend.db"), 0o666);
  }
  chmodSync(work, 0o777);
  const name = made ? "with-file" : "without-file";
  const id = docker("run", "--detach", "--network", "zz", "--name", name, "--volume", `${work}:/work`, "--env", "RSRY_BIND=0.0.0.0", "--env", "RSRY_CONFIG=/work/rosary.toml", IMAGE, "serve", "--transport", "http", "--port", "8383");
  const asked = spawnSync("docker", ["run", "--rm", "--network", "zz", PYTHON, "python3", "-c", ASK, `http://${name}:8383/mcp`], { encoding: "utf8" });
  console.log(`== store file ${made ? "there, empty" : "not there"}\n${asked.stdout}${asked.stderr.slice(-600)}`);
  const said = spawnSync("docker", ["logs", id], { encoding: "utf8" });
  console.log(`-- log\n${`${said.stdout}${said.stderr}`.slice(-1500)}`);
  console.log(docker("container", "inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", id));
}
