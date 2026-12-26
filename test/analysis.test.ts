import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { analyzePipeline, shapeStage } from "../src/analysis/pipeline.ts";
import { groupSlowOperations, profilerAdvice } from "../src/tools/profiler.ts";
import { renderReport, saveReport } from "../src/tools/report.ts";
import type { Document } from "mongodb";

import { analyzeFind, needsCardinality, planIndexes, suggestIndex, type IndexSuggestion, type PlanItem } from "../src/analysis/esr.ts";
import { planIndexesFor } from "../src/tools/indexPlan.ts";
import type { ReadOnlyTarget } from "../src/safety/readOnlyTarget.ts";
import { measureCardinality, sampleFields, type Cardinality } from "../src/analysis/cardinality.ts";
import { toShape } from "../src/safety/query.ts";
import { targetIdentityOf } from "../src/db/project.service.ts";

const identity = { database: "shop_lab", user: "agent", userDatabase: "admin" };

test("a report over most of the collection is the expected cost", () => {
  const pipeline = [{ $match: { createdAt: { $gte: "?date" } } }, { $group: { _id: "$status", total: { $sum: "$amount" } } }];
  const out = analyzePipeline(pipeline, { planSummary: "COLLSCAN", docsExamined: 1_150_000, collectionCount: 1_200_000 });
  assert.equal(out.verdict, "expected_cost");
  assert.ok(!out.suggestions.some((s) => s.includes("createIndex")), "no index is suggested when it cannot help");
  assert.ok(out.reasons.some((r) => r.includes("$group must read every matching document")));
  assert.ok(out.reasons.some((r) => r.includes("96%")));
});

test("without evidence, a filtered report needs checking", () => {
  const out = analyzePipeline([{ $match: { createdAt: "?date" } }, { $group: { _id: null } }], { planSummary: "COLLSCAN" });
  assert.equal(out.verdict, "check");
  assert.ok(out.suggestions.some((s) => s.includes("createIndex({ createdAt: 1 })")));
});

test("a $match after other stages can be improved", () => {
  const out = analyzePipeline([{ $project: { a: 1 } }, { $match: { a: "?string" } }]);
  assert.equal(out.verdict, "can_improve");
});

test("$lookup and a sort after $group are explained", () => {
  const out = analyzePipeline([
    { $match: { a: "?string" } },
    { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "u" } },
    { $group: { _id: "$u" } },
    { $sort: { total: -1 } },
  ]);
  assert.ok(out.suggestions.some((s) => s.includes('"users" has an index starting with "_id"')));
  assert.ok(out.reasons.some((r) => r.includes("runs in memory")));
});

test("stage shapes keep field names and hide values", () => {
  const stages = [
    { $match: { email: "secret@x.com" } },
    { $group: { _id: "$status", total: { $sum: "$amount" }, label: "secret-label" } },
    { $lookup: { from: "users", localField: "userId", foreignField: "_id", as: "u" } },
    { $limit: 25 },
  ].map(shapeStage);
  const text = JSON.stringify(stages);
  assert.ok(!text.includes("secret"));
  assert.ok(text.includes("$status") && text.includes("users") && !text.includes("25"));
});

test("slow profiler entries are grouped by shape", () => {
  const entry = (millis: number, email: string) => ({
    op: "query", ns: "shop_lab.orders", millis, ts: new Date(), appName: "app",
    command: { find: "orders", filter: { email } }, planSummary: "COLLSCAN",
  });
  const groups = groupSlowOperations([entry(2500, "a@x.com"), entry(4000, "b@x.com")]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.count, 2);
  assert.equal(groups[0]!.maxMillis, 4000);
  assert.ok(!JSON.stringify(groups).includes("@x.com"));
});

test("profiler advice: off, unreadable and fine", () => {
  const off = profilerAdvice({ level: 0, slowms: 100, sampleRate: 1 }, true, identity);
  assert.ok(off[0]!.commands.includes("db.setProfilingLevel(1, { slowms: 2000 })"));
  assert.ok(off[0]!.overhead);
  const unreadable = profilerAdvice(null, false, identity);
  assert.ok(unreadable.some((a) => a.commands.some((c) => c.includes('grantRolesToUser("agent"'))));
  assert.deepEqual(profilerAdvice({ level: 1, slowms: 2000, sampleRate: 1 }, true, identity), []);
});

test("reports are saved without connection strings and never overwritten", async () => {
  const dir = mkdtempSync(join(tmpdir(), "doctor-test-"));
  const at = new Date(2026, 11, 26, 15, 53);
  try {
    const report = { title: "Database status!", queries: [], projectId: "h/db" };
    await saveReport(dir, { ...report, summary: "uri mongodb+srv://u:p@h/db" }, at);
    await saveReport(dir, { ...report, summary: "second" }, at);
    const files = readdirSync(dir).sort();
    assert.deepEqual(files, ["2026-12-26_1553_database-status-2.md", "2026-12-26_1553_database-status.md"]);
    assert.ok(!readFileSync(join(dir, files[1]!), "utf8").includes("u:p@h"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("target identity comes from the URI", () => {
  assert.deepEqual(targetIdentityOf("mongodb://agent:not-a-real%40password@h:1/shop_lab?authSource=admin"), identity);
});

test("ESR: equality, then sort, then range", () => {
  const a = suggestIndex("orders", { status: "?string", createdAt: { $gte: "?date" } }, { amount: -1 });
  assert.deepEqual(a?.key, { status: 1, amount: -1, createdAt: 1 });
  assert.equal(a?.command, "db.orders.createIndex({ status: 1, amount: -1, createdAt: 1 })");
  const b = suggestIndex("orders", { tags: "?string", amount: { $gt: "?number" } }, { createdAt: -1 });
  assert.deepEqual(b?.key, { tags: 1, createdAt: -1, amount: 1 });
});

test("ESR: a sort on an equality field is not repeated", () => {
  assert.deepEqual(suggestIndex("o", { status: "?string" }, { status: 1, _id: -1 })?.key, { status: 1, _id: -1 });
});

test("regex: the other filters narrow first, the pattern is checked on what they leave", () => {
  const out = suggestIndex("orders", { email: { $regex: "?regex" }, status: "?string" }, { createdAt: -1 });
  assert.deepEqual(out?.key, { status: 1, createdAt: -1, email: 1 });
  assert.ok(out?.why.some((w) => w.includes("checked on every entry they leave")));
});

test("regex alone: honest that no index can narrow it", () => {
  const out = suggestIndex("orders", { email: { $regex: "?regex" } });
  assert.ok(out?.why.some((w) => w.includes("no index can narrow this pattern")));
});

test("a case-sensitive prefix regex works as a range", () => {
  const out = suggestIndex("orders", { name: { $regex: "?prefix-regex" }, status: "?string" }, { amount: -1 });
  assert.deepEqual(out?.key, { status: 1, amount: -1, name: 1 });
});

test("regex shapes keep only the kind of pattern", () => {
  assert.equal(toShape(/^abc/), "?prefix-regex");
  assert.equal(toShape(/abc/), "?regex");
  assert.equal(toShape(/^abc/i), "?regex");
  assert.deepEqual(toShape({ email: { $regex: "^a.*secret", $options: "i" } }), { email: { $regex: "?regex" } });
});

test("analyzeFind: skip needs a query change, not an index", () => {
  const out = analyzeFind(
    { collection: "orders", filter: {}, sort: { _id: 1 }, skip: "?number" },
    { planSummary: "IXSCAN { _id: 1 }", keysExamined: 500853, docsExamined: 20, returned: 20 }
  );
  assert.equal(out.suggestedIndex, undefined);
  assert.ok(out.rewrite?.includes("{ _id: { $gt: <last _id> } }"));
});

test("analyzeFind: a matching existing index is reported", () => {
  const out = analyzeFind(
    { collection: "orders", filter: { email: "?string" } },
    { planSummary: "COLLSCAN" },
    [{ name: "email_1", key: { email: 1 } }]
  );
  assert.equal(out.suggestedIndex?.existingIndex, "email_1");
});

test("the report is short: pattern and answer", () => {
  const text = renderReport(
    {
      title: "Slow reads",
      summary: "Reads are slow.",
      queries: [{ pattern: "find({ email })", app: "app_mobile", stats: "104 times, avg 3.7 s", answer: "No index on email.", fix: "db.orders.createIndex({ email: 1 })" }],
      projectId: "h/db",
    },
    new Date(2026, 11, 26)
  );
  assert.ok(text.includes("### 1. `find({ email })` (app_mobile)"));
  assert.ok(text.includes("**Fix:** `db.orders.createIndex({ email: 1 })`"));
  assert.ok(text.split("\n").length < 20);
});

// A suggestion as suggestIndex makes it: key in ESR order.
const parts = (equality: string[], sort: [string, 1 | -1][] = [], range: string[] = []) => {
  const key = Object.fromEntries([...equality.map((f) => [f, 1]), ...sort, ...range.map((f) => [f, 1])]);
  return { key, command: "", why: [], parts: { equality, sort, range } } as IndexSuggestion;
};
const plan = (items: [string, IndexSuggestion][], existing: Document[] = []) =>
  planIndexes("users", items.map(([id, suggestion]) => ({ id, suggestion })), existing);

test("one index for { user } and { user, age }", () => {
  const out = plan([["Q1", parts(["user"])], ["Q2", parts(["age", "user"])]]);
  assert.equal(out.recommendations.length, 1);
  assert.equal(out.recommendations[0]!.command, "db.users.createIndex({ user: 1, age: 1 })");
  assert.deepEqual(out.recommendations[0]!.serves.sort(), ["Q1", "Q2"]);
});

test("{ age } alone cannot share { user, age }", () => {
  const out = plan([["Q1", parts(["user", "age"])], ["Q2", parts(["user"])], ["Q3", parts(["age"])]]);
  assert.deepEqual(out.recommendations.map((r) => r.command), ["db.users.createIndex({ user: 1, age: 1 })", "db.users.createIndex({ age: 1 })"]);
});

test("a query with a sort shares an index only with the same equality fields", () => {
  const shared = plan([["Q1", parts(["user"], [["createdAt", -1]])], ["Q2", parts(["user"])]]);
  assert.equal(shared.recommendations.length, 1);
  const separate = plan([["Q1", parts(["user"], [["createdAt", -1]])], ["Q2", parts(["user", "age"])]]);
  assert.equal(separate.recommendations.length, 2);
});

test("an existing index that serves the query means no new index", () => {
  const out = plan([["Q1", parts(["user", "age"])], ["Q2", parts(["user"])]], [{ name: "age_1_user_1", key: { age: 1, user: 1 } }]);
  assert.deepEqual(out.recommendations.map((r) => r.serves), [["Q2"]]);
  assert.deepEqual(out.coveredByExisting, [{ collection: "users", index: "age_1_user_1", queries: ["Q1"] }]);
});

const card = (entries: [string, "low" | "high" | "medium" | "skewed", number][]) =>
  new Map(entries.map(([f, level, distinct]) => [f, { level, distinct, sampled: 1000, topShare: level === "low" ? 0.4 : 0.01 }]));
const planWith = (items: PlanItem[], existing: Document[] = [], cardinality?: Map<string, Cardinality>) =>
  planIndexes("users", items, existing, cardinality);

test("user_1 exists: { user, age } gets no new index, only advice for later", () => {
  const out = planWith([{ id: "Q1", suggestion: parts(["user", "age"]) }], [{ name: "user_1", key: { user: 1 } }]);
  assert.equal(out.recommendations.length, 0);
  assert.equal(out.coveredByExisting[0]!.index, "user_1");
  assert.equal(out.coveredByExisting[0]!.partly, true);
  assert.ok(out.coveredByExisting[0]!.upgradeIf.includes('replace "user_1" with db.users.createIndex({ user: 1, age: 1 })'));
});

test("user_1 exists, but { user, age } is frequent and reads too much: replace user_1", () => {
  const evidence = { count: 40, docsExamined: 80000, returned: 12 };
  const out = planWith([{ id: "Q1", suggestion: parts(["age", "user"]), evidence }], [{ name: "user_1", key: { user: 1 } }]);
  assert.equal(out.recommendations[0]!.command, "db.users.createIndex({ user: 1, age: 1 })");
  assert.deepEqual(out.recommendations[0]!.replaces, ["user_1"]);
});

test("an existing low-cardinality index does not count as serving the query", () => {
  const out = planWith(
    [{ id: "Q1", suggestion: parts(["status", "email"]) }],
    [{ name: "status_1", key: { status: 1 } }],
    card([["status", "low", 3], ["email", "high", 990]])
  );
  assert.equal(out.recommendations.length, 1);
  assert.deepEqual(out.recommendations[0]!.replaces, ["status_1"]);
});

test("low cardinality only: no index is suggested", () => {
  const out = planWith([{ id: "Q1", suggestion: parts(["status"]) }], [], card([["status", "low", 3]]));
  assert.equal(out.recommendations.length, 0);
  assert.ok(out.notSuggested[0]!.reason.includes('"status" has 3 distinct values'));
});

test("low cardinality with a sort is still suggested, with the reason", () => {
  const out = planWith([{ id: "Q1", suggestion: parts(["status"], [["amount", -1]]) }], [], card([["status", "low", 3]]));
  assert.equal(out.recommendations.length, 1);
  assert.ok(out.recommendations[0]!.why.some((w: string) => w.includes("gives the sort order")));
});

test("unique indexes are never called redundant", () => {
  const out = planWith([{ id: "Q1", suggestion: parts(["user", "age"]) }], [{ name: "user_unique", key: { user: 1 }, unique: true }]);
  assert.deepEqual(out.recommendations[0]!.replaces, []);
});

test("cardinality is measured from a sample, arrays element by element", () => {
  const docs = Array.from({ length: 200 }, (_, i) => ({ status: ["a", "b", "c"][i % 3], email: `u${i}`, items: [{ id: i }, { id: i + 1 }] }));
  const out = measureCardinality(docs, ["status", "email", "items.id", "missing"]);
  assert.deepEqual([out.get("status")!.level, out.get("status")!.distinct], ["low", 3]);
  assert.equal(out.get("email")!.level, "high");
  assert.equal(out.get("items.id")!.distinct, 201);
  assert.equal(out.get("missing")!.distinct, 1);
  assert.equal(measureCardinality(docs.slice(0, 20), ["status"]).get("status")!.level, "unknown");
  assert.deepEqual(sampleFields(["items", "items.id", "email"]), ["items", "email"]);
});

test("a reversed sort direction is the same index", () => {
  const out = plan([["Q1", parts(["user"], [["createdAt", -1]])], ["Q2", parts(["user"], [["createdAt", 1]])]]);
  assert.equal(out.recommendations.length, 1);
});

test("an exact search and a pattern search on the same field share one index", () => {
  const out = plan([["Q1", parts(["email"])], ["Q2", parts([], [], ["email"])]]);
  assert.equal(out.recommendations.length, 1);
  assert.deepEqual(out.recommendations[0]!.serves.sort(), ["Q1", "Q2"]);
});

const big = 1_200_000;

test("cardinality is not needed with a sort, a small collection, or a known result size", () => {
  const filterOnly = parts(["email"]);
  assert.equal(needsCardinality(parts(["status"], [["amount", -1]]), {}, big, 10000), false);
  assert.equal(needsCardinality(filterOnly, {}, 5000, 10000), false);
  assert.equal(needsCardinality(filterOnly, { returned: 3, complete: true }, big, 10000), false);
  assert.equal(needsCardinality(filterOnly, { returned: 101, complete: false }, big, 10000), true);
  assert.equal(needsCardinality(filterOnly, {}, big, 10000), true);
});

test("a query that returns most of the collection gets no index", () => {
  const out = planIndexes("orders", [{ id: "Q1", suggestion: parts(["status"]), evidence: { returned: 500000, complete: true } }], [], undefined, big);
  assert.equal(out.recommendations.length, 0);
  assert.ok(out.notSuggested[0]!.reason.includes("about 42% of the collection"));
});

test("a selective query gets its index straight away", () => {
  const out = planIndexes("orders", [{ id: "Q1", suggestion: parts(["email"]), evidence: { returned: 2, complete: true } }], [], undefined, big);
  assert.equal(out.recommendations[0]!.command, "db.orders.createIndex({ email: 1 })");
});

test("cardinality is sampled only when needed, and then reused from the cache", async () => {
  let samples = 0;
  const stored = new Map<string, Cardinality>();
  const target = {
    estimatedDocumentCount: async () => big,
    listIndexes: async () => [],
    sample: async () => ((samples += 1), Array.from({ length: 1000 }, (_, i) => ({ status: i % 3 }))),
  } as unknown as ReadOnlyTarget;
  const cache = {
    read: async (_c: string, fields: string[]) => new Map([...stored].filter(([f]) => fields.includes(f))),
    write: async (_c: string, measured: Map<string, Cardinality>) => void measured.forEach((v, f) => stored.set(f, v)),
  };
  const item = () => ({ id: "Q1", collection: "orders", analysis: { suggestedIndex: parts(["status"]) } });
  const options = { maxTimeMS: 5000, largeCollectionDocs: 10000, cache };

  const first = await planIndexesFor(target, [item()], new Map(), options);
  assert.equal(samples, 1);
  assert.equal(first.notSuggested.length, 1, "low cardinality, no sort: not suggested");
  await planIndexesFor(target, [item()], new Map(), options);
  assert.equal(samples, 1, "second time comes from the cache");

  const sorted = { id: "Q2", collection: "orders", analysis: { suggestedIndex: parts(["email"], [["createdAt", -1]]) } };
  stored.clear();
  await planIndexesFor(target, [sorted], new Map(), options);
  assert.equal(samples, 1, "a sorted query needs no sample");
});
