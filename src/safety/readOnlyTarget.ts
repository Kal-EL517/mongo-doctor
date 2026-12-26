import type { Db, Document } from "mongodb";

// The only commands mongo-doctor sends to the target database. Anything else is refused
// here, before it leaves the process: no insert, update, delete, index or profiler change.
const AllowedCommands = ["connectionStatus", "hostInfo", "serverStatus", "profile", "explain"];
const ExplainableCommands = ["find", "aggregate"];
const WriteStages = ["$out", "$merge"];

export class ReadOnlyViolation extends Error {
  constructor(what: string) {
    super(`Refused: ${what}. mongo-doctor never changes the target database; it only reads it.`);
  }
}

export interface FindOptions {
  projection?: Document;
  sort?: Document;
  limit?: number;
  maxTimeMS: number;
}

// The tools get this object instead of the driver's Db, so they have no way to write.
export const createReadOnlyTarget = (db: Db) => {
  const admin = db.client.db("admin");
  return {
    databaseName: db.databaseName,
    connect: async () => {
      await db.client.connect();
    },
    command: (command: Document) => {
      assertReadOnlyCommand(command);
      return db.command(command);
    },
    adminCommand: (command: Document) => {
      assertReadOnlyCommand(command);
      return admin.command(command);
    },
    find: (collection: string, filter: Document, options: FindOptions) =>
      db.collection(collection).find(filter, options).toArray(),
    currentOp: (maxTimeMS: number) =>
      admin.aggregate([{ $currentOp: { allUsers: true, idleConnections: false } }], { maxTimeMS }).toArray(),
    // Random documents for measuring cardinality. Only listed fields are read; the values stay in the process.
    sample: (collection: string, fields: string[], size: number, maxTimeMS: number) =>
      db
        .collection(collection)
        .aggregate([{ $sample: { size } }, { $project: { _id: 0, ...Object.fromEntries(fields.map((f) => [f, 1])) } }], { maxTimeMS })
        .toArray(),
    listIndexes: (collection: string, maxTimeMS: number) => db.collection(collection).listIndexes({ maxTimeMS }).toArray(),
    estimatedDocumentCount: (collection: string, maxTimeMS: number) =>
      db.collection(collection).estimatedDocumentCount({ maxTimeMS }),
  };
};

export type ReadOnlyTarget = ReturnType<typeof createReadOnlyTarget>;

export const assertReadOnlyCommand = (command: Document): void => {
  const name = Object.keys(command)[0] ?? "";
  if (!AllowedCommands.includes(name)) throw new ReadOnlyViolation(`the "${name}" command`);
  if (name === "profile" && command.profile !== -1) throw new ReadOnlyViolation("changing the profiler setting");
  if (name === "explain") {
    const inner: Document = command.explain ?? {};
    const innerName = Object.keys(inner)[0] ?? "";
    if (!ExplainableCommands.includes(innerName)) throw new ReadOnlyViolation(`explain of "${innerName}"`);
    if (innerName === "aggregate") assertReadOnlyPipeline(inner.pipeline ?? []);
  }
};

export const assertReadOnlyPipeline = (pipeline: Document[]): void => {
  for (const stage of pipeline) {
    const name = Object.keys(stage)[0] ?? "";
    if (WriteStages.includes(name)) throw new ReadOnlyViolation(`the ${name} stage, which writes`);
  }
};
