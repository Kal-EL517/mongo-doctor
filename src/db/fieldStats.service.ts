import type { Db } from "mongodb";

import { FIELD_STATS_COLLECTION } from "../constants.ts";
import type { Cardinality } from "../analysis/cardinality.ts";

interface FieldStats extends Cardinality {
  projectId: string;
  collection: string;
  field: string;
  measuredAt: Date;
}

export interface CardinalityCache {
  read: (collection: string, fields: string[]) => Promise<Map<string, Cardinality>>;
  write: (collection: string, stats: Map<string, Cardinality>) => Promise<void>;
}

// Measured cardinality is kept in the agent store, so a field is sampled again only after maxAgeDays.
export const createCardinalityCache = (agent: Db, projectId: string, maxAgeDays: number): CardinalityCache => {
  const stats = agent.collection<FieldStats>(FIELD_STATS_COLLECTION);
  return {
    read: async (collection, fields) => {
      const since = new Date(Date.now() - maxAgeDays * 86400000);
      const found = await stats.find({ projectId, collection, field: { $in: fields }, measuredAt: { $gte: since } }).toArray();
      return new Map(found.map(({ field, distinct, sampled, topShare, level, measuredAt }) => [field, { distinct, sampled, topShare, level, measuredAt }]));
    },
    write: async (collection, measured) => {
      if (!measured.size) return;
      await stats.createIndex({ projectId: 1, collection: 1, field: 1 }, { unique: true });
      await stats.bulkWrite(
        [...measured].map(([field, value]) => ({
          updateOne: {
            filter: { projectId, collection, field },
            update: { $set: { ...value, measuredAt: new Date() } },
            upsert: true,
          },
        }))
      );
    },
  };
};
