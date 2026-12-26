import { mkdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

const MAX_SLUG_LENGTH = 60;
const CONNECTION_STRING = /mongodb(\+srv)?:\/\/[^\s"'`)<>]+/g;

export interface ReportQuery {
  pattern: string;
  app?: string;
  stats?: string;
  answer: string;
  fix?: string;
}

export interface ReportInput {
  title: string;
  summary: string;
  queries: ReportQuery[];
  notes?: string[];
  projectId: string;
}

// Saves a short report: each query pattern with its answer. Existing reports are never overwritten.
export const saveReport = async (directory: string, input: ReportInput, now = new Date()) => {
  await mkdir(directory, { recursive: true });
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
  const slug =
    input.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, MAX_SLUG_LENGTH) || "report";
  const content = renderReport(input, now).replace(CONNECTION_STRING, "[connection string removed]");

  for (let attempt = 1; ; attempt++) {
    const file = join(directory, `${stamp}_${slug}${attempt > 1 ? `-${attempt}` : ""}.md`);
    try {
      await writeFile(file, content, { flag: "wx" });
      const shown = relative(process.cwd(), file);
      return { saved: shown.startsWith("..") ? file : shown };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
};

export const renderReport = (input: ReportInput, now: Date): string => {
  const lines = [`# ${input.title}`, "", `${now.toLocaleString("en-GB")} · ${input.projectId}`, "", input.summary.trim()];

  input.queries.forEach((query, at) => {
    lines.push("", `### ${at + 1}. \`${query.pattern}\`${query.app ? ` (${query.app})` : ""}`);
    if (query.stats) lines.push(query.stats);
    lines.push("", `**Answer:** ${query.answer.trim()}`);
    if (query.fix) lines.push("", `**Fix:** ${query.fix.startsWith("db.") ? `\`${query.fix}\`` : query.fix}`);
  });

  if (input.notes?.length) lines.push("", "**Notes**", ...input.notes.map((note) => `- ${note}`));
  lines.push("", "_mongo-doctor only reads the database. Fixes are suggestions for a person to apply._", "");
  return lines.join("\n");
};
