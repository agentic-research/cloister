// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The kind smoke's edit to a lowered manifest: the named port is published on a
// node port, by the one Service or by a second, and nothing else in the file
// changes (dev/publish-node-port.mjs).
//
// Run with:
//   node --test dev/test/publish-node-port.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

import { publishNodePort } from "../publish-node-port.mjs";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../publish-node-port.mjs");

const DEPLOYMENT = `# A header the edit keeps.
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  template:
    spec:
      containers:
        - name: web
          image: example.com/web:1
`;
const SERVICE = `apiVersion: v1
kind: Service
metadata:
  name: web
spec:
  selector:
    app: web
  ports:
    - name: http
      port: 8080
      targetPort: 8080
    - name: admin
      port: 9090
`;
const MANIFEST = `${DEPLOYMENT}---\n${SERVICE}`;
const objects = (text) => parseAllDocuments(text).map((doc) => doc.toJS());

test("a Service with the named port alone publishes it on the node port, and nothing else changes", () => {
  const one = MANIFEST.replace(/ {4}- name: admin\n.*\n/, "");
  const edited = publishNodePort(one, "http", 30080);
  const [deployment, service] = objects(edited);
  assert.deepEqual(deployment, objects(one)[0]);
  assert.equal(service.spec.type, "NodePort");
  assert.deepEqual(service.spec.ports, [{ name: "http", port: 8080, targetPort: 8080, nodePort: 30080 }]);
  // Line for line: the header, the Deployment and the separator are kept as
  // written, and the edit adds the two lines.
  assert.ok(edited.startsWith(`${DEPLOYMENT}---\n`));
  const added = edited.split("\n").filter((line) => !one.split("\n").includes(line));
  assert.deepEqual(added, ["      nodePort: 30080", "  type: NodePort"]);
});

test("one that has others leaves the named port to a second Service, for that port alone and the same pods", () => {
  const edited = publishNodePort(MANIFEST, "http", 30080);
  assert.ok(edited.startsWith(`${MANIFEST}---\n`));
  assert.deepEqual(objects(edited).slice(2), [{
    apiVersion: "v1", kind: "Service", metadata: { name: "web-http" },
    spec: { type: "NodePort", selector: { app: "web" }, ports: [{ name: "http", port: 8080, targetPort: 8080, nodePort: 30080 }] },
  }]);
});

test("a manifest without exactly one Service, or one port of that name, is refused by name", () => {
  assert.throws(() => publishNodePort(DEPLOYMENT, "http", 30080), /^Error: the manifest declares 0 core v1 Services, not one$/);
  assert.throws(() => publishNodePort(`${MANIFEST}---\n${SERVICE}`, "http", 30080), /^Error: the manifest declares 2 core v1 Services, not one$/);
  assert.throws(() => publishNodePort(MANIFEST, "grpc", 30080), /^Error: Service "web" has 0 ports named "grpc", not one$/);
  for (const port of [0, 65536, 30080.5, Number.NaN]) {
    assert.throws(() => publishNodePort(MANIFEST, "http", port), /is not an integer 1-65535$/);
  }
  assert.throws(() => publishNodePort("a: [", "http", 30080));
});

test("run as a command, it edits the file in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "cloister-node-port-"));
  try {
    const file = join(dir, "web.yaml");
    writeFileSync(file, MANIFEST);
    execFileSync(process.execPath, [SCRIPT, file, "http", "30080"]);
    assert.equal(readFileSync(file, "utf8"), publishNodePort(MANIFEST, "http", 30080));
    assert.throws(() => execFileSync(process.execPath, [SCRIPT, file, "http"], { stdio: "pipe" }), /usage: node dev\/publish-node-port\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
