import { toShape } from "../safety/query.ts";
import type { ReadOnlyTarget } from "../safety/readOnlyTarget.ts";

export const getIndexes = async (target: ReadOnlyTarget, collection: string, maxTimeMS: number) => {
  const indexes = await target.listIndexes(collection, maxTimeMS);
  return {
    collection,
    documentCount: await target.estimatedDocumentCount(collection, maxTimeMS),
    indexes: indexes.map((index) => ({
      name: index.name,
      key: index.key,
      unique: index.unique,
      sparse: index.sparse,
      expireAfterSeconds: index.expireAfterSeconds,
      partialFilter: index.partialFilterExpression && toShape(index.partialFilterExpression),
    })),
  };
};
