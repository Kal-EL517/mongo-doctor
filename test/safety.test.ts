import assert from "node:assert/strict";
import { test } from "node:test";

import { checkAgentPermissions, checkTargetPermissions } from "../src/safety/permissions.ts";
import { parseQueryPart, toShape } from "../src/safety/query.ts";
import { summarizePlan } from "../src/tools/explain.ts";
import { isUserOperation, summarizeOperation } from "../src/tools/health.ts";
import { projectIdOf } from "../src/db/project.service.ts";

const auth = (role: string, actions: string[], db = "shop_lab") => ({
  authenticatedUserRoles: [{ role, db }],
  authenticatedUserPrivileges: [{ resource: {}, actions }],
});

test("target user with write access is refused", () => {
  assert.throws(() => checkTargetPermissions(auth("readWrite", ["find", "insert"])), /not read-only/);
  assert.throws(() => checkTargetPermissions(auth("read", ["find", "dropIndex"])), /not read-only/);
  assert.throws(() => checkTargetPermissions({ authenticatedUserRoles: [], authenticatedUserPrivileges: [] }));
  assert.deepEqual(checkTargetPermissions(auth("read", ["find"])), []);
});

test("agent user with extra rights is warned about", () => {
  assert.equal(checkAgentPermissions(auth("root", [], "admin")).length, 1);
  assert.deepEqual(checkAgentPermissions(auth("readWrite", [], "mongo_agent")), []);
});

test("values are replaced with placeholders", () => {
  const filter = parseQueryPart({
    email: "a@b.com",
    total: { $gt: 500 },
    status: { $in: ["paid", "new"] },
    at: { $date: "2026-01-01T00:00:00Z" },
  });
  assert.deepEqual(toShape(filter), {
    at: "?date",
    email: "?string",
    status: { $in: ["?string"] },
    total: { $gt: "?number" },
  });
});

test("server-side JavaScript is blocked", () => {
  assert.throws(() => parseQueryPart({ $or: [{ $where: "sleep(1000)" }] }), /not allowed/);
  assert.throws(() => parseQueryPart({ $expr: { $function: {} } }), /not allowed/);
});

test("plan summary carries no query values", () => {
  const plan = summarizePlan({
    stage: "FETCH",
    filter: { email: { $eq: "secret@x.com" } },
    inputStage: { stage: "IXSCAN", indexName: "a_1", keyPattern: { a: 1 }, indexBounds: { a: ["secret"] } },
  });
  assert.ok(!JSON.stringify(plan).includes("secret"));
});

test("project id has no credentials", () => {
  assert.equal(projectIdOf("mongodb://u:p%40ss@h:27018/shop_lab?authSource=admin"), "h:27018/shop_lab");
});

test("health output skips internal work and hides values", () => {
  const op = { active: true, client: "1.2.3.4:5", ns: "shop_lab.orders", command: { find: "orders", filter: { email: "secret@x.com" } } };
  assert.ok(isUserOperation(op));
  assert.ok(!isUserOperation({ ...op, appName: "mongo-doctor" }));
  assert.ok(!isUserOperation({ ...op, command: { hello: 1 } }));
  assert.ok(!JSON.stringify(summarizeOperation(op)).includes("secret"));
});
