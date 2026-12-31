// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bundle whose program needs root says so, once, and every other has none of
// root's rights (ADR-0078 §11, cli/lib/cluster/privileges.mjs): what compose and
// a lowered manifest give each program, and what is refused. What `cluster up`
// says of an image that starts its program as root is compose-up.test.mjs's, and
// a launch plan's emit-host-launch-plan.test.mjs's. dev/compose-hold.mjs and
// dev/lowered-kind.sh ask the kernel what each running program has.

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { lowerDir } from "../../commands/cluster.mjs";
import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { GATEWAY_ARGS, GATEWAY_WORKER } from "../../lib/cluster/gateway-host.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterDirectories } from "../../../lint/lib/clusters.mjs";
import { headerOf, objectsIn } from "../fixtures/parsed.mjs";
import { TENANT_PORT, withTenant } from "../fixtures/tenants.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");

/** Root's rights over the files and users of a container, as cluster.toml's needsRoot gives them. */
const FILES_AND_USERS = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"];
const LOW_PORT = "NET_BIND_SERVICE";
const NEEDS_ROOT = "needsRoot = true\n";

const toml = (...tables) => `[metadata]\nname = "shop"\nversion = "0.1.0"\n${tables.join("")}`;
/** A bundle: `external` is what its external table says beside its image, and `more` what follows it. */
const bundle = (name, external = "", more = "") =>
  `\n[[bundles]]\nname = "${name}"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "example.com/${name}:1"\n${external}${more}`;
const port = (number, { expose = "cluster", more = "" } = {}) =>
  `\n[[bundles.ports]]\nname = "http"\nport = ${number}\nappProtocol = "art.http"\nexpose = "${expose}"\n${more}`;
/** The bundle that runs the gateway's Worker, whose image a relay runs. */
const GATEWAY =
  `\n[[bundles]]\nname = "gateway"\nkind = "external"\ntier = "hypervisor"\nhypervisorRationale = "a fixture"\nworkerdServiceName = "${GATEWAY_WORKER}"\n\n` +
  `[bundles.external]\nimage = "example.com/gateway:1"\nargs = ${JSON.stringify(GATEWAY_ARGS)}\nstate = "gateway"\n`;

const servicesOf = async (...tables) => readCompose(emitCompose(await parseTomlToCluster(toml(...tables)))).services;
/** What a compose service says of who its program is and what it may do. */
const heldAs = ({ user, cap_drop, cap_add, security_opt }) => ({ user, cap_drop, cap_add, security_opt });
/** A service that keeps `kept` of root's rights, started as `user`, or as its image says. */
const keeping = (kept, user) => ({ user, cap_drop: ["ALL"], cap_add: kept.length === 0 ? undefined : kept, security_opt: ["no-new-privileges:true"] });

test("compose: a program keeps none of root's rights, one whose bundle needs root those over its container's files and users, and each the one its port asks for", async () => {
  for (const [what, external, more, held] of [
    ["one that declares nothing", "", "", keeping([])],
    ["one that says it needs no root", "needsRoot = false\n", "", keeping([])],
    ["one at the first port any user may listen at", "", port(1024), keeping([])],
    ["one at the last port that asks for a right", "", port(1023), keeping([LOW_PORT])],
    // It listens there, though no peer may reach it.
    ["one at a low port that is exposed to none", "", port(80, { expose: "none" }), keeping([LOW_PORT])],
    ["one that needs root", NEEDS_ROOT, port(5432), keeping(FILES_AND_USERS, "0")],
    ["one that needs root and a low port", NEEDS_ROOT, port(80), keeping([...FILES_AND_USERS, LOW_PORT], "0")],
  ]) {
    assert.deepEqual(heldAs((await servicesOf(bundle("db", external, more))).db), held, what);
  }
});

test("compose: each tenant's instance keeps what its bundle's program does", async () => {
  const services = await servicesOf(bundle("app", NEEDS_ROOT, TENANT_PORT).replace('tier = "cluster"', () => 'tier = "cluster"\nperTenant = true'), withTenant("app"));
  assert.deepEqual(heldAs(services["app-alice"]), keeping(FILES_AND_USERS, "0"));
  assert.deepEqual(heldAs(services.dispatcher), keeping([]));
});

test("compose: a relay keeps the right its own port asks for, and a program the one the number it is told does", async () => {
  // The relay has the port's number, and the program the next one up (ADR-0091).
  for (const [number, relay, program] of [[80, [LOW_PORT], [LOW_PORT]], [1023, [LOW_PORT], []], [8080, [], []]]) {
    const services = await servicesOf(GATEWAY, bundle("tool", `${NEEDS_ROOT}args = ["--listen=\${CLOISTER_ADDR_http}"]\n`, port(number, { more: "loopbackOnly = true\n" })));
    assert.deepEqual(services.tool.command, [`--listen=127.0.0.1:${number + 1}`]);
    assert.deepEqual(heldAs(services["tool.http"]), keeping(relay), `the relay of port ${number}`);
    assert.deepEqual(heldAs(services.tool), keeping([...FILES_AND_USERS, ...program], "0"), `the program behind port ${number}`);
  }
});

test("each service of this repository's clusters keeps none of root's rights", () => {
  const directories = clusterDirectories(ROOT);
  assert.ok(directories.length > 1, "the recipes are read too");
  for (const dir of directories) {
    const { services } = readCompose(readFileSync(join(ROOT, dir, "cluster.compose.yaml"), "utf8"));
    for (const [name, service] of Object.entries(services)) {
      // A bundle given the workspace runs as its owner, whose number the file leaves to the run (§3).
      assert.deepEqual({ ...heldAs(service), user: undefined }, keeping([]), `${dir}: ${name}`);
      assert.notEqual(service.user, "0", `${dir}: ${name}`);
    }
  }
});

/** What `cluster lower` writes for bundle `db` placed `kind`, listening at `number`: its container's security context, and its header. */
async function lowered(t, { kind, external = "", number = 5432, dialled = kind === "knative" ? 80 : number }) {
  const dir = mkdtempSync(join(tmpdir(), "cloister-privileges-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = `\n[[bundles.placements]]\nenv = "local"\nkind = "${kind}"\nmanifest = "db.yaml"\n\n[[bundles.placements.ports]]\nname = "http"\nport = ${dialled}\n`;
  writeFileSync(join(dir, "cluster.toml"), toml(bundle("db", external, `${port(number)}${row}`)));
  await lowerDir({ root: dir, env: "local" });
  const text = readFileSync(join(dir, "db.yaml"), "utf8");
  return { context: objectsIn(text).find((object) => object.spec?.template).spec.template.spec.containers[0].securityContext, header: headerOf(text) };
}

/** A container's security context that gives it no way to gain a right, and `more`. */
const context = (capabilities, more = {}) => ({ ...more, allowPrivilegeEscalation: false, capabilities, seccompProfile: { type: "RuntimeDefault" } });

test("kubernetes: a lowered container has every right taken from it, and is given back those its program keeps", async (t) => {
  for (const [what, asked, expected] of [
    ["none declared", {}, context({ drop: ["ALL"] })],
    ["a low port", { number: 80 }, context({ add: [LOW_PORT], drop: ["ALL"] })],
    // A Service dials another number than its program listens at, which is what asks for the right.
    ["a low number dialled, and a high one listened at", { number: 8080, dialled: 80 }, context({ drop: ["ALL"] })],
    ["root", { external: NEEDS_ROOT }, context({ add: FILES_AND_USERS, drop: ["ALL"] }, { runAsUser: 0 })],
    ["root and a low port", { external: NEEDS_ROOT, number: 80 }, context({ add: [...FILES_AND_USERS, LOW_PORT], drop: ["ALL"] }, { runAsUser: 0 })],
  ]) {
    assert.deepEqual((await lowered(t, { kind: "kubernetes", ...asked })).context, expected, what);
  }
});

test("knative: a lowered container is given no right, which Knative refuses: one that keeps any has the runtime's others taken from it by name", async (t) => {
  const others = ["AUDIT_WRITE", "MKNOD", "NET_RAW", "SETFCAP", "SETPCAP", "SYS_CHROOT"];
  for (const [what, asked, expected] of [
    // Every peer dials 80, whatever its container listens at.
    ["none declared", { number: 8080 }, context({ drop: ["ALL"] })],
    ["a low port", { number: 80 }, context({ drop: ["AUDIT_WRITE", "CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "MKNOD", "NET_RAW", "SETFCAP", "SETGID", "SETPCAP", "SETUID", "SYS_CHROOT"] })],
    ["root", { external: NEEDS_ROOT }, context({ drop: ["AUDIT_WRITE", "MKNOD", LOW_PORT, "NET_RAW", "SETFCAP", "SETPCAP", "SYS_CHROOT"] }, { runAsUser: 0 })],
    ["root and a low port", { external: NEEDS_ROOT, number: 80 }, context({ drop: others }, { runAsUser: 0 })],
  ]) {
    assert.deepEqual((await lowered(t, { kind: "knative", ...asked })).context, expected, what);
  }
});

test("a lowered manifest's header says what rights its program keeps, and what to declare for one that needs root", async (t) => {
  for (const kind of ["kubernetes", "knative"]) {
    const none = (await lowered(t, { kind })).header.join("\n");
    assert.ok(none.includes(
      "\n\nIts program has none of root's rights that cluster.toml does not ask for (ADR-0078 §11). One\n" +
        "that changes a file's owner, or goes on as another user, needs needsRoot = true there.\n\n",
    ), none);
    const root = (await lowered(t, { kind, external: NEEDS_ROOT })).header.join("\n");
    assert.ok(root.includes(
      "\n\nIts program starts as root, with none of root's rights that cluster.toml does not ask for\n(needsRoot, ADR-0078 §11).\n\n",
    ), root);
  }
});

test("a bundle that needs root and is given the workspace is refused, each by name: it could not run as the workspace's owner", async () => {
  const refused = (name, workspace) =>
    `bundle "${name}" declares needsRoot = true and workspace = "${workspace}". A bundle given the workspace runs as the ` +
    "workspace's owner, so that what it writes there is theirs (ADR-0078 §3), and one that needs root is started as root. " +
    "Declare one of the two (ADR-0078 §11)";
  await assert.rejects(
    parseTomlToCluster(toml(
      bundle("builder", `${NEEDS_ROOT}workspace = "write"\n`),
      bundle("db", NEEDS_ROOT),
      bundle("reader", 'workspace = "read"\n'),
      bundle("indexer", `${NEEDS_ROOT}workspace = "read"\n`),
    )),
    { message: `${refused("builder", "write")}\n${refused("indexer", "read")}` },
  );
});
