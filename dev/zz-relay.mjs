// A measuring probe: what a container that joined another's network namespace has once that one was started again. Not kept.
import { execFileSync, spawnSync } from "node:child_process";
const PYTHON = "mcr.microsoft.com/cbl-mariner/base/python@sha256:d1dd9c1296ec1a311efc2dd35d74a9c8f2be3c5e264d9a26c847b1123807312c";
const d = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const rows = () => new Map(JSON.parse(d("container", "inspect", ...d("ps", "-aq", "--filter", "label=com.docker.compose.project").split("\n").filter(Boolean))).map((row) => [row.Config.Labels["com.docker.compose.service"], row]));
const netns = (pid) => pid === 0 ? "none" : execFileSync("sudo", ["-n", "readlink", `/proc/${pid}/ns/net`], { encoding: "utf8" }).trim();
const ASK = 'import sys,urllib.request,urllib.error\ntry:\n    print("http", urllib.request.urlopen(urllib.request.Request(sys.argv[1], data=b"{}", headers={"content-type":"application/json"}), timeout=5).status)\nexcept urllib.error.HTTPError as e:\n    print("http", e.code)\nexcept Exception as e:\n    print(type(getattr(e, "reason", e)).__name__, e)\n';
function state(when) {
  const at = rows();
  console.log(`probe: == ${when}`);
  for (const name of ["mache.mcp", "mache"]) {
    const { Id, State, HostConfig, NetworkSettings } = at.get(name);
    console.log(`probe: ${name} ${Id.slice(0, 12)} running=${State.Running} started=${State.StartedAt} exit=${State.ExitCode} netns=${netns(State.Pid)} mode=${HostConfig.NetworkMode.slice(0, 22)} sandbox=${NetworkSettings.SandboxID?.slice(0, 12)} key=${NetworkSettings.SandboxKey} ip=${Object.values(NetworkSettings.Networks).map((n) => n.IPAddress)}`);
  }
  const said = spawnSync("docker", ["run", "--rm", "--network", `container:${at.get("cloister-router").Id}`, PYTHON, "python3", "-c", ASK, "http://mache:7532/mcp"], { encoding: "utf8" });
  console.log(`probe: the gateway's namespace asks mache:7532: ${said.stdout.trim()} ${said.stderr.trim()}`);
}
const after = (ms) => new Promise((done) => setTimeout(done, ms));
console.log(`probe: ${d("version", "--format", "{{.Server.Version}}")} compose ${d("compose", "version", "--short")}`);
const first = rows().get("mache");
const file = first.Config.Labels["com.docker.compose.project.config_files"].split(",")[0];
const env = { ...process.env, COMPOSE_CMD: "docker compose", CLOISTER_WORKSPACE: first.Mounts.find((m) => m.Destination === "/work").Source };
const run = (title, bin, ...args) => { const r = spawnSync(bin, args, { encoding: "utf8", env }); console.log(`probe: $ ${title} → ${r.status}\n${`${r.stdout}${r.stderr}`.trim().replace(/^/gm, "probe:   ")}`); };
state("as the check left it");
run("compose up -d, by the file alone", "docker", "compose", "-f", file, "up", "-d"); await after(4000); state("after compose up, by the file alone");
d("kill", rows().get("mache.mcp").Id); state("the relay killed");
run("compose up -d again", "docker", "compose", "-f", file, "up", "-d"); await after(4000); state("after compose up again");
run("compose restart mache.mcp", "docker", "compose", "-f", file, "restart", "mache.mcp"); await after(4000); state("after compose restart mache.mcp");
d("kill", rows().get("mache.mcp").Id); run("docker start mache.mcp", "docker", "start", rows().get("mache.mcp").Id); await after(2000); state("the relay killed, and started by the engine");
run("cluster up", process.execPath, "bin/cloister.mjs", "cluster", "up", "--dir", file.slice(0, file.lastIndexOf("/")), "-d"); await after(4000); state("after cluster up");
d("kill", rows().get("mache.mcp").Id); d("start", rows().get("mache.mcp").Id); await after(1000);
run("cluster up again", process.execPath, "bin/cloister.mjs", "cluster", "up", "--dir", file.slice(0, file.lastIndexOf("/")), "-d"); await after(4000); state("the relay started by the engine, then cluster up again");
