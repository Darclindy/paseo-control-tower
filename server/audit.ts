import { realpath, open } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { createHash } from "node:crypto";
import type { State } from "../shared/contracts";

const PROJECT_NORM_FILES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  "docs/COLLABORATION_SOP.md",
];

export function detectProjectDocs(root: string): string[] {
  if (!root) return [];
  return PROJECT_NORM_FILES.filter((rel) => existsSync(resolve(root, rel)));
}

export function normalizeAuditPath(root: string, raw: string) {
  const trimmed = raw.trim();
  if (!root) return trimmed.replace(/\\/g, "/");
  if (/^[a-z]:[\\/]/i.test(root) && /^[a-z]:[\\/]/i.test(trimmed)) {
    const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
    const normRaw = trimmed.replace(/\\/g, "/");
    if (normRaw.toLowerCase().startsWith(normRoot.toLowerCase() + "/"))
      return normRaw.slice(normRoot.length + 1);
  }
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(root, trimmed);
  const rel = relative(resolve(root), abs);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    return trimmed.replace(/\\/g, "/");
  return rel.replace(/\\/g, "/");
}

export function auditResult(
  path: string,
  data: Buffer,
  mtimeUtc: string,
): State["auditFiles"][number] {
  const marker = data.toString("utf8").match(/PREMISE_ALERT|ACTION REQUIRED/i);
  return {
    path,
    sha256: createHash("sha256").update(data).digest("hex"),
    mtimeUtc,
    verdict: marker?.[0].toUpperCase() ?? "OK",
    unacked: !!marker,
  };
}
export async function inspect(root: string, path: string) {
  const base = await realpath(root),
    file = await realpath(resolve(base, path)),
    rel = relative(base, file);
  if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep))
    throw Error("审计文件超出工作区");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
      throw Error("报告必须是 4 MiB 以内的普通文件");
    return auditResult(
      rel.replace(/\\/g, "/"),
      await handle.readFile(),
      stat.mtime.toISOString(),
    );
  } finally {
    await handle.close();
  }
}
