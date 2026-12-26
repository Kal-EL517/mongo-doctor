import type { Document } from "mongodb";

import type { Cardinality } from "./cardinality.ts";

// Index suggestions by the ESR rule: Equality fields first, then Sort fields, then Range fields.
// Works on query shapes, so it never sees real values.

const RangeOperators = ["$gt", "$gte", "$lt", "$lte"];
const EqualityOperators = ["$eq", "$in", "$all", "$elemMatch"];
const WeakOperators = ["$ne", "$nin", "$not", "$exists", "$type"];
const SlowShare = 10;
// A query returning more than this share of the collection is slow from its result size, index or not.
const UnselectiveShare = 0.3;
// A query returning less than this share is selective: an index on its fields narrows it well.
const SelectiveShare = 0.05;

export interface IndexParts {
  equality: string[];
  sort: [string, 1 | -1][];
  // Range fields, then prefix patterns, then other patterns.
  range: string[];
}

export interface IndexSuggestion {
  key: Record<string, 1 | -1>;
  command: string;
  why: string[];
  parts: IndexParts;
  existingIndex?: string;
}

export interface FindShape {
  collection: string;
  filter?: unknown;
  sort?: unknown;
  skip?: unknown;
}

export interface FindEvidence {
  planSummary?: string;
  hasSortStage?: boolean;
  docsExamined?: number;
  keysExamined?: number;
  returned?: number;
}

export const suggestIndex = (collection: string, filter: unknown, sort?: unknown): IndexSuggestion | null => {
  const equality: string[] = [];
  const range: string[] = [];
  const prefixPatterns: string[] = [];
  const patterns: string[] = [];
  const why: string[] = [];

  const visit = (part: unknown) => {
    if (typeof part !== "object" || part === null) return;
    for (const [field, condition] of Object.entries(part)) {
      if (field === "$and" && Array.isArray(condition)) condition.forEach(visit);
      else if (field === "$or") why.push("Each $or branch needs its own index; the $or part is not included here.");
      else if (field.startsWith("$")) why.push(`${field} cannot use an index; it is checked on every document left.`);
      else classify(field, condition);
    }
  };

  const classify = (field: string, condition: unknown) => {
    if (condition === "?regex") return patterns.push(field);
    if (condition === "?prefix-regex") return prefixPatterns.push(field);
    if (typeof condition !== "object" || condition === null || Array.isArray(condition)) return equality.push(field);

    const operators = Object.keys(condition);
    const regex = (condition as Document).$regex;
    if (regex) return (regex === "?prefix-regex" ? prefixPatterns : patterns).push(field);
    if (operators.some((op) => RangeOperators.includes(op))) return range.push(field);
    if (operators.some((op) => EqualityOperators.includes(op))) return equality.push(field);
    if (operators.some((op) => WeakOperators.includes(op))) {
      why.push(`"${field}" uses ${operators.join(", ")}, which usually matches most documents, so it is placed with the ranges.`);
      return range.push(field);
    }
    return equality.push(field);
  };

  visit(filter);
  const sortFields = Object.entries((sort ?? {}) as Document).filter(
    ([field, direction]) => (direction === 1 || direction === -1) && !equality.includes(field)
  ) as [string, 1 | -1][];
  const parts: IndexParts = {
    equality,
    sort: sortFields,
    range: [...new Set([...range, ...prefixPatterns, ...patterns])].filter((f) => !equality.includes(f) && !sortFields.some(([s]) => s === f)),
  };
  const key = keyOf(parts);
  if (!Object.keys(key).length) return null;

  const list = (fields: string[]) => fields.map((f) => `"${f}"`).join(", ");
  if (equality.length) why.unshift(`Equality first (${list(equality)}): MongoDB jumps straight to the exact matches.`);
  if (sortFields.length) {
    why.push(`Sort next (${list(sortFields.map(([f]) => f))}): results come out already sorted, so there is no in-memory sort and it can stop at the limit.`);
  }
  if (range.length) why.push(`Range last (${list(range)}): a range before the sort would break the sort order.`);
  if (prefixPatterns.length) {
    why.push(`${list(prefixPatterns)}: a case-sensitive prefix pattern (like /^abc/) works as a range, so it goes with the ranges.`);
  }
  if (patterns.length) {
    const others = Object.keys(key).filter((f) => !patterns.includes(f));
    why.push(
      others.length
        ? `${list(patterns)}: a pattern that is not a case-sensitive prefix cannot narrow the search. The index narrows by ${list(others)} first, then the pattern is checked on every entry they leave. It is the last key, so it is checked on index keys before documents are read.`
        : `${list(patterns)}: no index can narrow this pattern, so it is checked on every entry. With this index it scans index keys instead of whole documents. Better: also filter by another field, store a lowercase copy and search exactly or by prefix (/^abc/), or use a text or search index.`
    );
  }

  return { key, command: commandOf(collection, key), why, parts };
};

// An index serves a query when the query's fields match the start of the index:
// its equality fields in any order, then its sort (same or fully reversed), then a range field.
export const servesQuery = (indexKey: Document, parts: IndexParts): boolean => {
  const fields = Object.entries(indexKey ?? {});
  if (!fields.every(([, direction]) => direction === 1 || direction === -1)) return false;
  let at = 0;
  const take = (count: number) => fields.slice(at, (at += count));

  const equality = take(parts.equality.length).map(([f]) => f);
  if (equality.length !== parts.equality.length || !parts.equality.every((f) => equality.includes(f))) return false;
  if (!sortMatches(take(parts.sort.length) as [string, number][], parts.sort)) return false;
  if (parts.range.length && !parts.range.includes(fields[at]?.[0] ?? "")) return false;
  return true;
};

// The existing index that already serves the query, if any.
export const findExistingIndex = (indexes: Document[], parts: IndexParts): string | undefined =>
  indexes.find((index) => servesQuery(index.key, parts))?.name;

// Existing plain indexes that become redundant once this key exists: their keys are its first keys.
// Unique, TTL, partial, sparse and collation indexes do more than speed up queries, so they are never listed.
export const findReplacedIndexes = (indexes: Document[], key: Record<string, 1 | -1>): string[] => {
  const wanted = Object.entries(key);
  return indexes
    .filter((index) => index.name !== "_id_" && !index.unique && index.expireAfterSeconds === undefined)
    .filter((index) => !index.partialFilterExpression && !index.sparse && !index.collation)
    .filter((index) => {
      const have = Object.entries(index.key ?? {}) as [string, number][];
      if (!have.length || have.length >= wanted.length) return false;
      const same = have.every(([f, d], at) => wanted[at]?.[0] === f && wanted[at]?.[1] === d);
      const reversed = have.every(([f, d], at) => wanted[at]?.[0] === f && wanted[at]?.[1] === -d);
      return same || reversed;
    })
    .map((index) => index.name);
};

// Why a find is slow, what index (by ESR) would help, and when a query change is needed instead.
export const analyzeFind = (shape: FindShape, evidence: FindEvidence, indexes?: Document[]) => {
  const reasons: string[] = [];
  const { planSummary = "", hasSortStage, docsExamined, keysExamined, returned = 0 } = evidence;
  const isCollectionScan = planSummary.includes("COLLSCAN");
  const readsTooMuch = docsExamined !== undefined && docsExamined > SlowShare * Math.max(returned, 1);

  if (isCollectionScan) reasons.push(`It reads the whole collection${docsExamined ? ` (${docsExamined} documents)` : ""} to return ${returned}.`);
  else if (readsTooMuch) reasons.push(`It reads ${docsExamined} documents to return ${returned}: the index used does not fit the query.`);
  if (hasSortStage) reasons.push("It sorts the results in memory.");

  let rewrite: string | undefined;
  if (shape.skip) {
    const [sortField = "_id", direction = 1] = Object.entries((shape.sort ?? { _id: 1 }) as Document)[0] ?? [];
    reasons.push(`skip makes MongoDB walk past every skipped entry${keysExamined ? ` (${keysExamined} here)` : ""}, so each page is slower than the last. An index cannot fix this.`);
    rewrite = `Page by the last value seen instead of skip: find({ ${sortField}: { ${direction === -1 ? "$lt" : "$gt"}: <last ${sortField}> } }).sort({ ${sortField}: ${direction} }).limit(<n>)`;
  }

  const needsIndex = isCollectionScan || hasSortStage || (readsTooMuch && !shape.skip);
  const suggestion = needsIndex ? suggestIndex(shape.collection, shape.filter, shape.sort) : null;
  if (suggestion && indexes) {
    suggestion.existingIndex = findExistingIndex(indexes, suggestion.parts);
    if (suggestion.existingIndex) {
      reasons.push(`Index "${suggestion.existingIndex}" already fits this query but was not used; check the plan with explain_query.`);
    }
  }

  return { reasons, suggestedIndex: suggestion ?? undefined, rewrite };
};

interface Group {
  equality: Set<string>;
  sort: [string, 1 | -1][];
  range: string[];
  // Equality field sets that must each be the first fields of the index. They nest, like {user} and {user, age}.
  chain: Set<string>[];
  members: string[];
  why: string[];
}

export interface PlanEvidence {
  // How often the query was slow in the profiler window.
  count?: number;
  docsExamined?: number;
  returned?: number;
  // True when returned is the whole result, not the first batch or a limit.
  complete?: boolean;
}

export const evidenceOf = (item: Document): PlanEvidence => {
  const run = item.slowest ?? item.stats ?? {};
  return { count: item.count, docsExamined: run.docsExamined, returned: run.returned, complete: run.complete === true };
};

// Cardinality is the worst case. It is read only when nothing else can show whether an index would narrow the query.
export const needsCardinality = (
  suggestion: IndexSuggestion,
  evidence: PlanEvidence,
  collectionCount: number | null,
  largeCollectionDocs: number
): boolean => {
  if (suggestion.parts.sort.length) return false; // the sort order makes the index useful anyway
  if (!collectionCount || collectionCount <= largeCollectionDocs) return false; // small collection
  if (evidence.complete && evidence.returned !== undefined) return false; // its own result size shows the selectivity
  return true;
};

export interface PlanItem {
  id: string;
  suggestion: IndexSuggestion;
  evidence?: PlanEvidence;
}

// A query that ran slowly this often, while reading far more than it returns, is worth its own index.
const FrequentSlowRuns = 10;

// Decides the fewest indexes for one collection:
// 1. an existing index that fully serves the query: nothing new;
// 2. an existing index that serves its first fields (user_1 for { user, age }): nothing new, unless the
//    query is frequent and still reads far too much; then replace that index with a longer one;
// 3. otherwise one index for every query it can serve (the prefix rule);
// 4. never an index whose filter fields all have few distinct values and that gives no sort order.
export const planIndexes = (
  collection: string,
  items: PlanItem[],
  existing: Document[] = [],
  cardinality?: Map<string, Cardinality>,
  collectionCount?: number | null
) => {
  const evidenceById = new Map(items.map(({ id, evidence }) => [id, evidence ?? {}]));
  const shareOf = (id: string) => {
    const { returned, complete } = evidenceById.get(id) ?? {};
    return complete && returned !== undefined && collectionCount ? returned / collectionCount : undefined;
  };
  const level = (field: string) => cardinality?.get(field)?.level;
  const groups: Group[] = [];
  const covered: Document[] = [];
  const upgrades: Document[] = [];
  const size = (p: IndexParts) => p.equality.length + p.sort.length + p.range.length;
  const addCovered = (index: string, id: string, extra: Document = {}) => {
    const entry = covered.find((c) => c.index === index && Boolean(c.partly) === Boolean(extra.partly));
    if (entry) entry.queries.push(id);
    else covered.push({ collection, index, queries: [id], ...extra });
  };

  for (const { id, suggestion, evidence = {} } of [...items].sort((a, b) => size(b.suggestion.parts) - size(a.suggestion.parts))) {
    const { parts } = suggestion;
    const full = findExistingIndex(existing, parts);
    if (full) {
      addCovered(full, id);
      continue;
    }

    const partial = findPartialIndex(existing, parts, level);
    if (partial) {
      const key = keyStartingWith(partial.lead, suggestion.key);
      const command = commandOf(collection, key);
      const action = partial.canReplace ? `replace "${partial.name}" with` : "add";
      const isHot = (evidence.count ?? 0) >= FrequentSlowRuns && readsTooMuch(evidence);
      if (isHot) {
        upgrades.push({
          collection,
          command,
          key,
          serves: [id],
          replaces: partial.canReplace ? [partial.name] : [],
          why: [
            `This query already uses "${partial.name}", but it was slow ${evidence.count} times and reads ${evidence.docsExamined} documents to return ${evidence.returned}.`,
            partial.canReplace
              ? `Replace "${partial.name}" with this index: it starts with the same keys, so everything "${partial.name}" serves still works. Build it, check it, then drop "${partial.name}" (your decision).`
              : `Add this index; "${partial.name}" has other keys after "${partial.lead.join(", ")}", so it cannot simply be extended.`,
          ],
        });
      } else {
        addCovered(partial.name, id, {
          partly: true,
          note: `"${partial.name}" narrows by ${partial.lead.map((f) => `"${f}"`).join(", ")}; the other conditions are checked on the documents it finds. No new index needed now.`,
          upgradeIf: `If this query becomes frequent and slow, ${action} ${command}.`,
        });
      }
      continue;
    }

    const group = groups.find((g) => canJoin(g, parts));
    if (group) {
      group.members.push(id);
      group.chain.push(new Set(parts.equality));
    } else {
      const equality = new Set(parts.equality);
      groups.push({ equality, sort: parts.sort, range: parts.range, chain: [equality], members: [id], why: suggestion.why });
    }
  }

  const built = groups.map((group) => {
    const ordered = [...group.chain].sort((a, b) => a.size - b.size).flatMap((set) => [...set]);
    return { group, key: keyOf({ equality: [...new Set([...ordered, ...group.equality])], sort: group.sort, range: group.range }) };
  });

  // A smaller group whose queries another group's index already serves is merged into it.
  const partsOf = new Map(items.map(({ id, suggestion }) => [id, suggestion.parts]));
  for (let at = built.length - 1; at >= 0; at--) {
    const { members } = built[at]!.group;
    const host = built.find((other, index) => index !== at && members.every((id) => servesQuery(other.key, partsOf.get(id)!)));
    if (host) {
      host.group.members.push(...members);
      built.splice(at, 1);
    }
  }

  const recommendations: Document[] = [...upgrades];
  const notSuggested: Document[] = [];
  for (const { group, key } of built) {
    const command = commandOf(collection, key);
    const filterFields = Object.keys(key).filter((field) => !group.sort.some(([s]) => s === field));
    const isAllLow = filterFields.length > 0 && filterFields.every((field) => level(field) === "low");
    if (isAllLow && !group.sort.length) {
      notSuggested.push({
        collection,
        command,
        queries: group.members,
        reason: `Low cardinality: ${filterFields.map((f) => describeField(f, cardinality!.get(f)!)).join("; ")}. An index would still read a large share of the collection, so it is not worth its write cost.`,
      });
      continue;
    }

    const shares = group.members.map(shareOf).filter((share): share is number => share !== undefined);
    if (!group.sort.length && shares.length && shares.every((share) => share > UnselectiveShare)) {
      notSuggested.push({
        collection,
        command,
        queries: group.members,
        reason: `It returns about ${Math.round(Math.min(...shares) * 100)}% of the collection. Reading that many documents is slow with or without an index; return fewer (a narrower filter, a limit, or only the fields needed).`,
      });
      continue;
    }

    const why = [...group.why, ...cardinalityNotes(filterFields, cardinality, group.sort.length > 0)];
    if (shares.length && Math.max(...shares) <= SelectiveShare) {
      why.push(`The query returns under ${SelectiveShare * 100}% of the collection, so an index on these fields narrows it well.`);
    }
    if (group.members.length > 1) {
      why.push(`One index for ${group.members.length} query patterns: a query can use an index when its fields match the start of the index.`);
    }
    const replaces = findReplacedIndexes(existing, key);
    if (replaces.length) {
      why.push(`It starts with the same keys as ${replaces.map((n) => `"${n}"`).join(", ")}, so once it is built and checked those become redundant. Dropping them is your decision.`);
    }
    recommendations.push({ collection, command, key, serves: group.members, replaces, why });
  }

  return { recommendations, coveredByExisting: covered, notSuggested };
};

// Plans indexes across query results and points each query at its index, so an index is listed only once.
export const attachIndexPlan = (
  items: Document[],
  indexes: Map<string, Document[] | undefined>,
  cardinality: Map<string, Map<string, Cardinality> | undefined> = new Map(),
  counts: Map<string, number | null> = new Map()
) => {
  const byCollection = new Map<string, PlanItem[]>();
  for (const item of items) {
    const suggestion = item.analysis?.suggestedIndex as IndexSuggestion | undefined;
    if (!suggestion) continue;
    const evidence = evidenceOf(item);
    byCollection.set(item.collection, [...(byCollection.get(item.collection) ?? []), { id: item.id, suggestion, evidence }]);
  }

  const recommendations: Document[] = [];
  const coveredByExisting: Document[] = [];
  const notSuggested: Document[] = [];
  const measured: Document = {};
  for (const [collection, list] of byCollection) {
    const fields = cardinality.get(collection);
    const plan = planIndexes(collection, list, indexes.get(collection) ?? [], fields, counts.get(collection));
    for (const recommendation of plan.recommendations) recommendations.push({ id: `I${recommendations.length + 1}`, ...recommendation });
    coveredByExisting.push(...plan.coveredByExisting);
    notSuggested.push(...plan.notSuggested);
    if (fields?.size) measured[collection] = Object.fromEntries(fields);
  }

  for (const item of items) {
    if (!item.analysis?.suggestedIndex) continue;
    const recommendation = recommendations.find((r) => r.serves.includes(item.id));
    const existing = coveredByExisting.find((c) => c.queries.includes(item.id));
    const skipped = notSuggested.find((n) => n.queries.includes(item.id));
    let index = "";
    if (recommendation) index = recommendation.id;
    else if (existing) index = `existing index "${existing.index}"${existing.partly ? " (partly)" : ""}`;
    else if (skipped) index = "none: low cardinality";
    item.analysis = { ...item.analysis, suggestedIndex: undefined, index };
  }
  return { recommendations, coveredByExisting, notSuggested, cardinality: measured };
};

// An existing plain index whose first keys are equality fields of the query. Not counted when
// all those keys have few distinct values, because then it barely narrows the search.
function findPartialIndex(existing: Document[], parts: IndexParts, level: (field: string) => string | undefined) {
  let best: { name: string; lead: string[]; canReplace: boolean } | undefined;
  for (const index of existing.filter(isPlainIndex)) {
    const fields = Object.keys(index.key);
    let lead = 0;
    while (lead < fields.length && parts.equality.includes(fields[lead]!)) lead++;
    if (!lead) continue;
    const leadFields = fields.slice(0, lead);
    if (leadFields.every((field) => level(field) === "low")) continue;
    if (!best || lead > best.lead.length) best = { name: index.name, lead: leadFields, canReplace: lead === fields.length };
  }
  return best;
}

function isPlainIndex(index: Document): boolean {
  const directions = Object.values(index.key ?? {});
  return (
    directions.length > 0 &&
    directions.every((d) => d === 1 || d === -1) &&
    !index.unique &&
    index.expireAfterSeconds === undefined &&
    !index.partialFilterExpression &&
    !index.sparse &&
    !index.collation
  );
}

function readsTooMuch({ docsExamined, returned = 0 }: PlanEvidence): boolean {
  return docsExamined !== undefined && docsExamined > SlowShare * Math.max(returned, 1);
}

// The lead fields first, then the rest of the suggested key in its ESR order.
function keyStartingWith(lead: string[], key: Record<string, 1 | -1>): Record<string, 1 | -1> {
  const result: Record<string, 1 | -1> = {};
  for (const field of lead) result[field] = 1;
  for (const [field, direction] of Object.entries(key)) result[field] ??= direction;
  return result;
}

function describeField(field: string, c: Cardinality): string {
  return `"${field}" has ${c.distinct} distinct values in ${c.sampled} sampled documents (the most common is in ${Math.round(c.topShare * 100)}%)`;
}

function cardinalityNotes(fields: string[], cardinality: Map<string, Cardinality> | undefined, hasSort: boolean): string[] {
  if (!cardinality) return [];
  const notes: string[] = [];
  for (const field of fields) {
    const c = cardinality.get(field);
    if (!c) continue;
    if (c.level === "high") notes.push(`"${field}" has many distinct values, so it narrows the search well.`);
    if (c.level === "low") {
      notes.push(`${describeField(field, c)}; it narrows little${hasSort ? ", but the index also gives the sort order, so a query with a limit can stop early" : " on its own"}.`);
    }
    if (c.level === "skewed") {
      notes.push(`${describeField(field, c)}: queries for that common value still read many documents.`);
    }
  }
  return notes;
}

function canJoin(group: Group, parts: IndexParts): boolean {
  const equality = new Set(parts.equality);
  const isSubset = (a: Set<string>, b: Set<string>) => [...a].every((f) => b.has(f));
  if (!isSubset(equality, group.equality)) return false;
  if (!group.chain.every((set) => isSubset(set, equality) || isSubset(equality, set))) return false;
  if (!parts.sort.length && !parts.range.length) return true;

  // A sort or range only works right after all of the query's equality fields.
  if (equality.size !== group.equality.size) return false;
  if (!sortMatches(group.sort.slice(0, parts.sort.length), parts.sort)) return false;
  if (!parts.range.length) return true;
  return parts.sort.length === group.sort.length && parts.range.includes(group.range[0] ?? "") && parts.range.every((f) => group.range.includes(f));
}

function sortMatches(have: [string, number][], want: [string, 1 | -1][]): boolean {
  if (have.length !== want.length) return false;
  const same = want.every(([f, d], at) => have[at]?.[0] === f && have[at]?.[1] === d);
  const reversed = want.every(([f, d], at) => have[at]?.[0] === f && have[at]?.[1] === -d);
  return same || reversed;
}

function keyOf(parts: IndexParts): Record<string, 1 | -1> {
  const key: Record<string, 1 | -1> = {};
  for (const field of parts.equality) key[field] = 1;
  for (const [field, direction] of parts.sort) key[field] ??= direction;
  for (const field of parts.range) key[field] ??= 1;
  return key;
}

function commandOf(collection: string, key: Record<string, 1 | -1>): string {
  const target = /^[A-Za-z_][A-Za-z0-9_]*$/.test(collection) ? `db.${collection}` : `db.getCollection(${JSON.stringify(collection)})`;
  const fields = Object.entries(key).map(([f, d]) => `${/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(f) ? f : JSON.stringify(f)}: ${d}`);
  return `${target}.createIndex({ ${fields.join(", ")} })`;
}
