import type { Document } from "mongodb";

import { APP_NAME } from "../constants.ts";
import { analyzeFind } from "../analysis/esr.ts";
import { planIndexesFor, type PlanOptions } from "./indexPlan.ts";
import { analyzePipeline, shapeStage } from "../analysis/pipeline.ts";
import type { ReadOnlyTarget } from "../safety/readOnlyTarget.ts";
import { toShape } from "../safety/query.ts";

const MAX_OPERATIONS = 20;

// One read of the server's current state. It reads counters and runs no user query.
export const checkHealth = async (target: ReadOnlyTarget, longRunningSeconds: number, plan: PlanOptions) => {
  const { maxTimeMS } = plan;
  const host = await target.adminCommand({ hostInfo: 1, maxTimeMS });
  const status = await target.adminCommand({ serverStatus: 1, maxTimeMS });
  const current = await target.currentOp(maxTimeMS);

  const active = current.filter(isUserOperation).map(summarizeOperation);
  active.sort((a, b) => b.seconds - a.seconds);
  const longRunning = active.filter((op) => op.seconds >= longRunningSeconds);
  const waiting = active.filter((op) => op.waitingForLock || op.waitingForFlowControl);
  const lockQueue = status.globalLock?.currentQueue;
  const connections = status.connections;
  // One index plan for all long-running queries, so the same index is not suggested twice.
  const listed = longRunning
    .slice(0, MAX_OPERATIONS)
    .map((op) => ({ id: `op${op.opid}`, collection: op.queryShape?.collection, ...op })) as Document[];
  const indexPlan = await planIndexesFor(target, listed, new Map(), plan);
  const tickets = summarizeTickets(status.queues?.execution ?? status.wiredTiger?.concurrentTransactions);

  const findings: string[] = [];
  if (longRunning.length) findings.push(`${longRunning.length} operation(s) running ${longRunningSeconds}s or more.`);
  if (waiting.length) findings.push(`${waiting.length} operation(s) waiting for a lock or flow control.`);
  if (lockQueue?.total) findings.push(`${lockQueue.total} operation(s) queued for a lock.`);
  for (const [kind, slots] of Object.entries(tickets)) {
    if (slots && slots.available === 0) {
      findings.push(`All ${slots.total} ${kind} slots are in use: new ${kind}s wait until one finishes.`);
    }
  }
  if (connections && connections.current > 0.8 * (connections.current + connections.available)) {
    findings.push("More than 80% of connections are in use.");
  }

  return {
    takenAt: new Date(),
    findings,
    server: {
      version: status.version,
      uptimeSeconds: status.uptime,
      cpuCores: host.system?.numCores,
      memoryMB: host.system?.memSizeMB,
      residentMemoryMB: status.mem?.resident,
      cacheUsedBytes: status.wiredTiger?.cache?.["bytes currently in the cache"],
      cacheMaxBytes: status.wiredTiger?.cache?.["maximum bytes configured"],
    },
    connections: connections && { current: connections.current, available: connections.available },
    lockQueue,
    slots: tickets,
    activeOperations: active.length,
    longRunning: listed,
    indexPlan,
    // Details of these are in longRunning when they also run long.
    waiting: waiting
      .slice(0, MAX_OPERATIONS)
      .map(({ opid, op, namespace, seconds, appName, waitingForLock, waitingForFlowControl }) => ({
        opid, op, namespace, seconds, appName, waitingForLock, waitingForFlowControl,
      })),
    limits: "A single snapshot. MongoDB does not report CPU percentage or which operation holds a lock.",
  };
};

// Leaves out this agent's own work and the server's internal and heartbeat operations.
export const isUserOperation = (op: Document): boolean =>
  op.active === true &&
  op.appName !== APP_NAME &&
  Boolean(op.client || op.client_s) &&
  !op.command?.hello &&
  !op.command?.isMaster &&
  !op.command?.ismaster &&
  !String(op.ns ?? "").startsWith("local.");

export const summarizeOperation = (op: Document) => {
  const { lsid, $clusterTime, $db, pipeline, ...command } = op.cursor?.originatingCommand ?? op.command ?? {};
  const shapedPipeline = Array.isArray(pipeline) ? pipeline.map(shapeStage) : undefined;
  const collection = String(command.find ?? command.aggregate ?? "");

  let queryShape: { collection: string; filter?: unknown; sort?: unknown; pipeline?: unknown[] } | undefined;
  if (command.find) queryShape = { collection, filter: toShape(command.filter ?? {}), sort: command.sort ?? null };
  if (shapedPipeline && command.aggregate) queryShape = { collection, pipeline: shapedPipeline };

  return {
    queryShape,
    opid: op.opid,
    op: op.op,
    namespace: op.ns,
    seconds: op.secs_running ? Number(op.secs_running) : 0,
    appName: op.appName,
    planSummary: op.planSummary,
    waitingForLock: op.waitingForLock === true,
    waitingForFlowControl: op.waitingForFlowControl === true,
    locks: op.locks,
    commandShape: { ...(toShape(command) as Document), ...(shapedPipeline && { pipeline: shapedPipeline }) },
    analysis: shapedPipeline
      ? analyzePipeline(shapedPipeline, { planSummary: op.planSummary, collection })
      : queryShape && analyzeFind({ ...queryShape, collection, skip: command.skip }, { planSummary: op.planSummary }),
  };
};

// Read and write slots (tickets). MongoDB 7+ reports them under queues.execution.
const summarizeTickets = (execution: Document | undefined) => {
  const summarize = (slots: Document | undefined) =>
    slots && {
      inUse: slots.out,
      available: slots.available,
      total: slots.totalTickets,
      queued: slots.normalPriority?.queueLength ?? slots.queueLength ?? 0,
    };
  return { read: summarize(execution?.read), write: summarize(execution?.write) };
};
