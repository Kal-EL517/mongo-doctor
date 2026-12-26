import { MongoClient, type Db } from "mongodb";

import { createReadOnlyTarget, type ReadOnlyTarget } from "../safety/readOnlyTarget.ts";

import { AGENT_DB_NAME, APP_NAME } from "../constants.ts";
import type { Env } from "../config/env.ts";

export interface Connections {
  target: ReadOnlyTarget;
  agent: Db;
  close: () => Promise<void>;
}

export const connect = async (env: Env): Promise<Connections> => {
  // Small pool and short timeouts, so the agent stays light on the target.
  const options = { appName: APP_NAME, maxPoolSize: 2, serverSelectionTimeoutMS: 5000 };
  const targetClient = new MongoClient(env.TARGET_MONGO_URI, options);
  const agentClient = new MongoClient(env.AGENT_MONGO_URI, options);
  const close = async () => {
    await Promise.all([targetClient.close(), agentClient.close()]);
  };

  try {
    // The target connects on first use, so the server still starts when it is down.
    await agentClient.connect();
  } catch (error) {
    await close();
    throw error;
  }

  return { target: createReadOnlyTarget(targetClient.db()), agent: agentClient.db(AGENT_DB_NAME), close };
};
