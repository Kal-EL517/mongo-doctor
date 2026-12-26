import { BSON, type Document } from "mongodb";

// How many different values a field has, measured on a random sample. Only counts leave this file.
export type CardinalityLevel = "low" | "skewed" | "medium" | "high" | "unknown";

export interface Cardinality {
  distinct: number;
  sampled: number;
  // Share of the most common value, for example 0.34 when one value is in 34% of documents.
  topShare: number;
  level: CardinalityLevel;
  measuredAt?: Date;
}

export const SAMPLE_SIZE = 1000;
const MIN_SAMPLE = 100;
const LOW_DISTINCT = 10;
const SKEWED_SHARE = 0.3;
const HIGH_RATIO = 0.5;

export const measureCardinality = (docs: Document[], fields: string[]): Map<string, Cardinality> => {
  const result = new Map<string, Cardinality>();
  for (const field of fields) {
    const counts = new Map<string, number>();
    let values = 0;
    for (const doc of docs) {
      for (const value of valuesAt(doc, field.split("."))) {
        const key = value === undefined ? "missing" : BSON.EJSON.stringify(value, { relaxed: false });
        counts.set(key, (counts.get(key) ?? 0) + 1);
        values++;
      }
    }
    const distinct = counts.size;
    const topShare = values ? Math.max(...counts.values()) / values : 0;
    result.set(field, { distinct, sampled: docs.length, topShare: Math.round(topShare * 100) / 100, level: levelOf(distinct, topShare, docs.length) });
  }
  return result;
};

// Fields to project for a sample: a field inside another listed field is already included.
export const sampleFields = (fields: string[]): string[] =>
  [...new Set(fields)].filter((field, _at, all) => !all.some((other) => other !== field && field.startsWith(`${other}.`)));

function levelOf(distinct: number, topShare: number, sampled: number): CardinalityLevel {
  if (sampled < MIN_SAMPLE) return "unknown";
  if (distinct <= LOW_DISTINCT) return "low";
  if (topShare >= SKEWED_SHARE) return "skewed";
  return distinct / sampled >= HIGH_RATIO ? "high" : "medium";
}

// Array elements are indexed one by one, so they are counted one by one.
function valuesAt(value: unknown, path: string[]): unknown[] {
  if (Array.isArray(value)) {
    const items = value.flatMap((item) => valuesAt(item, path));
    return items.length ? items : [undefined];
  }
  if (!path.length) return [value];
  if (typeof value !== "object" || value === null) return [undefined];
  return valuesAt((value as Document)[path[0]!], path.slice(1));
}
