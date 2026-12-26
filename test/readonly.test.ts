import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Db } from "mongodb";

import { createReadOnlyTarget, ReadOnlyViolation } from "../src/safety/readOnlyTarget.ts";

// A fake database that records every command that would reach the server.
const sent: unknown[] = [];
const fakeDb = {
  databaseName: "shop_lab",
  command: async (command: unknown) => (sent.push(command), { ok: 1 }),
  client: { db: () => fakeDb, connect: async () => {} },
} as unknown as Db;
const target = createReadOnlyTarget(fakeDb);

const writes = {
  insert: { insert: "orders", documents: [{}] },
  update: { update: "orders", updates: [{ q: {}, u: { $set: { a: 1 } } }] },
  delete: { delete: "orders", deletes: [{ q: {}, limit: 0 }] },
  findAndModify: { findAndModify: "orders", query: {}, remove: true },
  createIndexes: { createIndexes: "orders", indexes: [{ key: { a: 1 }, name: "a_1" }] },
  dropIndexes: { dropIndexes: "orders", index: "*" },
  drop: { drop: "orders" },
  dropDatabase: { dropDatabase: 1 },
  collMod: { collMod: "orders" },
  "profile on": { profile: 1, slowms: 2000 },
  "profile off": { profile: 0 },
  killOp: { killOp: 1, op: 1 },
  "explain of update": { explain: { update: "orders", updates: [] } },
  "explain of delete": { explain: { delete: "orders", deletes: [] } },
  "explain with $out": { explain: { aggregate: "orders", pipeline: [{ $out: "copy" }], cursor: {} } },
  "explain with $merge": { explain: { aggregate: "orders", pipeline: [{ $merge: "copy" }], cursor: {} } },
};

for (const [name, command] of Object.entries(writes)) {
  test(`the target refuses ${name}`, async () => {
    await assert.rejects(async () => target.command(command), ReadOnlyViolation);
    await assert.rejects(async () => target.adminCommand(command), ReadOnlyViolation);
  });
}

test("refused commands never reach the server", () => {
  assert.equal(sent.length, 0);
});

test("read commands are allowed", async () => {
  await target.command({ profile: -1 });
  await target.command({ explain: { find: "orders", filter: {} }, verbosity: "queryPlanner" });
  await target.adminCommand({ serverStatus: 1 });
  assert.equal(sent.length, 3);
});

// Tools must get the read-only target, never the driver's Db, so they cannot write.
test("tools never use the driver's Db directly", () => {
  const folders = ["src/tools", "src/analysis"];
  for (const folder of folders) {
    for (const file of readdirSync(folder)) {
      // Suggested commands for a person, such as "db.orders.createIndex(...)", are text, not calls.
      const text = readFileSync(join(folder, file), "utf8").replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
      assert.ok(!/\bDb\b/.test(text), `${folder}/${file} must use ReadOnlyTarget, not Db`);
      assert.ok(!/\.(insert|update|delete|replace|create|drop)\w*\(/i.test(text), `${folder}/${file} looks like it writes`);
    }
  }
});

test("the cardinality sample only reads: $sample then $project", async () => {
  let pipeline: { [stage: string]: unknown }[] = [];
  const db = {
    databaseName: "x",
    client: { db: () => db },
    collection: () => ({ aggregate: (stages: typeof pipeline) => ((pipeline = stages), { toArray: async () => [] }) }),
  } as unknown as Db;
  await createReadOnlyTarget(db).sample("orders", ["status"], 1000, 5000);
  assert.deepEqual(pipeline.map((stage) => Object.keys(stage)[0]), ["$sample", "$project"]);
});
