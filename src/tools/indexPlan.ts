import type { Document } from "mongodb";

import { measureCardinality, sampleFields, SAMPLE_SIZE, type Cardinality } from "../analysis/cardinality.ts";
import { attachIndexPlan, evidenceOf, needsCardinality, type IndexSuggestion } from "../analysis/esr.ts";
import type { CardinalityCache } from "../db/fieldStats.service.ts";
import type { ReadOnlyTarget } from "../safety/readOnlyTarget.ts";

export interface PlanOptions {
  maxTimeMS: number;
  largeCollectionDocs: number;
  cache?: CardinalityCache;
}

// Plans indexes for analyzed queries. Cardinality is the worst case: it is read only for queries
// whose own numbers cannot show how selective they are, and then from the cache when possible.
export const planIndexesFor = async (
  target: ReadOnlyTarget,
  items: Document[],
  indexes: Map<string, Document[] | undefined>,
  options: PlanOptions
) => {
  const { maxTimeMS, largeCollectionDocs, cache } = options;
  const counts = new Map<string, number | null>();
  const fields = new Map<string, Set<string>>();

  for (const item of items) {
    const suggestion = item.analysis?.suggestedIndex as IndexSuggestion | undefined;
    if (!suggestion) continue;
    const { collection } = item;
    if (!counts.has(collection)) counts.set(collection, await target.estimatedDocumentCount(collection, maxTimeMS).catch(() => null));
    if (!indexes.has(collection)) indexes.set(collection, await target.listIndexes(collection, maxTimeMS).catch(() => undefined));
    if (!needsCardinality(suggestion, evidenceOf(item), counts.get(collection) ?? null, largeCollectionDocs)) continue;
    const set = fields.get(collection) ?? new Set<string>();
    Object.keys(suggestion.key).forEach((field) => set.add(field));
    fields.set(collection, set);
  }

  const cardinality = new Map<string, Map<string, Cardinality> | undefined>();
  for (const [collection, set] of fields) {
    cardinality.set(collection, await readCardinality(collection, [...set], counts.get(collection) ?? 0));
  }
  return attachIndexPlan(items, indexes, cardinality, counts);

  async function readCardinality(collection: string, wanted: string[], count: number) {
    const known = (await cache?.read(collection, wanted).catch(() => undefined)) ?? new Map<string, Cardinality>();
    const missing = wanted.filter((field) => !known.has(field));
    if (!missing.length || !count) return known;
    try {
      // $sample as the first stage picks random documents without scanning when it asks for under 5%
      // of the collection, which holds for 1,000 documents from any collection over 20,000.
      const docs = await target.sample(collection, sampleFields(missing), Math.min(SAMPLE_SIZE, count), maxTimeMS);
      const measured = measureCardinality(docs, missing);
      await cache?.write(collection, measured).catch(() => undefined);
      for (const [field, value] of measured) known.set(field, { ...value, measuredAt: new Date() });
    } catch {
      // Views and other failures: plan with what is known.
    }
    return known;
  }
};
