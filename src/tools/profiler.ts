import { MongoServerError, type Document } from "mongodb";

import { APP_NAME, PROFILE_READER_ROLE, SUGGESTED_SLOW_MS } from "../constants.ts";
import { analyzeFind } from "../analysis/esr.ts";
import { planIndexesFor, type PlanOptions } from "./indexPlan.ts";
import { analyzePipeline, shapeStage } from "../analysis/pipeline.ts";
import type { ReadOnlyTarget } from "../safety/readOnlyTarget.ts";
import { toShape } from "../safety/query.ts";

const PROFILE_READ_LIMIT = 1000;
const MAX_GROUPS = 10;

export interface ProfilerStatus {
  level: number;
  slowms: number;
  sampleRate: number;
}

export interface TargetIdentity {
  database: string;
  user: string;
  userDatabase: string;
}

// Reads the profiler setting and, when allowed, the slow operations it recorded. Changes nothing.
export const checkProfiler = async (target: ReadOnlyTarget, identity: TargetIdentity, minMillis: number, plan: PlanOptions) => {
  const { maxTimeMS } = plan;
  const status = await readStatus(target);

  let readable = true;
  let slowQueries: ReturnType<typeof groupSlowOperations> = [];
  let coverage: Document | undefined;
  let indexPlan: Awaited<ReturnType<typeof planIndexesFor>> | undefined;
  try {
    const [oldest] = await target.find("system.profile", {}, { projection: { ts: 1 }, sort: { $natural: 1 }, limit: 1, maxTimeMS });
    const entries = await target.find(
      "system.profile",
      { millis: { $gte: minMillis }, appName: { $ne: APP_NAME } },
      { sort: { $natural: -1 }, limit: PROFILE_READ_LIMIT, maxTimeMS }
    );
    coverage = oldest?.ts && {
      oldestEntryAt: oldest.ts,
      hoursBack: Math.round(((Date.now() - (oldest.ts as Date).getTime()) / 3600000) * 10) / 10,
      note: "system.profile is a small capped collection: older entries are overwritten, so it only shows this period.",
    };
    const counts = new Map<string, number | null>();
    const indexes = new Map<string, Document[] | undefined>();
    for (const entry of entries) {
      const collection = collectionOf(entry.ns);
      if (counts.has(collection)) continue;
      counts.set(collection, await countOrNull(target, collection, maxTimeMS));
      indexes.set(collection, await target.listIndexes(collection, maxTimeMS).catch(() => undefined));
    }
    slowQueries = groupSlowOperations(entries, counts, indexes);
    slowQueries.forEach((query, at) => (query.id = `Q${at + 1}`));
    indexPlan = await planIndexesFor(target, slowQueries, indexes, plan);
  } catch (error) {
    if (!(error instanceof MongoServerError && error.codeName === "Unauthorized")) throw error;
    readable = false;
  }

  return {
    database: identity.database,
    status,
    readable,
    minMillis,
    coverage,
    slowQueries,
    indexPlan,
    advice: profilerAdvice(status, readable, identity),
  };
};

export const profilerAdvice = (status: ProfilerStatus | null, readable: boolean, identity: TargetIdentity) => {
  const advice: { problem: string; why: string; overhead?: string; commands: string[] }[] = [];
  const turnOn = [
    `use ${identity.database}`,
    `// Record only operations slower than ${SUGGESTED_SLOW_MS / 1000} seconds`,
    `db.setProfilingLevel(1, { slowms: ${SUGGESTED_SLOW_MS} })`,
    "db.getProfilingStatus()",
    "// To turn it off later:",
    "db.setProfilingLevel(0)",
  ];
  const overhead =
    `Level 1 writes one small document for each operation slower than ${SUGGESTED_SLOW_MS} ms into a small capped collection, so the extra load is low. ` +
    "slowms is server-wide: it also sets which operations the mongod log reports as slow (default 100 ms). " +
    "Never use level 2 on a busy server: it records every operation. On a replica set, the setting applies to the node where you run it.";

  if (status?.level === 0) {
    advice.push({
      problem: "The profiler is off, so there is no record of slow queries that already finished.",
      why: "With it on, the agent can see which queries were slow, how long they took and how many documents they read.",
      overhead,
      commands: turnOn,
    });
  }
  if (status?.level === 2) {
    advice.push({
      problem: "The profiler is at level 2 and records every operation.",
      why: "That adds noticeable load. Level 1 is enough to find slow queries.",
      overhead,
      commands: turnOn,
    });
  }
  if (status === null && !readable) {
    advice.push({
      problem: "The agent cannot see the profiler setting or its data.",
      why: "Ask the database administrator to check it with the commands below, and turn it on if it is off.",
      overhead,
      commands: turnOn,
    });
  }
  if (!readable) {
    advice.push({
      problem: `The user "${identity.user}" cannot read the profiler data.`,
      why: "Reading it is a read-only action. This role allows only that, on one database.",
      commands: [
        "use admin",
        `db.createRole({ role: "${PROFILE_READER_ROLE}", privileges: [{ resource: { db: "${identity.database}", collection: "system.profile" }, actions: ["find"] }], roles: [] })`,
        `use ${identity.userDatabase}`,
        `db.grantRolesToUser("${identity.user}", [{ role: "${PROFILE_READER_ROLE}", db: "admin" }])`,
      ],
    });
  }
  if (status && status.sampleRate < 1) {
    advice.push({
      problem: `Only ${status.sampleRate * 100}% of slow operations are recorded (sampleRate).`,
      why: "Counts are lower than the real numbers.",
      commands: [],
    });
  }
  return advice;
};

// Groups profiler entries by query shape and keeps the most expensive groups first.
export const groupSlowOperations = (
  entries: Document[],
  counts: Map<string, number | null> = new Map(),
  indexes: Map<string, Document[] | undefined> = new Map()
) => {
  const groups = new Map<string, Document>();
  for (const entry of entries) {
    const shape = describe(entry);
    const key = JSON.stringify(shape);
    const group = groups.get(key) ?? { ...shape, count: 0, totalMillis: 0, maxMillis: 0, apps: new Set<string>() };
    group.count += 1;
    group.totalMillis += entry.millis ?? 0;
    group.apps.add(entry.appName ?? "unknown");
    if ((entry.millis ?? 0) >= group.maxMillis) {
      Object.assign(group, {
        maxMillis: entry.millis ?? 0,
        slowest: {
          at: entry.ts,
          planSummary: entry.planSummary,
          docsExamined: entry.docsExamined,
          keysExamined: entry.keysExamined,
          returned: entry.nreturned,
          usedDisk: entry.usedDisk === true,
          // The first batch is the whole result only when the cursor finished and no limit cut it.
          complete: entry.cursorExhausted === true && !(entry.command?.limit && entry.nreturned >= entry.command.limit),
          hasSortStage: entry.hasSortStage === true,
        },
      });
    }
    if (!group.lastSeenAt || entry.ts > group.lastSeenAt) group.lastSeenAt = entry.ts;
    groups.set(key, group);
  }

  return [...groups.values()]
    .sort((a, b) => b.totalMillis - a.totalMillis)
    .slice(0, MAX_GROUPS)
    .map(({ apps, totalMillis, ...group }): Document => ({
      ...group,
      avgMillis: Math.round(totalMillis / group.count),
      apps: [...apps],
      minutesAgo: group.lastSeenAt ? Math.round((Date.now() - group.lastSeenAt.getTime()) / 60000) : undefined,
      analysis:
        group.kind === "aggregate"
          ? analyzePipeline(group.pipeline, {
              ...group.slowest,
              collection: group.collection,
              collectionCount: counts.get(group.collection) ?? null,
            })
          : group.kind === "find"
            ? analyzeFind(group as never, group.slowest, indexes.get(group.collection))
            : undefined,
    }));
};

const describe = (entry: Document): Document => {
  const command = entry.op === "getmore" ? (entry.originatingCommand ?? {}) : (entry.command ?? {});
  const collection = collectionOf(entry.ns);
  if (command.find) {
    return { kind: "find", collection, filter: toShape(command.filter ?? {}), sort: command.sort ?? null, skip: command.skip ? "?number" : undefined };
  }
  if (command.aggregate) return { kind: "aggregate", collection, pipeline: (command.pipeline ?? []).map(shapeStage) };
  if (entry.op === "update" || entry.op === "remove") return { kind: entry.op, collection, filter: toShape(command.q ?? {}) };
  return { kind: entry.op, collection, command: Object.keys(command)[0] };
};

const readStatus = async (target: ReadOnlyTarget): Promise<ProfilerStatus | null> => {
  try {
    const result = await target.command({ profile: -1 });
    return { level: result.was, slowms: result.slowms, sampleRate: result.sampleRate };
  } catch (error) {
    if (error instanceof MongoServerError && error.codeName === "Unauthorized") return null;
    throw error;
  }
};

const countOrNull = async (target: ReadOnlyTarget, collection: string, maxTimeMS: number) => {
  try {
    return await target.estimatedDocumentCount(collection, maxTimeMS);
  } catch {
    return null;
  }
};

function collectionOf(namespace: string | undefined): string {
  return String(namespace ?? "").split(".").slice(1).join(".");
}
