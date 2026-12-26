import type { Document } from "mongodb";

import { suggestIndex } from "./esr.ts";
import { toShape } from "../safety/query.ts";

export type Verdict = "can_improve" | "expected_cost" | "check";

export interface Evidence {
  planSummary?: string;
  docsExamined?: number;
  returned?: number;
  millis?: number;
  usedDisk?: boolean;
  collectionCount?: number | null;
  collection?: string;
}

// Stages that must read all of their input before they return anything.
const BLOCKING_STAGES = ["$group", "$bucket", "$bucketAuto", "$sortByCount", "$count", "$facet", "$setWindowFields"];
const INDEX_FIRST_STAGES = ["$match", "$geoNear", "$search", "$searchMeta", "$vectorSearch", "$sort", "$limit"];
const MOST_OF_COLLECTION = 0.5;

// Hides values but keeps stage names, field names, field paths ("$amount") and $lookup collection names.
export const shapeStage = (stage: Document): Document => {
  const [name, body] = Object.entries(stage)[0] ?? [];
  if (!name) return {};
  if (name === "$sort") return stage;
  if (name === "$limit" || name === "$skip") return { [name]: "?number" };
  if (name === "$match") return { $match: toShape(body) };
  if (name === "$unwind") return { $unwind: typeof body === "string" ? body : { path: body?.path } };
  if (name === "$lookup") {
    const { from, localField, foreignField, as, pipeline } = body ?? {};
    return {
      $lookup: { from, localField, foreignField, as, ...(pipeline && { pipeline: pipeline.map(shapeStage) }) },
    };
  }
  return { [name]: shapeExpression(body) };
};

// Explains, in plain words, why an aggregation takes the time it takes and whether that can change.
export const analyzePipeline = (pipeline: Document[], evidence: Evidence = {}) => {
  const names = pipeline.map((stage) => Object.keys(stage)[0] ?? "");
  const reasons: string[] = [];
  const suggestions: string[] = [];
  let canImprove = false;

  const matchAt = names.indexOf("$match");
  const blocking = names.filter((name) => BLOCKING_STAGES.includes(name));
  const fraction =
    evidence.docsExamined !== undefined && evidence.collectionCount
      ? evidence.docsExamined / evidence.collectionCount
      : undefined;

  if (matchAt > 0 && !INDEX_FIRST_STAGES.includes(names[0]!)) {
    canImprove = true;
    reasons.push(`The first stage is ${names[0]}, so no index is used and every document goes through it.`);
    suggestions.push(
      "If the $match filters on stored fields (not on fields made by earlier stages), move it to the start, so it can use an index and drop documents early."
    );
  }
  if (matchAt === -1 && blocking.length) {
    reasons.push("There is no $match, so the report reads the whole collection every time it runs.");
  }

  for (const name of blocking) {
    reasons.push(
      `${name} must read every matching document before it can return its first result. An index cannot skip that work; the time grows with the number of documents matched.`
    );
  }

  pipeline.forEach((stage, at) => {
    const name = names[at];
    if (name === "$lookup") {
      const { from, foreignField } = stage.$lookup ?? {};
      reasons.push(`$lookup reads "${from}" once for each document that reaches it.`);
      if (from && foreignField) {
        suggestions.push(`Check that "${from}" has an index starting with "${foreignField}"; without it each lookup scans "${from}".`);
      }
    }
    if (name === "$unwind") {
      reasons.push("$unwind turns each array element into its own document, multiplying the work of later stages.");
    }
    if (name === "$sort" && names.slice(0, at).some((n) => [...BLOCKING_STAGES, "$unwind", "$lookup"].includes(n))) {
      reasons.push(
        "This $sort runs in memory on intermediate results, so no index can help. Above 100 MB per stage it writes to disk."
      );
    }
    if (name === "$facet") reasons.push("$facet sub-pipelines cannot use indexes.");
    if (name === "$out" || name === "$merge") reasons.push(`${name} writes the results to a collection, which adds write load.`);
  });

  if (evidence.usedDisk) reasons.push("It used disk for temporary data, which is much slower than memory.");

  if (fraction !== undefined) {
    reasons.push(
      `It examined ${evidence.docsExamined} of about ${evidence.collectionCount} documents (${Math.round(fraction * 100)}%).`
    );
  }

  const readsMost = (fraction !== undefined && fraction >= MOST_OF_COLLECTION) || matchAt === -1;
  let verdict: Verdict = "check";
  if (canImprove) verdict = "can_improve";
  else if (blocking.length && readsMost) verdict = "expected_cost";

  if (verdict === "expected_cost") {
    suggestions.push(
      "The time is the size of the work, not a missing index. To reduce it: run it at quiet times or on a secondary, run it less often, or keep running totals (for example daily totals updated by a scheduled job) instead of recomputing from all documents."
    );
  }
  if (matchAt === 0 && verdict !== "expected_cost" && evidence.planSummary?.includes("COLLSCAN")) {
    const nextSort = names[1] === "$sort" ? pipeline[1]!.$sort : undefined;
    const index = suggestIndex(evidence.collection ?? "collection", pipeline[0]!.$match, nextSort);
    if (index) suggestions.push(`If the $match selects a small part of the collection, this index (ESR) helps: ${index.command}`);
  }
  if (verdict === "check" && blocking.length) {
    suggestions.push(
      "Whether an index helps depends on how much of the collection the $match selects. If the report covers most of the data, the time is expected."
    );
  }

  return { verdict, stages: names, reasons, suggestions };
};

function shapeExpression(value: unknown): unknown {
  if (typeof value === "string" && value.startsWith("$")) return value;
  if (Array.isArray(value)) return value.map(shapeExpression);
  const isPlainObject =
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Date) &&
    !(value instanceof RegExp) &&
    !(value as { _bsontype?: string })._bsontype;
  if (isPlainObject) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shapeExpression(item)]));
  }
  return toShape(value);
}
