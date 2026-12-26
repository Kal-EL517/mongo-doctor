export const APP_NAME = "mongo-doctor";
export const AGENT_DB_NAME = "mongo_agent";
export const PROJECTS_COLLECTION = "projects";
export const HISTORY_COLLECTION = "query_history";
export const FIELD_STATS_COLLECTION = "field_stats";
// Measured cardinality is reused for this long before a field is sampled again.
export const CARDINALITY_MAX_AGE_DAYS = 7;
export const PROFILE_READER_ROLE = "mongoDoctorProfileReader";
export const PROFILE_SCAN_LIMIT = 200;
// Start with operations slower than 2 seconds.
export const SUGGESTED_SLOW_MS = 2000;

export const AvailableWorkloads = ["read_heavy", "write_heavy", "balanced"] as const;

export const AvailableTargetRoles = ["read", "readAnyDatabase", "clusterMonitor", PROFILE_READER_ROLE];

export const AvailableWriteActions = [
  "insert", "update", "remove", "createCollection", "createIndex", "dropCollection",
  "dropDatabase", "dropIndex", "collMod", "convertToCapped", "renameCollectionSameDB",
  "createUser", "updateUser", "dropUser", "createRole", "grantRole", "revokeRole",
  "shutdown", "killop", "setParameter", "compact",
];

// These run JavaScript on the database server.
export const AvailableBlockedOperators = ["$where", "$function", "$accumulator"];
