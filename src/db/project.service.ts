import type { Db } from "mongodb";

import { AvailableWorkloads, PROJECTS_COLLECTION } from "../constants.ts";

export interface Project {
  _id: string;
  definition: string;
  importantCollections: { name: string; purpose?: string }[];
  workload: (typeof AvailableWorkloads)[number];
  updatedAt: Date;
}

// Identifies a target by host and database, never by credentials.
export const projectIdOf = (targetUri: string): string => {
  const [authority = "", database = ""] = targetUri.split("?")[0]!.split("//")[1]!.split("/");
  return `${authority.slice(authority.lastIndexOf("@") + 1)}/${database}`;
};

export const saveProject = async (agent: Db, project: Omit<Project, "updatedAt">) => {
  const { _id, ...fields } = project;
  await agent
    .collection<Project>(PROJECTS_COLLECTION)
    .updateOne({ _id }, { $set: { ...fields, updatedAt: new Date() } }, { upsert: true });
};

export const findProject = (agent: Db, id: string) =>
  agent.collection<Project>(PROJECTS_COLLECTION).findOne({ _id: id });

// Who the target user is, for the commands the agent suggests to an administrator.
export const targetIdentityOf = (targetUri: string) => {
  const [base = "", query = ""] = targetUri.split("?");
  const [authority = "", database = ""] = (base.split("//")[1] ?? "").split("/");
  const at = authority.lastIndexOf("@");
  const user = at === -1 ? "" : decodeURIComponent(authority.slice(0, at).split(":")[0] ?? "");
  return { database, user, userDatabase: new URLSearchParams(query).get("authSource") ?? database };
};
