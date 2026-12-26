import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { connect, type Connections } from "../src/db/connections.ts";
import { checkTargetPermissions, readAuthInfo } from "../src/safety/permissions.ts";
import { HISTORY_COLLECTION } from "../src/constants.ts";
import { loadEnv } from "../src/config/env.ts";

// Needs the MongoDB from .env and data in shop_lab.orders.
let db: Connections;
// Reports from tests go to a temporary folder, not the real reports folder.
const reportsDir = mkdtempSync(join(tmpdir(), "doctor-reports-"));
process.env.REPORTS_DIR = reportsDir;
const client = new Client({ name: "test", version: "1.0.0" });

before(async () => {
  db = await connect(loadEnv());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["src/server.ts"],
      env: process.env as Record<string, string>,
    })
  );
});

after(async () => {
  await client.close();
  // Removes only what this test recorded.
  await db?.agent.collection(HISTORY_COLLECTION).deleteMany({ shape: /doctorProbeField/ });
  await db?.close();
  rmSync(reportsDir, { recursive: true, force: true });
});

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as { text: string }[];
  assert.ok(!result.isError, first?.text);
  return JSON.parse(first!.text);
};

// Checks permissions without attempting a write, so it is safe on a real server.
test("the target user is read-only", async () => {
  checkTargetPermissions(await readAuthInfo(db.target));
});

test("server starts and lists its tools", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["check_health", "check_profiler", "explain_query", "get_indexes", "get_project", "save_project", "save_report"]);
});

test("a large collection is not executed without approval", async () => {
  const out = await call("explain_query", {
    collection: "orders",
    filter: { doctorProbeField: "private-value" },
    execute: true,
  });
  console.log(out);
  assert.equal(out.isLarge, true);
  assert.equal(out.executed, false);
  assert.ok(!JSON.stringify(out).includes("private-value"));
});

test("a repeated query shape is recognised", async () => {
  const query = { collection: "orders", filter: { doctorProbeField: "another-value" } };
  const out = await call("explain_query", query);
  assert.ok(out.history.timesSeenBefore >= 1);
  assert.ok(out.history.firstSeen);
});

test("get_indexes reports the document count", async () => {
  const out = await call("get_indexes", { collection: "orders" });
  console.log(JSON.stringify(out));
  assert.ok(out.documentCount > 0);
});

test("check_health returns server facts", async () => {
  const out = await call("check_health");
  assert.ok(out.server.cpuCores > 0);
  assert.ok(Array.isArray(out.longRunning));
});

test("check_profiler reports the setting or explains how to see it", async () => {
  const out = await call("check_profiler");
  assert.ok(out.status !== undefined && Array.isArray(out.slowQueries));
  if (!out.readable || out.status?.level === 0) assert.ok(out.advice.length > 0);
});

test("save_report writes a Markdown file", async () => {
  const out = await call("save_report", {
    title: "Test report",
    summary: "Found mongodb://u:p@h/x",
    queries: [{ pattern: "find({ email })", answer: "No index on email.", fix: "db.orders.createIndex({ email: 1 })" }],
  });
  const text = readFileSync(join(reportsDir, out.saved.split(/[\\/]/).pop()), "utf8");
  assert.ok(text.startsWith("# Test report"));
  assert.ok(!text.includes("u:p@h"));
});

test("the project can be read from the agent store", async () => {
  // Read only, so a real saved project is never overwritten by tests.
  const out = await call("get_project");
  assert.ok(out.saved === false || out.definition);
});
