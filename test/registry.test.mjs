import test from "node:test";
import assert from "node:assert/strict";
import { fixtureFetcher } from "../dist/net.js";
import { census, fetchAllRegistry, npmTargets } from "../dist/registry.js";

const row = (name, version, isLatest, o = {}) => ({ server: { name, version, ...o }, _meta: { "io.modelcontextprotocol.registry/official": { status: o.status ?? "active", isLatest } } });
const base = "https://registry.modelcontextprotocol.io/v0/servers?limit=100";

test("registry: follows nextCursor across pages and counts honestly", async () => {
  const p1 = { servers: [row("a/one", "1.0.0", false, { packages: [{ registryType: "npm", identifier: "one", version: "1.0.0" }] }), row("a/one", "1.1.0", true, { packages: [{ registryType: "npm", identifier: "one", version: "1.1.0" }] })], metadata: { nextCursor: "a/one:1.1.0" } };
  const p2 = { servers: [row("b/remote", "1.0.0", true, { remotes: [{ type: "streamable-http", url: "https://x" }] }), row("c/py", "1.0.0", true, { packages: [{ registryType: "pypi", identifier: "py" }] }), row("d/both", "1", true, { packages: [{ registryType: "npm", identifier: "one" }, { registryType: "oci", identifier: "img" }], remotes: [{ type: "sse", url: "https://y" }] })], metadata: { nextCursor: "d/both:1" } };
  const p3 = { servers: [row("e/old", "1.0.0", true, { status: "deleted", packages: [{ registryType: "npm", identifier: "gone" }] })], metadata: {} };
  const f = fixtureFetcher({ [base]: p1, [`${base}&cursor=${encodeURIComponent("a/one:1.1.0")}`]: p2, [`${base}&cursor=${encodeURIComponent("d/both:1")}`]: p3 });
  const { servers, pages } = await fetchAllRegistry(f);
  assert.equal(pages, 3);
  assert.equal(servers.length, 6);
  const c = census(servers);
  assert.equal(c.entriesTotal, 6);
  assert.equal(c.latestServers, 4);
  assert.equal(c.withNpm, 2);
  assert.equal(c.npmPackages, 1);
  assert.equal(c.remoteOnly, 1);
  assert.equal(c.withPypi, 1);
  assert.equal(c.withOci, 1);
  const t = npmTargets(servers);
  assert.deepEqual(t.map((x) => [x.package, x.servers.length]), [["one", 2]]);
});
