import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readLock } from "../dist/lock.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "msc-lock-"));
const write = (name, text) => {
  const f = path.join(tmp, name);
  fs.writeFileSync(f, text);
  return f;
};

test("readLock names the file when the lockfile is not valid JSON", () => {
  const f = write("bad.lock", "{not json");
  assert.throws(() => readLock(f), (e) => e instanceof Error && e.message.includes(f) && e.message.includes("JSON"));
});

test("readLock returns a valid version 1 lockfile", () => {
  const f = write("ok.lock", JSON.stringify({ lockfileVersion: 1, generatedBy: "test", entries: [] }));
  assert.deepEqual(readLock(f), { lockfileVersion: 1, generatedBy: "test", entries: [] });
});

test("readLock rejects another lockfileVersion", () => {
  const f = write("v2.lock", JSON.stringify({ lockfileVersion: 2, entries: [] }));
  assert.throws(() => readLock(f), /is not a mcp-sourcecheck lockfile/);
});

test("readLock rejects entries that are not an array", () => {
  const f = write("entries.lock", JSON.stringify({ lockfileVersion: 1, entries: {} }));
  assert.throws(() => readLock(f), /is not a mcp-sourcecheck lockfile/);
});
