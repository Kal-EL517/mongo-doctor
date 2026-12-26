import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MongoNetworkError, MongoServerError, MongoServerSelectionError } from "mongodb";
import { z } from "zod";
import { join, resolve } from "node:path";

import { AvailableWorkloads, CARDINALITY_MAX_AGE_DAYS, SUGGESTED_SLOW_MS } from "./constants.ts";
import { checkAgentPermissions, checkTargetPermissions, readAuthInfo } from "./safety/permissions.ts";
import { oneAtATime } from "./safety/queue.ts";
import { safeExplain } from "./tools/explain.ts";
import { getIndexes } from "./tools/indexes.ts";
import { checkHealth } from "./tools/health.ts";
import { checkProfiler } from "./tools/profiler.ts";
import { saveReport } from "./tools/report.ts";
import { connect } from "./db/connections.ts";
import { findProject, projectIdOf, saveProject, targetIdentityOf } from "./db/project.service.ts";
import { createCardinalityCache } from "./db/fieldStats.service.ts";
import { recordQuery, type Observation, type QueryShape } from "./db/history.service.ts";
import { loadEnv } from "./config/env.ts";

// stdout carries the MCP protocol, so all logging goes to stderr.
const main = async () => {
  const env = loadEnv();
  const db = await connect(env);
  // No target query runs until its user has been shown to be read-only.
  let isTargetChecked = false;
  const ensureTarget = async () => {
    if (isTargetChecked) return;
    // A failed first connection closes the client, so connect explicitly each time.
    await db.target.connect();
    checkTargetPermissions(await readAuthInfo(db.target)).forEach((w) => console.error(`Warning: ${w}`));
    isTargetChecked = true;
  };
  const onTarget = <T>(job: () => Promise<T>) =>
    reply(() =>
      oneAtATime(async () => {
        await ensureTarget();
        return job();
      })
    );

  try {
    checkAgentPermissions(await readAuthInfo(db.agent)).forEach((w) => console.error(`Warning: ${w}`));
    await ensureTarget().catch((error: unknown) => {
      if (!isUnreachable(error)) throw error;
      console.error("Warning: the target database cannot be reached right now.");
    });
  } catch (error) {
    await db.close();
    throw error;
  }

  const server = new McpServer({ name: "mongo-doctor", version: "0.1.0" });
  const projectId = projectIdOf(env.TARGET_MONGO_URI);
  const identity = targetIdentityOf(env.TARGET_MONGO_URI);
  const cache = createCardinalityCache(db.agent, projectId, CARDINALITY_MAX_AGE_DAYS);
  const plan = { maxTimeMS: env.QUERY_MAX_TIME_MS, largeCollectionDocs: env.LARGE_COLLECTION_DOCS, cache };
  const reportsDir = resolve(join(import.meta.dirname, ".."), env.REPORTS_DIR);
  // History is a bonus. If the agent store fails, the analysis is still returned.
  const remember = (queryShape: QueryShape, observation: Observation) =>
    recordQuery(db.agent, projectId, queryShape, observation).catch(() => "History could not be read or saved.");

  const collection = z.string().min(1).describe("Collection name in the target database");

  const askUser = async (message: string) => {
    if (!server.server.getClientCapabilities()?.elicitation) return false;
    const answer = await server.server.elicitInput(
      {
        message,
        requestedSchema: {
          type: "object",
          properties: { approve: { type: "boolean", title: "Run it" } },
          required: ["approve"],
        },
      },
      { timeout: 300000 }
    );
    return answer.action === "accept" && answer.content?.approve === true;
  };

  server.registerTool(
    "explain_query",
    {
      description:
        "Analyze a find query safely. Returns profiler statistics if present, else the query plan. " +
        "Set execute only when real execution statistics are needed.",
      inputSchema: {
        collection,
        filter: z.record(z.string(), z.unknown()).describe("Extended JSON allowed, e.g. {\"$date\": \"...\"}"),
        sort: z.record(z.string(), z.union([z.literal(1), z.literal(-1)])).optional(),
        projection: z.record(z.string(), z.unknown()).optional(),
        limit: z.number().int().positive().optional(),
        execute: z.boolean().optional(),
      },
    },
    (input) =>
      onTarget(async () => {
        const result = await safeExplain(db.target, input, {
          largeCollectionDocs: env.LARGE_COLLECTION_DOCS,
          maxTimeMS: env.QUERY_MAX_TIME_MS,
          askUser,
          cache,
        });
        const { queryShape, source, ...details } = result;
        return { ...result, history: await remember(queryShape, { source, details }) };
      })
  );

  server.registerTool(
    "check_health",
    {
      description:
        "Start here when the database is slow or down: long-running and waiting operations, " +
        "queues, connections, memory and CPU cores.",
      inputSchema: { longRunningSeconds: z.number().int().positive().default(5) },
    },
    (input) =>
      onTarget(async () => {
        const health = await checkHealth(db.target, input.longRunningSeconds, plan);
        // Several copies of one query in a snapshot are recorded once.
        const seen = new Map<string, unknown>();
        const longRunning = [];
        for (const operation of health.longRunning) {
          const { queryShape, seconds, planSummary } = operation as {
            queryShape?: QueryShape;
            seconds: number;
            planSummary?: string;
          };
          const key = JSON.stringify(queryShape);
          if (queryShape && !seen.has(key)) {
            seen.set(key, await remember(queryShape, { source: "longRunning", details: { seconds, planSummary } }));
          }
          longRunning.push({ ...operation, history: seen.get(key) });
        }
        return { ...health, longRunning };
      })
  );

  server.registerTool(
    "check_profiler",
    {
      description:
        "Check whether the profiler is on and readable, and list the slow operations it recorded, grouped by query shape. " +
        "Aggregations come with an analysis of why they take time. Returns the commands to turn the profiler on if it is off. Changes nothing.",
      inputSchema: { minMillis: z.number().int().positive().default(SUGGESTED_SLOW_MS) },
    },
    (input) =>
      onTarget(async () => {
        const result = await checkProfiler(db.target, identity, input.minMillis, plan);
        const slowQueries = [];
        for (const query of result.slowQueries) {
          const { collection, filter, sort, pipeline, count, maxMillis, avgMillis, slowest } = query;
          const isQuery = query.kind === "find" || query.kind === "aggregate";
          const details = { count, maxMillis, avgMillis, planSummary: slowest?.planSummary };
          const history = isQuery && (await remember({ collection, filter, sort, pipeline }, { source: "profiler", details }));
          slowQueries.push({ ...query, history: history || undefined });
        }
        return { ...result, slowQueries };
      })
  );

  server.registerTool(
    "save_report",
    {
      description:
        "Save a short report at the end of every investigation: each query pattern and its answer. " +
        "Keep it short; no long explanations.",
      inputSchema: {
        title: z.string().min(1).max(100),
        summary: z.string().min(1).max(400).describe("Two or three sentences: the state and the main cause"),
        queries: z
          .array(
            z.object({
              pattern: z.string().min(1).max(300).describe("Query shape with placeholders, e.g. find({ status, createdAt >= ? }).sort({ amount: -1 })"),
              app: z.string().max(60).optional(),
              stats: z.string().max(160).optional().describe("e.g. 27 times, avg 11.6 s, reads 1.2M docs, returns 50"),
              answer: z.string().min(1).max(500).describe("Why it is slow, in one or two sentences"),
              fix: z.string().max(300).optional().describe("Suggested ESR index command or query change, for a person to apply"),
            })
          )
          .max(15),
        notes: z.array(z.string().max(200)).max(5).optional(),
      },
    },
    (input) => reply(() => saveReport(reportsDir, { ...input, projectId }))
  );

  server.registerTool(
    "get_indexes",
    { description: "List indexes and the document count of a collection.", inputSchema: { collection } },
    (input) => onTarget(() => getIndexes(db.target, input.collection, env.QUERY_MAX_TIME_MS))
  );

  server.registerTool(
    "save_project",
    {
      description: "Save what the project is, its important collections and its workload.",
      inputSchema: {
        definition: z.string().min(1).max(4000),
        importantCollections: z.array(z.object({ name: z.string().min(1), purpose: z.string().optional() })),
        workload: z.enum(AvailableWorkloads),
      },
    },
    (input) =>
      reply(async () => {
        await saveProject(db.agent, { _id: projectId, ...input });
        return { saved: projectId };
      })
  );

  server.registerTool(
    "get_project",
    { description: "Read the saved project details for this target database." },
    () => reply(async () => (await findProject(db.agent, projectId)) ?? { saved: false })
  );

  await server.connect(new StdioServerTransport());
};

// Server error messages can quote query values, so only their code name is returned.
const reply = async (job: () => Promise<unknown>) => {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await job()) }] };
  } catch (error) {
    const text = isUnreachable(error)
      ? "Cannot reach the target database. If mongod is down it cannot be queried: check the service, disk space and mongod log on the host."
      : error instanceof MongoServerError
        ? `MongoDB error: ${error.codeName ?? error.code}`
        : (error as Error).message;
    return { content: [{ type: "text" as const, text }], isError: true };
  }
};

const isUnreachable = (error: unknown) =>
  error instanceof MongoServerSelectionError || error instanceof MongoNetworkError;

main().catch((error: Error) => {
  console.error(`mongo-doctor did not start: ${error.message}`);
  process.exit(1);
});
