import { BSON, type Document } from "mongodb";

import { AvailableBlockedOperators } from "../constants.ts";

// Turns tool input into BSON values, e.g. {"$date": "..."} or {"$oid": "..."}.
export const parseQueryPart = (value: Record<string, unknown>): Document => {
  assertNoBlockedOperator(value);
  return BSON.EJSON.deserialize(value);
};

// Replaces every value with a type placeholder. Field names and operators stay.
export const toShape = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    const items = value.map(toShape);
    return [...new Map(items.map((item) => [JSON.stringify(item), item])).values()];
  }
  if (value === null) return "?null";
  if (value instanceof Date) return "?date";
  if (value instanceof RegExp) return regexKind(value.source, value.flags);
  if (typeof value === "object") {
    const bsonType = (value as { _bsontype?: string })._bsontype;
    if (bsonType === "BSONRegExp") {
      const { pattern, options } = value as unknown as { pattern: string; options: string };
      return regexKind(pattern, options);
    }
    if ("$regex" in value) {
      const { $regex: regex, $options: options } = value as { $regex: unknown; $options?: unknown };
      const source = regex instanceof RegExp ? regex.source : String(regex);
      const flags = String(options ?? (regex instanceof RegExp ? regex.flags : ""));
      return { $regex: regexKind(source, flags) };
    }
    if (bsonType) return `?${bsonType[0]!.toLowerCase()}${bsonType.slice(1)}`;
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, toShape(item)])
    );
  }
  return `?${typeof value}`;
};

// "?prefix-regex" (like /^abc/, case-sensitive) can use an index range; any other pattern cannot.
export const regexKind = (pattern: string, flags: string): string =>
  /^(\^|\\A)/.test(pattern) && !flags.includes("i") ? "?prefix-regex" : "?regex";

function assertNoBlockedOperator(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  for (const [key, item] of Object.entries(value)) {
    if (AvailableBlockedOperators.includes(key) || key === "$code") {
      throw new Error(`${key} is not allowed: it runs JavaScript on the server.`);
    }
    assertNoBlockedOperator(item);
  }
}
