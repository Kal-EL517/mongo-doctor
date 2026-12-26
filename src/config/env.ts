import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const uri = z.string().regex(/^mongodb(\+srv)?:\/\/[^/]+\/[^/?]+/, "must be a MongoDB URI with a database name");

const envSchema = z.object({
  TARGET_MONGO_URI: uri,
  AGENT_MONGO_URI: z.string().regex(/^mongodb(\+srv)?:\/\//, "must be a MongoDB URI"),
  LARGE_COLLECTION_DOCS: z.coerce.number().int().positive().default(10000),
  QUERY_MAX_TIME_MS: z.coerce.number().int().positive().max(60000).default(5000),
  REPORTS_DIR: z.string().min(1).default("report"),
});

export type Env = z.infer<typeof envSchema>;

// Variables already set in the process win over the .env file.
export const loadEnv = (): Env => {
  const file = join(import.meta.dirname, "../../.env");
  if (existsSync(file)) process.loadEnvFile(file);

  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    throw new Error(`Invalid environment variables:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
};
