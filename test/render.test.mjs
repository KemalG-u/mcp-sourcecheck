import test from "node:test";
import assert from "node:assert/strict";
import { renderDrift } from "../dist/render.js";

const drift = (over = {}) => ({
  package: "left-pad",
  version: "1.3.0",
  kind: "integrity-changed",
  locked: "sha512-aaa",
  now: "sha512-bbb",
  ...over,
});

test("renderDrift: empty drift list prints the OK line", () => {
  assert.equal(renderDrift([], 3), "OK: 3 locked entries unchanged.");
});

test("renderDrift: two drift kinds on one package@version count as one entry", () => {
  const out = renderDrift([drift(), drift({ kind: "attestation-lost", locked: "present", now: "none" })], 3);
  const lines = out.split("\n");
  assert.equal(lines[0], "DRIFT in 1 of 3 locked entries:");
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes("left-pad@1.3.0: integrity-changed"));
  assert.ok(lines[2].includes("left-pad@1.3.0: attestation-lost"));
});

test("renderDrift: two versions of one package count as two entries", () => {
  const out = renderDrift([drift(), drift({ version: "1.4.0" })], 5);
  assert.equal(out.split("\n")[0], "DRIFT in 2 of 5 locked entries:");
});

test("renderDrift: locked and now are cut to 40 characters", () => {
  const locked = "sha512-" + "x".repeat(80);
  const now = "y".repeat(60);
  const out = renderDrift([drift({ locked, now })], 3);
  const line = out.split("\n")[1];
  assert.ok(line.endsWith(`locked=${locked.slice(0, 40)} now=${now.slice(0, 40)}`));
  assert.ok(!line.includes("x".repeat(40)));
  assert.ok(!line.includes("y".repeat(41)));
});

test("renderDrift: output carries no ANSI colour codes", () => {
  const out = renderDrift([drift()], 3) + renderDrift([], 3);
  assert.ok(!out.includes("\x1b["));
});
