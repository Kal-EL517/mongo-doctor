import { createHash } from "node:crypto";

import type { Db } from "mongodb";

import { HISTORY_COLLECTION } from "../constants.ts";

export interface QueryShape {
  collection: string;
  filter?: unknown;
  sort?: unknown;
  pipeline?: unknown[];
}

export interface Observation {
  source: string;
  details: Record<string, unknown>;
}

interface HistoryEntry extends Observation {
  projectId: string;
  shapeHash: string;
  // Stored as text because shapes have keys that start with "$".
  shape: string;
  seenAt: Date;
}

// Returns what was known about this query shape, then saves the new observation.
export const recordQuery = async (agent: Db, projectId: string, queryShape: QueryShape, observation: Observation) => {
  const history = agent.collection<HistoryEntry>(HISTORY_COLLECTION);
  const { collection, filter, sort, pipeline } = queryShape;
  const shape = JSON.stringify(pipeline ? [collection, pipeline] : [collection, filter, sort]);
  const key = { projectId, shapeHash: createHash("sha256").update(shape).digest("hex") };

  await history.createIndex({ projectId: 1, shapeHash: 1, seenAt: -1 });
  const timesSeenBefore = await history.countDocuments(key);
  const options = { projection: { _id: 0, seenAt: 1, source: 1, details: 1 } };
  const first = await history.findOne(key, { ...options, sort: { seenAt: 1 } });
  const last = await history.findOne(key, { ...options, sort: { seenAt: -1 } });
  await history.insertOne({ ...key, ...observation, shape, seenAt: new Date() });

  return { timesSeenBefore, firstSeen: first?.seenAt, last };
};
