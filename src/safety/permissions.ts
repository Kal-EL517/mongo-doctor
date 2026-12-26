import type { Document } from "mongodb";

import { AGENT_DB_NAME, AvailableTargetRoles, AvailableWriteActions } from "../constants.ts";

export interface AuthInfo {
  authenticatedUserRoles: { role: string; db: string }[];
  authenticatedUserPrivileges: { resource: Record<string, unknown>; actions: string[] }[];
}

export const readAuthInfo = async (db: { command(command: Document): Promise<Document> }): Promise<AuthInfo> => {
  const status = await db.command({ connectionStatus: 1, showPrivileges: true });
  return status.authInfo as AuthInfo;
};

// Returns warnings. Throws when the target user could change the database.
export const checkTargetPermissions = (auth: AuthInfo): string[] => {
  const { authenticatedUserRoles: roles, authenticatedUserPrivileges: privileges } = auth;
  if (roles.length === 0) {
    throw new Error("TARGET user is not authenticated or has no roles. Use a read-only user.");
  }

  const extraRoles = roles.filter((r) => !AvailableTargetRoles.includes(r.role)).map((r) => `${r.role}@${r.db}`);
  const actions = new Set(privileges.flatMap((p) => p.actions));
  const writeActions = AvailableWriteActions.filter((a) => actions.has(a));
  if (extraRoles.length || writeActions.length) {
    throw new Error(
      `TARGET user is not read-only. Extra roles: ${extraRoles.join(", ") || "none"}. ` +
        `Write actions: ${writeActions.join(", ") || "none"}.`
    );
  }

  return actions.has("enableProfiler")
    ? ["clusterMonitor allows changing the profiler level. This agent never does that."]
    : [];
};

// The agent only ever writes to its own database, so extra rights are a warning, not a refusal.
export const checkAgentPermissions = (auth: AuthInfo): string[] => {
  const roles = auth.authenticatedUserRoles;
  const isLimited = roles.length > 0 && roles.every((r) => r.role === "readWrite" && r.db === AGENT_DB_NAME);
  return isLimited ? [] : [`AGENT user has more than readWrite on ${AGENT_DB_NAME}.`];
};
