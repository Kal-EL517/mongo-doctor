import { MongoServerError, type Document } from "mongodb";

import { PROFILE_SCAN_LIMIT } from "../constants.ts";
import { analyzeFind } from "../analysis/esr.ts";
import { planIndexesFor } from "./indexPlan.ts";
import type { CardinalityCache } from "../db/fieldStats.service.ts";
import { parseQueryPart, toShape } from "../safety/query.ts";
import type { ReadOnlyTarget } from "../safety/readOnlyTarget.ts";

export interface ExplainInput {
  collection: string;
  filter: Record<string, unknown>;
  sort?: Record<string, 1 | -1>;
  projection?: Record<string, unknown>;
  limit?: number;
  execute?: boolean;
}

export interface ExplainOptions {
  largeCollectionDocs: number;
  maxTimeMS: number;
  // Asks the person directly. The model cannot answer this.
  askUser: (message: string) => Promise<boolean>;
  cache?: CardinalityCache;
}

export const safeExplain = async (target: ReadOnlyTarget, input: ExplainInput, options: ExplainOptions) => {
  const { collection, sort, limit, execute = false } = input;
  const { maxTimeMS, largeCollectionDocs } = options;
  if (collection.startsWith("system.")) throw new Error("System collections cannot be queried.");

  const filter = parseQueryPart(input.filter);
  const command: Document = { find: collection, filter };
  if (sort) command.sort = sort;
  if (input.projection) command.projection = parseQueryPart(input.projection);
  if (limit) command.limit = limit;
  const queryShape = { collection, filter: toShape(filter), sort: sort ?? null };

  const indexes = await target.listIndexes(collection, maxTimeMS).catch(() => undefined);
  // The index plan checks existing indexes and the fields' cardinality before suggesting anything.
  const withIndexPlan = async (analysis: Document, evidence: Document) => {
    const item: Document = { id: "query", collection, analysis, ...evidence };
    const indexPlan = await planIndexesFor(target, [item], new Map([[collection, indexes]]), { maxTimeMS, largeCollectionDocs, cache: options.cache });
    return { analysis: item.analysis, indexPlan };
  };

  // 1. Reuse what the profiler already recorded.
  let note: string | undefined;
  if (!execute) {
    try {
      const profiled = await findProfiled(target, collection, filter, sort, maxTimeMS);
      if (profiled) {
        const analysis = analyzeFind(queryShape, profiled.newest, indexes);
        const planned = await withIndexPlan(analysis, { count: profiled.samples, slowest: profiled.newest });
        return { source: "profiler", queryShape, executed: false, ...profiled, ...planned };
      }
    } catch (error) {
      if (!(error instanceof MongoServerError && error.codeName === "Unauthorized")) throw error;
      note = "No access to system.profile, so profiler statistics were not checked.";
    }
  }

  // 2. Plan only. The planner may run short trials, but not the whole query.
  const planned = await target.command({ explain: command, verbosity: "queryPlanner", maxTimeMS });
  const plan = summarizePlan(planned.queryPlanner?.winningPlan);
  const documentCount = await countDocuments(target, collection, maxTimeMS);
  const isLarge = documentCount === null || documentCount > largeCollectionDocs;
  const planEvidence = { planSummary: hasStage(plan, "COLLSCAN") ? "COLLSCAN" : "IXSCAN", hasSortStage: hasStage(plan, "SORT") };
  const indexed = await withIndexPlan(analyzeFind(queryShape, planEvidence, indexes), {});
  const result = { source: "queryPlanner", queryShape, documentCount, isLarge, plan, ...indexed, note };

  if (!execute) return { ...result, executed: false };

  // 3. Execute. A large collection needs approval, whatever the plan is.
  if (isLarge) {
    const approved = await options.askUser(
      `Run this query on "${collection}" (${documentCount ?? "unknown number of"} documents)?\n` +
        `Plan: ${JSON.stringify(plan)}\nIt stops after ${maxTimeMS} ms.`
    );
    if (!approved) {
      return { ...result, executed: false, reason: "Large collection and the user did not approve." };
    }
  }

  const executed = await target.command({ explain: command, verbosity: "executionStats", maxTimeMS });
  const executionStats = executed.executionStats;
  const stats = {
    returned: executionStats?.nReturned,
    keysExamined: executionStats?.totalKeysExamined,
    docsExamined: executionStats?.totalDocsExamined,
    millis: executionStats?.executionTimeMillis,
  };
  // explain runs the query to the end (or its limit), so returned is the whole result unless the limit was reached.
  const complete = !limit || (stats.returned ?? 0) < limit;
  const measured = await withIndexPlan(analyzeFind(queryShape, { ...planEvidence, ...stats }, indexes), { stats: { ...stats, complete } });
  return { ...result, executed: true, stats, ...measured };
};

const hasStage = (plan: Document | null, stage: string): boolean =>
  Boolean(plan) && (plan!.stage === stage || (plan!.inputs ?? []).some((input: Document) => hasStage(input, stage)));

// Keeps stage and index names only, because other plan fields contain query values.
export const summarizePlan = (node: Document | undefined): Document | null => {
  if (!node) return null;
  const plan: Document = node.queryPlan ?? node.winningPlan ?? node;
  const inputs = [plan.inputStage, ...(plan.inputStages ?? []), ...(plan.shards ?? [])]
    .filter(Boolean)
    .map(summarizePlan);
  return {
    stage: plan.stage,
    ...(plan.indexName && { indexName: plan.indexName, keyPattern: plan.keyPattern }),
    ...(inputs.length && { inputs }),
  };
};

const countDocuments = async (target: ReadOnlyTarget, collection: string, maxTimeMS: number): Promise<number | null> => {
  try {
    return await target.estimatedDocumentCount(collection, maxTimeMS);
  } catch {
    // Views cannot be counted this way. Unknown size is treated as large.
    return null;
  }
};

const findProfiled = async (
  target: ReadOnlyTarget,
  collection: string,
  filter: Document,
  sort: Document | undefined,
  maxTimeMS: number
) => {
  const wanted = JSON.stringify([toShape(filter), sort ?? null]);
  const recent = await target.find(
    "system.profile",
    { ns: `${target.databaseName}.${collection}`, op: "query", "command.find": collection },
    { sort: { $natural: -1 }, limit: PROFILE_SCAN_LIMIT, maxTimeMS }
  );
  const matches = recent.filter(
    (e) => JSON.stringify([toShape(e.command.filter ?? {}), e.command.sort ?? null]) === wanted
  );
  const newest = matches[0];
  if (!newest) return null;

  return {
    samples: matches.length,
    newestAt: newest.ts as Date,
    ageMinutes: Math.round((Date.now() - (newest.ts as Date).getTime()) / 60000),
    maxMillis: Math.max(...matches.map((e) => e.millis)),
    newest: {
      millis: newest.millis,
      docsExamined: newest.docsExamined,
      keysExamined: newest.keysExamined,
      returned: newest.nreturned,
      planSummary: newest.planSummary,
      hasSortStage: newest.hasSortStage === true,
    },
  };
};
